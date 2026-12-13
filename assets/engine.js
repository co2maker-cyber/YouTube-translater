// Browser-only mode (e.g. GitHub Pages): captions come from the caption relay
// Worker or an uploaded file; translation runs in the browser.

import { claudeParams, readTranslations } from "./claude.js";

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

// ------------------------------------------------------------- captions
export async function fetchCaptions(workerUrl, videoId, tlang) {
  if (!workerUrl) throw new Error("자막 중계(Worker) 주소가 설정되지 않았습니다. '설정'에서 입력하거나 자막 파일을 업로드하세요.");
  const u = new URL("captions", workerUrl.replace(/\/?$/, "/"));
  u.searchParams.set("v", videoId);
  if (tlang) u.searchParams.set("tlang", tlang);
  let r;
  try { r = await fetch(u); } catch { throw new Error("자막 중계 서버에 연결할 수 없습니다. 주소를 확인하세요."); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `자막을 가져오지 못했습니다 (${r.status})`);
  return data;
}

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

function chunks(n, size) {
  const out = [];
  for (let i = 0; i < n; i += size) out.push([i, Math.min(n, i + size)]);
  return out;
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
      return (data[0] || []).map((p) => p[0]).join("");
    }
    const retryable = !r || r.status === 429 || r.status >= 500;
    if (!retryable || attempt + 1 >= GOOGLE_RETRY.tries) {
      throw new Error(r ? `Google 번역 요청 실패 (${r.status}). 잠시 후 다시 시도하세요.` : "Google 번역에 연결할 수 없습니다.");
    }
    await sleep(GOOGLE_RETRY.baseMs * 2 ** attempt);
  }
}

export async function translateWithGoogle(segments, target, onProgress) {
  const tl = target === "zh-Hans" ? "zh-CN" : target === "zh-Hant" ? "zh-TW" : target;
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
    const lines = (await googleTranslate(joined, tl)).split("\n");
    if (lines.length === idx.length) idx.forEach((i, k) => { segments[i].translation = lines[k].trim(); });
    else for (const i of idx) segments[i].translation = (await googleTranslate(segments[i].text, tl)).trim();
    onProgress?.(++done, groups.length);
  });
}

// ------------------------------------------------------------- Claude
// Two ways to reach Claude: the visitor's own API key (straight from this
// browser to api.anthropic.com), or the site owner's key kept as a secret in
// the caption relay Worker (POST /translate). The key never reaches the page
// in the second case.

// Pinned copy kept in the repo (not a CDN), since this code handles the API key.
const SDK_URL = "./vendor/anthropic-sdk.js";

async function ownKeyCaller(apiKey, model) {
  const { default: Anthropic } = await import(SDK_URL);
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
  return async (payload) => {
    let msg;
    try {
      msg = await client.beta.messages.stream(claudeParams(model, payload)).finalMessage();
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) throw new Error("Claude API 키가 올바르지 않습니다.");
      if (e instanceof Anthropic.RateLimitError) throw new Error("Claude API 사용량 한도에 도달했습니다. 잠시 후 다시 시도하세요.");
      if (e instanceof Anthropic.APIConnectionError) throw new Error("Claude API에 연결할 수 없습니다.");
      if (e instanceof Anthropic.APIError) throw new Error(`Claude API 오류 (${e.status}): ${e.message}`);
      throw e;
    }
    return readTranslations(msg);
  };
}

function siteKeyCaller(workerUrl) {
  const u = new URL("translate", workerUrl.replace(/\/?$/, "/"));
  return async (payload) => {
    let r;
    try {
      r = await fetch(u, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    } catch { throw new Error("번역 서버(Worker)에 연결할 수 없습니다."); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `Claude 번역 실패 (${r.status})`);
    return data.translations || [];
  };
}

// Asks the Worker whether the site offers Claude translation with its own key.
export async function siteClaudeAvailable(workerUrl) {
  if (!workerUrl) return false;
  try {
    const r = await fetch(new URL("health", workerUrl.replace(/\/?$/, "/")));
    return !!(await r.json()).claude;
  } catch { return false; }
}

// opts: { apiKey, model } for the visitor's own key, or { workerUrl } for the site's key.
export async function translateWithClaude(segments, target, source, opts, onProgress) {
  const call = opts.apiKey ? await ownKeyCaller(opts.apiKey, opts.model) : siteKeyCaller(opts.workerUrl);
  const batches = chunks(segments.length, 60);
  let done = 0;

  await pool(batches, opts.apiKey ? 4 : 2, async ([a, b]) => {
    const ctx = [];
    for (let i = Math.max(0, a - 5); i < a; i++) ctx.push({ id: i, text: segments[i].text });
    const result = new Map();
    for (let attempt = 0; attempt < 2; attempt++) {
      const missing = [];
      for (let i = a; i < b; i++) if (!result.has(i)) missing.push({ id: i, text: segments[i].text });
      if (!missing.length) break;
      const got = await call({
        source_language: source ? LANGUAGES[source] || source : "auto-detect",
        target_language: LANGUAGES[target] || target,
        context: ctx,
        translate: missing,
      });
      for (const t of got) if (t.id >= a && t.id < b) result.set(t.id, t.text);
    }
    for (let i = a; i < b; i++) segments[i].translation = result.get(i) || segments[i].text;
    onProgress?.(++done, batches.length);
  });
}

// ------------------------------------------------------------- local cache
export const cache = {
  key: (...p) => "ytt:" + p.join("|"),
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); }
    catch {
      // Storage full: drop old entries and try once more.
      Object.keys(localStorage).filter((x) => x.startsWith("ytt:")).forEach((x) => localStorage.removeItem(x));
      try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* give up */ }
    }
  },
};
