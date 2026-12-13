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
 * Set ALLOWED_ORIGINS (comma separated) in the Worker settings to restrict
 * which sites may use it; "*" (default) allows any site.
 */

const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const INNERTUBE_CONTEXT = { client: { clientName: "ANDROID", clientVersion: "20.10.38" } };

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "GET") return json({ error: "GET only" }, 405, cors);

    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "/health") return json({ ok: true }, 200, cors);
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

function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || "*").split(",").map((s) => s.trim());
  const origin = request.headers.get("Origin") || "";
  const allow = allowed.includes("*") ? "*" : allowed.includes(origin) ? origin : allowed[0];
  return { "Access-Control-Allow-Origin": allow, "Access-Control-Allow-Methods": "GET, OPTIONS", Vary: "Origin" };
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
