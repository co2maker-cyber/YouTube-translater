/**
 * Caption relay for the YouTube translator site.
 *
 * Browsers cannot read YouTube captions directly (no CORS headers), so this
 * tiny Cloudflare Worker fetches them and returns JSON with CORS enabled.
 *
 *   GET /captions?v=VIDEO_ID[&lang=en][&tlang=ko]
 *   -> { video_id, source_lang, translated_to, tracks: [...], segments: [{start, duration, text, translation}] }
 *
 * `tlang` additionally asks YouTube for its own machine translation.
 *
 *   POST /translate  { source_language, target_language, context: [{id,text}], translate: [{id,text}] }
 *   -> { translations: [{id, text}] }
 *
 * Claude translation paid by the site owner: works only when the secret
 * ANTHROPIC_API_KEY is set (`npx wrangler secret put ANTHROPIC_API_KEY`).
 * The key stays in the Worker; the page never sees it. Limits: only sites in
 * ALLOWED_ORIGINS, TRANSLATE_LIMITER requests per minute per visitor IP, and
 * at most MAX_LINES lines per request.
 *
 * Set ALLOWED_ORIGINS (comma separated) in the Worker settings to restrict
 * which sites may use it; "*" allows any site.
 */

import Anthropic from "../assets/vendor/anthropic-sdk.js";
import { claudeParams, readTranslations, MAX_LINES } from "../assets/claude.js";

const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const INNERTUBE_CONTEXT = { client: { clientName: "ANDROID", clientVersion: "20.10.38" } };

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    if (url.pathname === "/translate") {
      if (request.method !== "POST") return json({ error: "POST only" }, 405, cors);
      return translate(request, env, cors);
    }
    if (request.method !== "GET") return json({ error: "GET only" }, 405, cors);
    if (url.pathname === "/" || url.pathname === "/health") return json({ ok: true, claude: !!env.ANTHROPIC_API_KEY }, 200, cors);
    if (url.pathname !== "/captions") return json({ error: "not found" }, 404, cors);

    const v = url.searchParams.get("v") || "";
    const lang = url.searchParams.get("lang") || "";
    const tlang = url.searchParams.get("tlang") || "";
    if (!ID_RE.test(v)) return json({ error: "올바른 영상 ID가 아닙니다." }, 400, cors);
    if ((lang && !LANG_RE.test(lang)) || (tlang && !LANG_RE.test(tlang))) {
      return json({ error: "올바른 언어 코드가 아닙니다." }, 400, cors);
    }

    const cache = caches.default;
    const cacheKey = new Request(`https://cache.local/captions?v=${v}&lang=${lang}&tlang=${tlang}`);
    const hit = await cache.match(cacheKey);
    if (hit) return withHeaders(hit, cors);

    try {
      const body = await getCaptions(v, lang, tlang);
      const res = json(body, 200, { "Cache-Control": "public, max-age=21600" });
      await cache.put(cacheKey, res.clone());
      return withHeaders(res, cors);
    } catch (e) {
      return json({ error: e.message || String(e) }, e.status || 502, cors);
    }
  },
};

// ------------------------------------------------------------- Claude with the site's key
async function translate(request, env, cors) {
  if (!env.ANTHROPIC_API_KEY) return json({ error: "이 사이트는 Claude 번역을 제공하지 않습니다. 본인 API 키를 '설정'에 입력하세요." }, 503, cors);
  // Browsers always send Origin on POST; refuse other sites so they can't spend the owner's key.
  if (!originAllowed(request, env)) return json({ error: "허용되지 않은 사이트입니다." }, 403, cors);
  if (env.TRANSLATE_LIMITER) {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const { success } = await env.TRANSLATE_LIMITER.limit({ key: ip });
    if (!success) return json({ error: "번역 요청이 너무 많습니다. 1분 뒤 다시 시도하세요." }, 429, cors);
  }

  let payload;
  try { payload = validatePayload(await request.json()); }
  catch (e) { return json({ error: e.message || "요청 형식이 올바르지 않습니다." }, 400, cors); }

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  try {
    const msg = await client.beta.messages.stream(claudeParams(env.CLAUDE_MODEL, payload)).finalMessage();
    const wanted = new Set(payload.translate.map((t) => t.id));
    return json({ translations: readTranslations(msg).filter((t) => wanted.has(t.id)) }, 200, cors);
  } catch (e) {
    // Never echo upstream details: they could describe the owner's account.
    if (e instanceof Anthropic.RateLimitError) return json({ error: "사이트의 Claude 사용량 한도에 도달했습니다. 잠시 후 다시 시도하세요." }, 429, cors);
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      return json({ error: "사이트의 Claude 설정에 문제가 있습니다. 사이트 관리자에게 알려 주세요." }, 502, cors);
    }
    if (e instanceof Anthropic.APIError) return json({ error: `Claude 번역 서버 오류 (${e.status ?? "연결"}). 잠시 후 다시 시도하세요.` }, 502, cors);
    return json({ error: e.message || "Claude 번역에 실패했습니다." }, 502, cors);
  }
}

