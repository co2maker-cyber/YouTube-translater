// Shared by the site (GitHub Pages) and the translation job (GitHub Actions,
// scripts/translate.mjs). Videos translated by the job are stored in data/;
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
