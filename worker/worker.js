// Cloudflare Worker: serves the site (index.html, assets/, data/) and relays
// YouTube captions to browsers, which can't read them directly (no CORS).
//
//   GET /api/translate?v=VIDEO_ID&target=ko[&fresh=1]   (fresh: ignore the saved translation)
//   -> NDJSON stream: {"type":"status"|"progress"|"result"|"error", ...}
//   Natural translation with Claude, using the site owner's ANTHROPIC_API_KEY
//   secret. Results are kept in KV so each video is paid for once; new
//   translations are limited per visitor (LIMITER) and per day (DAILY_LIMIT).
//
//   POST /api/listen  {v, target, offset, audio: base64 WAV (16 kHz mono), context: [earlier lines], lang}
//   -> {language, segments: [{start, duration, text, translation}], engine}
//   Speech recognition (Workers AI Whisper) of one audio chunk from the video,
//   translated with Claude when the AI key is set. Used for live listening
//   (tab audio while the video plays) and for uploaded audio/video files.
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
import { fillGaps, isHeard, isMadeUp, isSung, mergeHearings, splitSegment, wordsIn } from "./segments.js";
import { NOVA_MISSING, base64ToBytes, novaSegments, recognizeNova } from "./nova.js";
import { bytesToBase64, splitWav } from "./wav.js";
import { MAX_CHUNK_SECONDS, MAX_LINES, RETRY, WHISPER_MODEL } from "./settings.js";

const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") return json({ ok: true }, 200, cors(request, env));
    if (url.pathname === "/api/translate") return handleTranslate(request, env, ctx, url);
    if (url.pathname === "/api/listen") return handleListen(request, env);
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
      const body = await captionsFor(env, v, lang, tlang);
      const res = json(body, 200, { "Cache-Control": "public, max-age=21600" });
      if (cache) ctx?.waitUntil?.(cache.put(key, res.clone()));
      return withHeaders(res, headers);
    } catch (e) {
      return json({ error: e.message || String(e) }, e.status || 502, headers);
    }
  },
};

