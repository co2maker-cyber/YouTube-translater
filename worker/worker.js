// Cloudflare Worker: serves the site (index.html, assets/, data/) and relays
// YouTube captions to browsers, which can't read them directly (no CORS).
//
//   GET /api/captions?v=VIDEO_ID[&lang=en][&tlang=ko]
//   -> { video_id, source_lang, translated_to, tracks, segments: [{start, duration, text, translation}] }
//
// `tlang` also asks YouTube for its own machine translation. Other sites listed
// in ALLOWED_ORIGINS (wrangler.jsonc) may call the relay too, e.g. GitHub Pages.
// Deployed by Cloudflare's GitHub integration on every push to main.

import { getCaptions } from "../scripts/youtube.mjs";

const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") return json({ ok: true }, 200, cors(request, env));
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

// YouTube refuses some requests from Cloudflare (429) and lets the next one
// through, so try a few times before giving up.
export const RETRY = { tries: 3, delayMs: 400 };
async function withRetry(fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (e.status !== 429 || attempt >= RETRY.tries) throw e;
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
