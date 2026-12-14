// Shared by the site, the translation job (GitHub Actions, scripts/translate.mjs).
// The site translates a link live through the Cloudflare Worker caption relay
// (worker/worker.js); videos translated by the job are stored in data/;
// uploaded subtitle files are translated right in the browser.

export const LANGUAGES = {
  ko: "Korean", en: "English", ja: "Japanese", "zh-Hans": "Simplified Chinese",
  "zh-Hant": "Traditional Chinese", es: "Spanish", fr: "French", de: "German",
  pt: "Portuguese", ru: "Russian", vi: "Vietnamese", th: "Thai", id: "Indonesian",
  it: "Italian", ar: "Arabic", hi: "Hindi", tr: "Turkish",
};

const ID_RE = /^[A-Za-z0-9_-]{11}$/;

export function extractVideoId(input) {
  let s = (input || "").trim();
  if (ID_RE.test(s)) return s;
  if (!/^https?:\/\//.test(s)) s = "https://" + s;
  let u;
  try { u = new URL(s); } catch { throw new Error("올바른 YouTube 링크가 아닙니다."); }
  const host = u.hostname.toLowerCase().replace(/^(www\.|m\.)/, "");
  let id = null;
  if (host === "youtu.be") id = u.pathname.slice(1).split("/")[0];
  else if (host.endsWith("youtube.com") || host.endsWith("youtube-nocookie.com")) {
    if (u.pathname === "/watch") id = u.searchParams.get("v");
    else id = (u.pathname.match(/^\/(shorts|embed|live|v)\/([^/?#]+)/) || [])[2];
  }
  if (id && ID_RE.test(id)) return id;
  throw new Error("올바른 YouTube 링크가 아닙니다.");
}

// ------------------------------------------------------------- caption relay (Cloudflare Worker)
// Browsers can't read YouTube captions (no CORS), so the Worker fetches them.
// Same shape as scripts/youtube.mjs getCaptions; errors carry the Worker's message.
export function relayCaptions(relayBase) {
  return async (videoId, lang, tlang) => {
    const u = new URL("api/captions", relayBase);
    u.searchParams.set("v", videoId);
    if (lang) u.searchParams.set("lang", lang);
    if (tlang) u.searchParams.set("tlang", tlang);
    let r;
    try { r = await fetch(u); } catch { throw Object.assign(new Error("자막 중계 서버(Cloudflare)에 연결할 수 없습니다."), { relayDown: true }); }
    const data = await r.json().catch(() => null);
    if (!data) throw Object.assign(new Error(`자막 중계 서버가 응답하지 않습니다 (${r.status}).`), { relayDown: true });
    if (!r.ok) throw Object.assign(new Error(data.error || `자막을 가져오지 못했습니다 (${r.status})`), { status: r.status });
    return data;
  };
}

// ------------------------------------------------------------- stored translations (data/)
// Results written by the "Translate video" workflow. Returns null if this
// video hasn't been translated into `target` yet.
export async function loadStored(videoId, target, base = "data/") {
  const r = await fetch(`${base}${videoId}.${target}.json`, { cache: "no-cache" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`저장된 번역을 불러오지 못했습니다 (${r.status})`);
  return r.json();
}

export async function loadLibrary(base = "data/") {
  try {
    const r = await fetch(`${base}index.json`, { cache: "no-cache" });
    return r.ok ? await r.json() : [];
  } catch { return []; }
}

// ------------------------------------------------------------- translation queue status
// Recent runs of the "Translate video" workflow, read from the public GitHub API
// (no token; 60 requests per hour per visitor, so callers poll sparingly).
export async function translateRuns(repo) {
  if (!repo) return [];
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/translate.yml/runs?per_page=20`);
    return r.ok ? (await r.json()).workflow_runs || [] : [];
  } catch { return []; }
}

const ACTIVE = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);

// The run translating this video into `target`, if one is queued or running.
// Runs are named "번역 <target>: <link>" (run-name in translate.yml).
export function activeRun(runs, videoId, target) {
  return runs.find((r) => ACTIVE.has(r.status) && (r.display_title || "").includes(videoId)
    && (r.display_title || "").includes(` ${target}:`)) || null;
}

export function lastRun(runs, videoId, target) {
  return runs.find((r) => (r.display_title || "").includes(videoId) && (r.display_title || "").includes(` ${target}:`)) || null;
}

// Typical seconds from pressing "Run workflow" to the result showing on the
// site: median of recent successful runs plus about a minute for GitHub Pages.
export const PAGES_SECONDS = 60;
export function estimateSeconds(runs) {
  const took = runs
    .filter((r) => r.conclusion === "success" && r.run_started_at && r.updated_at)
    .map((r) => (Date.parse(r.updated_at) - Date.parse(r.created_at || r.run_started_at)) / 1000)
    .filter((s) => s > 0 && s < 3600)
    .sort((a, b) => a - b);
  const median = took.length ? took[Math.floor(took.length / 2)] : 60;
  return Math.round(median + PAGES_SECONDS);
}

export function formatDuration(sec) {
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60), s = sec % 60;
  return m ? (s ? `${m}분 ${s}초` : `${m}분`) : `${s}초`;
}

// ------------------------------------------------------------- subtitle files
export function parseSubtitles(content) {
  const TS = "(?:(\\d+):)?(\\d{1,2}):(\\d{2})[.,](\\d{1,3})";
  const cue = new RegExp(`${TS}\\s*-->\\s*${TS}`);
  const sec = (h, m, s, ms) => (+h || 0) * 3600 + +m * 60 + +s + +ms.padEnd(3, "0") / 1000;
  const out = [];
  content = content.replace(/\r\n?/g, "\n").replace(/^﻿/, "");
  for (const block of content.split(/\n\s*\n/)) {
    const lines = block.split("\n").filter((l) => l.trim());
    const i = lines.findIndex((l) => cue.test(l));
    if (i < 0) continue;
    const m = lines[i].match(cue);
    const start = sec(m[1], m[2], m[3], m[4]), end = sec(m[5], m[6], m[7], m[8]);
    const text = lines.slice(i + 1).map((l) => l.replace(/<[^>]+>/g, "").trim()).join(" ").trim();
    if (text) out.push({ start, duration: Math.max(0, end - start), text, translation: "" });
  }
  if (!out.length) throw new Error("자막 파일을 해석하지 못했습니다. SRT 또는 VTT 형식인지 확인하세요.");
  return out;
}

// ------------------------------------------------------------- helpers
async function pool(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  });
  await Promise.all(workers);
}

// ------------------------------------------------------------- Google (free, unofficial endpoint)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const GOOGLE_RETRY = { tries: 4, baseMs: 1500 };

async function googleTranslate(text, target, source = "auto") {
  const u = new URL("https://translate.googleapis.com/translate_a/single");
  u.search = new URLSearchParams({ client: "gtx", sl: source, tl: target, dt: "t", q: text });
  // The free endpoint answers 429 when hit too fast: back off and retry
  // (1.5s, 3s, 6s) instead of failing the whole video on one busy reply.
  for (let attempt = 0; ; attempt++) {
    let r;
    try { r = await fetch(u); } catch { r = null; }
    if (r?.ok) {
      const data = await r.json();
      // data[2] is the language Google detected when source is "auto".
      return { text: (data[0] || []).map((p) => p[0]).join(""), lang: data[2] || null };
    }
    const retryable = !r || r.status === 429 || r.status >= 500;
    if (!retryable || attempt + 1 >= GOOGLE_RETRY.tries) {
      throw new Error(r ? `Google 번역 요청 실패 (${r.status}). 잠시 후 다시 시도하세요.` : "Google 번역에 연결할 수 없습니다.");
    }
    await sleep(GOOGLE_RETRY.baseMs * 2 ** attempt);
  }
}

// Translates every segment in place and returns the source language Google
// detected most often (e.g. "en"), so callers don't need to know it up front.
export async function translateWithGoogle(segments, target, onProgress, source = "auto") {
  const tl = target === "zh-Hans" ? "zh-CN" : target === "zh-Hant" ? "zh-TW" : target;
  const seen = new Map();
  const note = (lang) => lang && seen.set(lang, (seen.get(lang) || 0) + 1);
  // Group lines into requests of ~1500 chars, one line per row.
  const groups = [];
  let cur = [], len = 0;
  segments.forEach((s, i) => {
    if (cur.length && len + s.text.length > 1500) { groups.push(cur); cur = []; len = 0; }
    cur.push(i); len += s.text.length + 1;
  });
  if (cur.length) groups.push(cur);
  let done = 0;
  await pool(groups, 2, async (idx) => {
    const joined = idx.map((i) => segments[i].text.replace(/\n/g, " ")).join("\n");
    const res = await googleTranslate(joined, tl, source);
    note(res.lang);
    const lines = res.text.split("\n");
    if (lines.length === idx.length) idx.forEach((i, k) => { segments[i].translation = lines[k].trim(); });
    else for (const i of idx) segments[i].translation = (await googleTranslate(segments[i].text, tl, source)).text.trim();
    onProgress?.(++done, groups.length);
  });
  return [...seen].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

// ------------------------------------------------------------- whole video
const base = (code) => (code || "").split("-")[0].toLowerCase();

// getCaptions(videoId, lang, tlang) returns { source_lang, translated_to, segments }:
// scripts/youtube.mjs in Node, or the Cloudflare Worker relay in the browser.
// engine: "auto" tries YouTube's translation and falls back to Google;
// "youtube" or "google" uses only that one.
export async function translateVideoWith(getCaptions, input, target, engine = "auto", log = () => {}, onProgress = null) {
  const videoId = extractVideoId(input);
  if (!LANGUAGES[target]) throw new Error(`지원하지 않는 언어입니다: ${target}`);
  if (!["auto", "youtube", "google"].includes(engine)) throw new Error(`알 수 없는 번역 방식입니다: ${engine}`);

  log(`자막 가져오는 중: ${videoId}`);
  let data;
  if (engine !== "google") {
    try {
      data = await getCaptions(videoId, "", target);
    } catch (e) {
      // Only a track YouTube can't translate is worth retrying with Google.
      if (engine === "youtube" || !/자동 번역을 지원하지/.test(e.message)) throw e;
      log("YouTube 자동번역을 쓸 수 없어 Google 번역으로 바꿉니다.");
    }
  }
  data = data || (await getCaptions(videoId, "", ""));
  const source = data.source_lang;
  const segments = data.segments;
  log(`자막 ${segments.length}줄, 원문 언어: ${source} (자막에서 인식)`);

  let used;
  if (base(source) === base(target)) {
    // Already in the target language: show the captions as they are.
    for (const s of segments) s.translation = s.text;
    used = "none";
  } else if (data.translated_to && segments.some((s) => s.translation)) {
    used = "youtube";
  } else {
    if (engine === "youtube") {
      throw new Error(data.translate_error
        ? `YouTube 자동번역을 가져오지 못했습니다: ${data.translate_error} 번역 방식을 auto나 google로 바꿔 보세요.`
        : "YouTube 자동번역 결과가 비어 있습니다. 번역 방식을 auto나 google로 바꿔 보세요.");
    }
    if (data.translate_error) log(`YouTube 자동번역을 가져오지 못해 Google 번역으로 바꿉니다: ${data.translate_error}`);
    log(`Google 번역으로 ${target} 번역`);
    await translateWithGoogle(segments, target, (d, t) => { log(`  번역 ${d}/${t}`); onProgress?.(d, t); }, base(source) || "auto");
    used = "google";
  }
  return { video_id: videoId, source_lang: source, target_lang: target, engine: used, segments };
}

// ------------------------------------------------------------- AI translation (Cloudflare Worker + Claude)
// Reads the Worker's NDJSON stream; onEvent gets {type:"status"|"progress", ...}.
// Resolves with the result; rejects with .code ("no_key", "rate", "daily", ...)
// or .relayDown when the Worker can't be reached.
export async function translateWithAI(relayBase, videoId, target, onEvent, { fresh = false } = {}) {
  const u = new URL("api/translate", relayBase);
  u.search = new URLSearchParams({ v: videoId, target, ...(fresh ? { fresh: "1" } : {}) });
  let r;
  try { r = await fetch(u); } catch { throw Object.assign(new Error("번역 서버(Cloudflare)에 연결할 수 없습니다."), { relayDown: true }); }
  const type = r.headers.get("content-type") || "";
  if (!type.includes("ndjson")) {
    const data = type.includes("json") ? await r.json().catch(() => null) : null;
    if (!data) throw Object.assign(new Error(`번역 서버가 응답하지 않습니다 (${r.status}).`), { relayDown: true });
    throw Object.assign(new Error(data.error || `AI 번역 실패 (${r.status})`), { code: data.code, status: r.status });
  }
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    buf += dec.decode(value || new Uint8Array(), { stream: !done });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const lineText = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!lineText) continue;
      const ev = JSON.parse(lineText);
      if (ev.type === "result") return ev.result;
      if (ev.type === "error") throw Object.assign(new Error(ev.error), { code: ev.code, status: ev.status });
      onEvent?.(ev);
    }
    if (done) break;
  }
  throw Object.assign(new Error("번역 서버와의 연결이 끊겼습니다. 다시 시도하세요."), { code: "cut" });
}
