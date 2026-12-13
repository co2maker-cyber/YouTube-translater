// Cloudflare Worker: serves the site (index.html, assets/, data/) and relays
// YouTube captions to browsers, which can't read them directly (no CORS).
//
//   GET /api/translate?v=VIDEO_ID&target=ko
//   -> NDJSON stream: {"type":"status"|"progress"|"result"|"error", ...}
//   Natural translation with Claude, using the site owner's ANTHROPIC_API_KEY
//   secret. Results are kept in KV so each video is paid for once; new
//   translations are limited per visitor (LIMITER) and per day (DAILY_LIMIT).
//
//   GET /api/captions?v=VIDEO_ID[&lang=en][&tlang=ko]
//   -> { video_id, source_lang, translated_to, tracks, segments: [{start, duration, text, translation}] }
//
// `tlang` also asks YouTube for its own machine translation. Other sites listed
// in ALLOWED_ORIGINS (wrangler.jsonc) may call the relay too, e.g. GitHub Pages.
// Deployed by Cloudflare's GitHub integration on every push to main.

import { getCaptions } from "../scripts/youtube.mjs";
import { LANGUAGES } from "../assets/engine.js";
import { ClaudeError, makeClient, translateWithClaude } from "./claude.js";
import { MAX_LINES, RETRY } from "./settings.js";

const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") return json({ ok: true }, 200, cors(request, env));
    if (url.pathname === "/api/translate") return handleTranslate(request, env, ctx, url);
    if (url.pathname !== "/api/captions") {
      // Anything else is the site itself.
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response("Not found", { status: 404 });
    }

    const headers = cors(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "GET") return json({ error: "GET만 지원합니다." }, 405, headers);

    const v = url.searchParams.get("v") || "";
    const lang = url.searchParams.get("lang") || "";
    const tlang = url.searchParams.get("tlang") || "";
    if (!ID_RE.test(v)) return json({ error: "올바른 영상 ID가 아닙니다." }, 400, headers);
    if ((lang && !LANG_RE.test(lang)) || (tlang && !LANG_RE.test(tlang))) {
      return json({ error: "올바른 언어 코드가 아닙니다." }, 400, headers);
    }

    // Cache successful answers for 6 hours (no-op on *.workers.dev, kept for custom domains).
    const cache = globalThis.caches?.default;
    const key = new Request(`https://captions.cache/${v}?lang=${lang}&tlang=${tlang}`);
    const hit = cache && (await cache.match(key));
    if (hit) return withHeaders(hit, headers);

    try {
      const body = await withRetry(() => getCaptions(v, lang, tlang));
      const res = json(body, 200, { "Cache-Control": "public, max-age=21600" });
      if (cache) ctx?.waitUntil?.(cache.put(key, res.clone()));
      return withHeaders(res, headers);
    } catch (e) {
      return json({ error: e.message || String(e) }, e.status || 502, headers);
    }
  },
};

// ------------------------------------------------------------- Claude translation
const DAY = 86400;
const base = (code) => (code || "").split("-")[0].toLowerCase();