function validatePayload(p) {
  const fail = (m) => { throw new Error(m); };
  if (!p || typeof p !== "object") fail("요청 형식이 올바르지 않습니다.");
  const lines = (arr, max, name) => {
    if (!Array.isArray(arr) || arr.length > max) fail(`${name}은(는) 최대 ${max}줄입니다.`);
    return arr.map((t) => {
      if (!t || !Number.isInteger(t.id) || typeof t.text !== "string" || t.text.length > 1000) fail("자막 줄 형식이 올바르지 않습니다.");
      return { id: t.id, text: t.text };
    });
  };
  const lang = (v) => (typeof v === "string" && v.length <= 40 ? v : fail("언어 형식이 올바르지 않습니다."));
  const out = {
    source_language: lang(p.source_language),
    target_language: lang(p.target_language),
    context: lines(p.context || [], 10, "context"),
    translate: lines(p.translate, MAX_LINES, "translate"),
  };
  if (!out.translate.length) fail("번역할 줄이 없습니다.");
  return out;
}

// ------------------------------------------------------------- captions
async function getCaptions(videoId, lang, tlang) {
  const tracklist = await fetchTracklist(videoId);
  const tracks = tracklist.captionTracks.map((t) => ({
    code: t.languageCode,
    name: t.name?.runs?.[0]?.text || t.name?.simpleText || t.languageCode,
    generated: t.kind === "asr",
    translatable: !!t.isTranslatable,
    baseUrl: t.baseUrl.replace("&fmt=srv3", ""),
  }));
  if (!tracks.length) throw httpError(404, "이 영상에는 자막이 없습니다.");

  let track = lang && tracks.find((t) => t.code === lang && !t.generated);
  track = track || (lang && tracks.find((t) => t.code === lang));
  track = track || tracks.find((t) => !t.generated) || tracks[0];

  const original = await fetchTimedText(track.baseUrl);
  let translated = null;
  if (tlang && tlang !== track.code) {
    if (!track.translatable) throw httpError(400, "YouTube 자동 번역을 지원하지 않는 자막입니다.");
    translated = await fetchTimedText(`${track.baseUrl}&tlang=${encodeURIComponent(tlang)}`);
  }
  const byStart = new Map((translated || []).map((s) => [s.start.toFixed(2), s.text]));
  const segments = original.map((s, i) => ({
    ...s,
    translation: translated ? byStart.get(s.start.toFixed(2)) ?? translated[i]?.text ?? "" : "",
  }));
  return {
    video_id: videoId,
    source_lang: track.code,
    translated_to: translated ? tlang : null,
    tracks: tracks.map(({ baseUrl, ...t }) => t),
    segments,
  };
}

async function fetchTracklist(videoId) {
  const html = await (await ytFetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`)).text();
  const key = html.match(/"INNERTUBE_API_KEY":\s*"([A-Za-z0-9_-]+)"/)?.[1];
  if (!key) {
    if (html.includes('class="g-recaptcha"')) throw httpError(429, "YouTube가 요청을 차단했습니다. 잠시 후 다시 시도하세요.");
    throw httpError(502, "YouTube 페이지를 해석하지 못했습니다.");
  }
  const res = await ytFetch(`https://www.youtube.com/youtubei/v1/player?key=${key}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ context: INNERTUBE_CONTEXT, videoId }),
  });
  const data = await res.json();
  const ps = data.playabilityStatus || {};
  if (ps.status && ps.status !== "OK") {
    if (ps.status === "LOGIN_REQUIRED") throw httpError(403, "로그인이 필요한 영상(연령 제한 등)이거나 YouTube가 요청을 차단했습니다.");
    throw httpError(404, `영상을 재생할 수 없습니다: ${ps.reason || ps.status}`);
  }
  const tl = data.captions?.playerCaptionsTracklistRenderer;
  if (!tl?.captionTracks?.length) throw httpError(404, "이 영상은 자막이 없거나 비활성화되어 있습니다. 자막 파일을 업로드해 보세요.");
  return tl;
}

async function fetchTimedText(url) {
  const xml = await (await ytFetch(url)).text();
  const out = [];
  const re = /<text start="([\d.]+)"(?: dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g;
  let m;
  while ((m = re.exec(xml))) {
    const text = decodeEntities(m[3].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (text) out.push({ start: parseFloat(m[1]), duration: parseFloat(m[2] || "0"), text });
  }
  return out;
}

async function ytFetch(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", Cookie: "CONSENT=YES+1", ...(init.headers || {}) },
  });
  if (res.status === 429) throw httpError(429, "YouTube가 요청을 차단했습니다. 잠시 후 다시 시도하세요.");
  if (!res.ok) throw httpError(502, `YouTube 요청 실패 (${res.status})`);
  return res;
}

function decodeEntities(s) {
  // Captions are often double-escaped (&amp;#39;), so decode twice.
  for (let i = 0; i < 2; i++) {
    s = s
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
      .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  }
  return s;
}

function allowedOrigins(env) {
  return (env.ALLOWED_ORIGINS || "*").split(",").map((s) => s.trim());
}

function originAllowed(request, env) {
  const allowed = allowedOrigins(env);
  return allowed.includes("*") || allowed.includes(request.headers.get("Origin") || "");
}

function corsHeaders(request, env) {
  const allowed = allowedOrigins(env);
  const origin = request.headers.get("Origin") || "";
  const allow = allowed.includes("*") ? "*" : allowed.includes(origin) ? origin : allowed[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
}

function json(body, status, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function withHeaders(res, headers) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) r.headers.set(k, v);
  return r;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