// ------------------------------------------------------------- captions, kept
// YouTube turns away some requests from Cloudflare and lets others through, so
// captions fetched once are kept in KV for a week: a later translation (or a
// visitor) doesn't depend on YouTube letting that particular request through.
// (The Cache API above does nothing on *.workers.dev.)
async function captionsFor(env, v, lang, tlang) {
  const kv = env.TRANSLATIONS;
  // cap2: auto-generated captions re-cut at pauses (v1.22).
  const key = `cap3:${v}:${lang}:${tlang}`;
  const kept = kv && (await kv.get(key, "json").catch(() => null));
  if (kept) return kept;
  const body = await withRetry(() => getCaptions(v, lang, tlang));
  if (kv) await kv.put(key, JSON.stringify(body), { expirationTtl: 7 * 86400 }).catch(() => {});
  return body;
}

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
  // t5: shorter cues (about 4 s at most) on captions re-cut at pauses (v1.28).
  // Translations kept under older keys are no longer used.
  const cacheKey = `t5:${model}:${v}:${target}`;
  const fresh = url.searchParams.get("fresh") === "1"; // translate again, replacing the saved one
  const cached = !fresh && kv && (await kv.get(cacheKey, "json"));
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
      const data = await captionsFor(env, v, "", "").catch((e) => { throw Object.assign(e, { code: "captions" }); });
      let segments = data.segments.map(({ start, duration, text }) => ({ start, duration, text, translation: "" }));
      if (segments.length > MAX_LINES) throw new ClaudeError(`영상이 너무 깁니다(자막 ${segments.length}줄). AI 번역은 ${MAX_LINES}줄까지 합니다.`, 413, "too_long_video");
      let used = "claude";
      if (base(data.source_lang) === base(target)) {
        for (const s of segments) s.translation = s.text;
        used = "none";
      } else {
        if (kv) { await kv.put(dayKey, String(usedToday + 1), { expirationTtl: 2 * DAY }); counted = true; }
        await send({ type: "status", message: `AI가 자막 ${segments.length}줄을 자연스럽게 번역하는 중…` });
        const title = await videoTitle(v);
        segments = await translateWithClaude(makeClient(env), segments, target, data.source_lang, { model, effort, title },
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

// ------------------------------------------------------------- speech recognition
// bytes: the start of the file (header); total: the whole file's length in bytes.
function wavSeconds(bytes, total = bytes.length) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o) => String.fromCharCode(...bytes.subarray(o, o + 4));
  if (bytes.length < 44 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  // Walk the chunks for "fmt " and "data".
  let o = 12, rate = 0, channels = 0, bits = 0, dataLen = 0;
  while (o + 8 <= bytes.length) {
    const id = tag(o), len = dv.getUint32(o + 4, true);
    if (id === "fmt ") { channels = dv.getUint16(o + 10, true); rate = dv.getUint32(o + 12, true); bits = dv.getUint16(o + 22, true); }
    if (id === "data") { dataLen = Math.min(len, total - o - 8); break; }
    o += 8 + len + (len % 2);
  }
  if (!rate || !channels || !bits) return null;
  return dataLen / (rate * channels * (bits / 8));
}

// Only the header is decoded: turning the whole ~2 MB chunk into bytes costs CPU
// time the Workers free plan (about 10 ms a request) can't spare.
function base64Head(b64, bytes = 4096) {
  const bin = atob(b64.slice(0, Math.ceil(bytes / 3) * 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function handleListen(request, env) {
  const headers = cors(request, env);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...headers, "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Allow-Methods": "POST, OPTIONS" } });
  if (request.method !== "POST") return json({ error: "POST만 지원합니다." }, 405, headers);
  if (!env.AI) return json({ error: "이 사이트에는 음성 인식이 설정되어 있지 않습니다.", code: "no_ai" }, 503, headers);
  if (Number(request.headers.get("Content-Length") || 0) > 4_500_000) return json({ error: "오디오 조각이 너무 큽니다." }, 413, headers);

  let body;
  try { body = await request.json(); } catch { return json({ error: "요청을 해석하지 못했습니다." }, 400, headers); }
  const { v = "", target = "", offset = 0, audio = "", context = [], lang = "", quality = "", title = "", debug = false } = body || {};
  if (v && !ID_RE.test(v)) return json({ error: "올바른 영상 ID가 아닙니다." }, 400, headers);
  if (!LANGUAGES[target]) return json({ error: "지원하지 않는 언어입니다." }, 400, headers);
  if (lang && !LANG_RE.test(lang)) return json({ error: "올바른 언어 코드가 아닙니다." }, 400, headers);
  if (typeof audio !== "string" || !audio) return json({ error: "오디오가 없습니다." }, 400, headers);
  let bytes;
  try { bytes = base64Head(audio); } catch { return json({ error: "오디오를 해석하지 못했습니다." }, 400, headers); }
  const pad = audio.endsWith("==") ? 2 : audio.endsWith("=") ? 1 : 0;
  const seconds = wavSeconds(bytes, Math.floor(audio.length / 4) * 3 - pad);
  if (seconds == null) return json({ error: "16kHz WAV 오디오만 받습니다." }, 400, headers);
  if (seconds > MAX_CHUNK_SECONDS + 1) return json({ error: `오디오 조각은 ${MAX_CHUNK_SECONDS}초까지입니다.` }, 413, headers);

  if (env.LISTEN_LIMITER) {
    const { success } = await env.LISTEN_LIMITER.limit({ key: request.headers.get("CF-Connecting-IP") || "unknown" });
    if (!success) return json({ error: "음성 인식 요청이 너무 잦습니다. 잠시 후 다시 시도하세요.", code: "rate" }, 429, headers);
  }
  // Daily cap in audio minutes (Workers AI free allowance is roughly 200 minutes a day).
  const kv = env.TRANSLATIONS;
  const dayKey = `audio:${new Date().toISOString().slice(0, 10)}`;
  const limitMin = Number(env.DAILY_AUDIO_MINUTES || 180);
  const usedSec = kv ? Number((await kv.get(dayKey)) || 0) : 0;
  if (kv && usedSec / 60 >= limitMin) {
    return json({ error: `오늘 음성 인식 한도(${limitMin}분)를 다 썼습니다. 내일 다시 시도하세요.`, code: "daily" }, 429, headers);
  }
  if (kv) await kv.put(dayKey, String(Math.round(usedSec + seconds)), { expirationTtl: 2 * DAY });

  const before = (Array.isArray(context) ? context : []).slice(-6).map((t) => String(t).slice(0, 300));
  const shortTitle = String(title || "").replace(/\s+/g, " ").trim().slice(0, 120);
  const hint = [shortTitle, before.join(" ")].filter(Boolean).join(". ").slice(-500);
  // quality "song": a stretch of a file where nothing was heard although there was
  // sound (usually singing under music), sent again on its own.
  const song = quality === "song";
  const whisper = (vad, piece) => env.AI.run(WHISPER_MODEL, {
    audio: piece,
    // The voice filter skips music and silence, which Whisper would otherwise fill
    // with made-up text, but it also throws away singing.
    vad_filter: vad,
    // Without it, skip silences over 2 s inside the speech, where Whisper makes things up
    // (not for a song: the music under it is not silence, and lines were lost there).
    ...(vad || song ? {} : { hallucination_silence_threshold: 2 }),
    // A whole file can wait a little longer for a more careful search (default 5).
    beam_size: quality === "file" || song ? 8 : 5,
    condition_on_previous_text: false,
    ...(lang ? { language: base(lang) } : {}),
    // The title (names, a song's name) and the last lines heard steer the spelling.
    // A song gets the title only: over music Whisper tends to repeat its prompt.
    ...((song ? shortTitle : hint) ? { initial_prompt: song ? shortTitle : hint } : {}),
  });
  // A whole file's piece (or a song stretch) is heard in parts of about 10 s, cut
  // at pauses, all at once: Whisper given 30 s or more of dense talk sometimes
  // writes down only the last second or two of it. Times are put back in place.
  let parts = null;
  const recognize = async (vad) => {
    if (quality !== "file" && !song) return whisper(vad, audio);
    parts ||= splitWav(base64ToBytes(audio)).map((p) => ({ start: p.start, audio: bytesToBase64(p.bytes) }));
    if (parts.length === 1) return whisper(vad, audio);
    const shift = (x, d) => ({ ...x, start: x.start + d, end: x.end + d });
    const heardParts = await Promise.all(parts.map((p) => whisper(vad, p.audio)));
    return {
      transcription_info: heardParts.find((r) => r?.transcription_info?.language)?.transcription_info || heardParts[0]?.transcription_info,
      segments: heardParts.flatMap((r, k) => (r?.segments || []).map((x) => ({ ...shift(x, parts[k].start), ...(x.words ? { words: x.words.map((w) => shift(w, parts[k].start)) } : {}) }))),
    };
  };
  // debug: what Whisper heard before any filtering (for checking why lines are missing).
  const rawHeard = [];
  const note = (res, pass) => { if (debug) for (const s of res?.segments || []) rawHeard.push({ pass, start: s.start, end: s.end, text: s.text, no_speech_prob: s.no_speech_prob, avg_logprob: s.avg_logprob, compression_ratio: s.compression_ratio }); return res; };
  const keep = (res, test = isHeard) => (note(res, res === asr ? "first" : "second")?.segments || [])
    .filter((s) => test(s))
    .flatMap(splitSegment) // long stretches of talk (songs especially) become subtitle-sized pieces
    .filter((s) => test(s));
  let asr, heard, heardBy = "whisper", asrNote = null;
  // A whole file is heard by Nova-3 and by Whisper (in ~10 s parts) at the same
  // time: measured on speech under music, each drops different lines, so the two
  // fill each other's gaps and Claude sees both wordings. Whisper alone when
  // Nova-3 fails, hears nothing, or lacks the language.
  let novaLang = null;
  const useNova = quality === "file" && env.FILE_ASR !== "whisper" && !NOVA_MISSING.has(base(lang));
  const novaHeard = !useNova ? Promise.resolve(null) : (async () => {
    try {
      const raw = await recognizeNova(env.AI, base64ToBytes(audio), base(lang));
      const nova = novaSegments(raw);
      const lines = nova.segments.filter((s) => !isMadeUp(s.text)).flatMap(splitSegment);
      // Why Nova-3 wasn't used, for checking from outside (no audio or text in it).
      if (!lines.length) asrNote = "nova-3: no words";
      novaLang = nova.language;
      return lines.length ? lines : null;
    } catch (e) {
      asrNote = `nova-3: ${String(e?.message || e).slice(0, 200)}`;
      console.log("nova-3 failed, using Whisper:", asrNote);
      return null;
    }
  })();
  // Nova-3 counts as one more listen toward the daily minutes.
  if (useNova && kv) await kv.put(dayKey, String(Math.round(usedSec + 3 * seconds)), { expirationTtl: 2 * DAY });
  try {
    if (song) {
      asr = await recognize(false);
      heard = keep(asr, (s) => isSung(s, hint));
    } else {
      asr = await recognize(true);
      heard = keep(asr);
      // The voice filter drops singing and quiet words. A whole file is listened to
      // a second time without it and its gaps filled from that; live listening only
      // when a piece came back nearly empty.
      if (quality === "file" || (seconds >= 8 && wordsIn(heard) < seconds / 4)) {
        if (kv && !useNova) await kv.put(dayKey, String(Math.round(usedSec + 2 * seconds)), { expirationTtl: 2 * DAY });
        const again = await recognize(false).catch(() => null);
        if (again) {
          heard = fillGaps(heard, keep(again));
          if (!asr?.transcription_info?.language) asr = again;
        }
      }
    }
  } catch (e) {
    if (!(await novaHeard)) return json({ error: `음성 인식에 실패했습니다: ${e.message || e}`, code: "asr" }, 502, headers);
    heard = [];
  }
  const novaLines = await novaHeard;
  if (novaLines) {
    heard = mergeHearings(novaLines, heard || []);
    heardBy = "nova-3+whisper";
    if (novaLang || lang) asr = { transcription_info: { language: novaLang || lang } };
  }
  const language = asr?.transcription_info?.language || lang || null;
  let segments = heard
    .map((s) => ({
      start: Math.round((Number(offset) + s.start) * 100) / 100,
      duration: Math.max(0.3, Math.round((s.end - s.start) * 100) / 100),
      text: s.text,
      ...(s.also ? { also: s.also } : {}), // a second recognizer's words for the same moment
      translation: "",
    }));

  let engine = "none";
  if (segments.length && base(language) !== base(target)) {
    if (env.ANTHROPIC_API_KEY) {
      try {
        segments = await translateWithClaude(makeClient(env), segments, target, language,
          { model: env.CLAUDE_MODEL || "claude-opus-5-5", effort: quality === "file" || song ? env.CLAUDE_EFFORT || "medium" : env.LISTEN_EFFORT || "low", before, maxCueLines: 3, maxGap: 0.3, maxSpan: 6, fixSource: true, title: shortTitle || null });
        engine = "claude";
      } catch (e) {
        return json({ language, segments, engine: null, error: e.message, code: "translate" }, 200, headers);
      }
    } else {
      engine = null; // the site translates with Google instead
    }
  } else {
    for (const s of segments) s.translation = s.text;
  }
  return json({ language, segments, engine, asr: heardBy, ...(asrNote ? { asr_note: asrNote } : {}), ...(debug ? { raw: rawHeard } : {}) }, 200, headers);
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