async function handleTranslate(request, env, ctx, url) {
  const headers = cors(request, env);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "GET") return json({ error: "GET만 지원합니다." }, 405, headers);
  const v = url.searchParams.get("v") || "";
  const target = url.searchParams.get("target") || "";
  if (!ID_RE.test(v)) return json({ error: "올바른 영상 ID가 아닙니다." }, 400, headers);
  if (!LANGUAGES[target]) return json({ error: "지원하지 않는 언어입니다." }, 400, headers);
  if (!env.ANTHROPIC_API_KEY) return json({ error: "이 사이트에는 AI 번역이 설정되어 있지 않습니다.", code: "no_key" }, 503, headers);

  const model = env.CLAUDE_MODEL || "claude-opus-5-5";
  const effort = env.CLAUDE_EFFORT || "medium";
  const kv = env.TRANSLATIONS;
  const cacheKey = `t1:${model}:${v}:${target}`;
  const cached = kv && (await kv.get(cacheKey, "json"));
  if (cached) return ndjson([{ type: "result", result: cached }], headers);

  // Limits apply only to new (paid) translations.
  if (env.LIMITER) {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const { success } = await env.LIMITER.limit({ key: ip });
    if (!success) return json({ error: "번역 요청이 너무 잦습니다. 1분 뒤 다시 시도하세요.", code: "rate" }, 429, headers);
  }
  const dayKey = `day:${new Date().toISOString().slice(0, 10)}`;
  const limit = Number(env.DAILY_LIMIT || 20);
  const usedToday = kv ? Number((await kv.get(dayKey)) || 0) : 0;
  if (kv && usedToday >= limit) {
    return json({ error: `오늘 AI 번역 한도(${limit}개)를 다 썼습니다. 내일 다시 시도하세요.`, code: "daily" }, 429, headers);
  }

  // Stream progress so long videos don't look stuck.
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  const send = (obj) => writer.write(enc.encode(JSON.stringify(obj) + "\n")).catch(() => {});

  let counted = false;
  const work = (async () => {
    try {
      await send({ type: "status", message: "자막을 가져오는 중…" });
      const data = await withRetry(() => getCaptions(v, "", "")).catch((e) => { throw Object.assign(e, { code: "captions" }); });
      const segments = data.segments.map(({ start, duration, text }) => ({ start, duration, text, translation: "" }));
      if (segments.length > MAX_LINES) throw new ClaudeError(`영상이 너무 깁니다(자막 ${segments.length}줄). AI 번역은 ${MAX_LINES}줄까지 합니다.`, 413, "too_long_video");
      let used = "claude";
      if (base(data.source_lang) === base(target)) {
        for (const s of segments) s.translation = s.text;
        used = "none";
      } else {
        if (kv) { await kv.put(dayKey, String(usedToday + 1), { expirationTtl: 2 * DAY }); counted = true; }
        await send({ type: "status", message: `AI가 자막 ${segments.length}줄을 자연스럽게 번역하는 중…` });
        const title = await videoTitle(v);
        await translateWithClaude(makeClient(env), segments, target, data.source_lang, { model, effort, title },
          (done, total) => send({ type: "progress", done, total }));
      }
      const result = { video_id: v, source_lang: data.source_lang, target_lang: target, engine: used, model: used === "claude" ? model : undefined, segments };
      if (kv) await kv.put(cacheKey, JSON.stringify(result), { expirationTtl: 30 * DAY });
      await send({ type: "result", result });
    } catch (e) {
      // A failed translation doesn't use up today's limit.
      if (counted) await kv.put(dayKey, String(usedToday), { expirationTtl: 2 * DAY }).catch(() => {});
      await send({ type: "error", error: e.message || String(e), status: e.status || 502, code: e.code || null });
    } finally {
      await writer.close().catch(() => {});
    }
  })();
  ctx?.waitUntil?.(work);
  return new Response(readable, { headers: { ...headers, "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" } });
}

async function videoTitle(videoId) {
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${videoId}`);
    return r.ok ? (await r.json()).title : null;
  } catch { return null; }
}

function ndjson(objs, headers) {
  return new Response(objs.map((o) => JSON.stringify(o) + "\n").join(""), {
    headers: { ...headers, "Content-Type": "application/x-ndjson; charset=utf-8" },
  });
}

// YouTube refuses some requests from Cloudflare and lets the next one through,
// so try a few times before giving up (see RETRY in settings.js).
async function withRetry(fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!RETRY.statuses.includes(e.status) || attempt >= RETRY.tries) throw e;
      await new Promise((r) => setTimeout(r, RETRY.delayMs * attempt));
    }
  }
}

function cors(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get("Origin") || "";
  const h = { Vary: "Origin", "Access-Control-Allow-Methods": "GET, OPTIONS" };
  if (allowed.includes("*") || allowed.includes(origin)) h["Access-Control-Allow-Origin"] = allowed.includes("*") ? "*" : origin;
  return h;
}

function json(body, status, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}

function withHeaders(res, headers) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) r.headers.set(k, v);
  return r;
}
