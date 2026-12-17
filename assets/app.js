import * as engine from "./engine.js";
import * as listen from "./listen.js";
import * as burn from "./burn.js";
import { VERSIONS } from "./version.js";
import { needsRemux, remuxToSeekable } from "./remux.js";
import { shownText, timeForDisplay } from "./timing.js";

const $ = (id) => document.getElementById(id);
const CFG = window.APP_CONFIG || {};
const state = {
  job: 0, player: null, ready: false, segments: [], current: -1, offset: 0, videoId: null, result: null,
  live: null, liveLast: null, // live listening (tab audio) and the line it heard last
  yt: null, ytReady: false,   // the YouTube player (state.player points at it unless a local file plays)
  localFile: null,            // video file playing instead of YouTube
};

// Languages Whisper hears well enough to pick from (its own codes; Chinese is one entry).
const SPOKEN = ["en", "zh", "yue", "ja", "ko", "ru", "es", "fr", "de", "it", "pt", "vi", "th", "id", "ar", "hi", "tr", "uk", "pl", "nl"];

init();

// ------------------------------------------------------------- setup
async function init() {
  for (const [code, name] of Object.entries(engine.LANGUAGES)) $("target").add(new Option(`${koName(code) || name} (${code})`, code));
  $("target").value = localStorage.getItem("target") || "ko";
  // Spoken language, for making subtitles from the sound (Whisper language codes).
  for (const code of SPOKEN) $("source").add(new Option(`${koName(code) || code} (${code})`, code));
  $("source").value = localStorage.getItem("source") || "";
  $("source").addEventListener("change", () => localStorage.setItem("source", $("source").value));

  // Translations saved before the movie-style subtitles (old key names) are thrown away.
  Object.keys(localStorage).filter((k) => /^ytt:(ai|ai2|ai3|ai4|listen|file):/.test(k)).forEach((k) => localStorage.removeItem(k));
  renderLibrary();
  renderVersions();

  const params = new URLSearchParams(location.search);
  if (params.get("v")) {
    $("url").value = `https://www.youtube.com/watch?v=${params.get("v")}`;
    if (params.get("lang")) $("target").value = params.get("lang");
    start();
  }
}

// Bottom of the page: current version, and every update when opened.
function renderVersions() {
  const [now] = VERSIONS;
  $("version-now").textContent = `버전 v${now.version} · ${now.date} 업데이트`;
  for (const v of VERSIONS) {
    const li = document.createElement("li");
    li.textContent = `v${v.version} (${v.date}) ${v.note}`;
    $("version-list").append(li);
  }
}

async function renderLibrary() {
  const items = await engine.loadLibrary();
  const list = $("library-list");
  list.innerHTML = "";
  for (const it of items) {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = it.title || it.video_id;
    const lang = document.createElement("span");
    lang.className = "lang";
    lang.textContent = koName(it.target_lang) || it.target_lang;
    b.append(" ", lang);
    b.addEventListener("click", () => {
      $("url").value = `https://www.youtube.com/watch?v=${it.video_id}`;
      $("target").value = it.target_lang;
      start();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
    li.append(b);
    list.append(li);
  }
  $("library").hidden = !items.length;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The video isn't on the site yet. If the "Translate video" workflow is
// working on it, show a countdown from the usual run time and poll data/
// until the result appears; otherwise explain how long a run usually takes.
async function waitForTranslation(videoId, target, job) {
  setBusy(true, "번역 상태를 확인하는 중…");
  let runs = await engine.translateRuns(CFG.repo);
  const estimate = engine.estimateSeconds(runs);
  let run = engine.activeRun(runs, videoId, target);

  if (!run) {
    const others = (await engine.loadLibrary()).filter((e) => e.video_id === videoId).map((e) => koName(e.target_lang) || e.target_lang);
    let msg = "이 영상은 아직 이 언어로 번역되지 않았습니다.";
    if (others.length) msg += ` 번역된 언어: ${others.join(", ")}.`;
    msg += ` 저장소 주인이 GitHub Actions의 'Translate video'에 링크를 넣어 실행하면 보통 약 ${engine.formatDuration(estimate)} 뒤 볼 수 있습니다.`;
    msg += " 실행한 뒤 이 화면에서 다시 '번역해서 보기'를 누르면 남은 시간을 보여 드립니다. 자막 파일이 있으면 아래 '자막 파일 직접 업로드'를 쓰세요.";
    throw Object.assign(new Error(msg), { link: actionsUrl() });
  }

  const started = Date.parse(run.created_at || run.run_started_at) || Date.now();
  const deadline = started + Math.max(estimate * 3, 600) * 1000;
  let nextData = 0, nextRuns = Date.now() + 20000, finishedAt = null;
  while (job === state.job) {
    const now = Date.now();
    const elapsed = (now - started) / 1000;
    const left = estimate - elapsed;
    const msg = run.status === "queued" ? "번역 대기 중" : finishedAt ? "번역 완료, 사이트에 올리는 중" : "번역 중";
    setBusy(true, left > 0 ? `${msg}… 예상 남은 시간 약 ${engine.formatDuration(left)}` : `${msg}… 거의 다 됐습니다`,
      Math.min(0.97, elapsed / estimate));

    if (now >= nextData) {
      nextData = now + 8000;
      const stored = await engine.loadStored(videoId, target);
      if (stored) { loadVideo(videoId); return stored; }
    }
    if (now >= nextRuns && !finishedAt) {
      nextRuns = now + 20000;
      runs = await engine.translateRuns(CFG.repo);
      const latest = runs.find((r) => r.id === run.id) || run;
      if (latest.status === "completed") {
        if (latest.conclusion !== "success") {
          throw Object.assign(new Error("번역 실행이 실패했습니다. YouTube가 GitHub 서버의 요청을 막았거나 자막이 없는 영상일 수 있습니다. 자막 파일이 있으면 아래 '자막 파일 직접 업로드'를 쓰세요."),
            { link: latest.html_url, linkText: " 실행 기록 보기 →" });
        }
        finishedAt = now;
      }
      run = latest;
    }
    if (now > deadline) throw new Error("예상보다 오래 걸리고 있습니다. 잠시 뒤 다시 '번역해서 보기'를 눌러 주세요.");
    await sleep(1000);
  }
  throw new Error("취소됨");
}

// ------------------------------------------------------------- listening to the audio
const listenKey = (videoId, target) => `ytt:listen2:${videoId}.${target}`;

// Adds newly heard lines, replacing older lines for the same moments.
function mergeHeard(result, heard) {
  if (!heard.segments.length) return result;
  const from = heard.segments[0].start - 0.5;
  const last = heard.segments.at(-1);
  const to = last.start + last.duration + 0.5;
  const kept = result.segments.filter((s) => s.start < from || s.start > to);
  return {
    ...result,
    source_lang: result.source_lang || heard.language || null,
    engine: heard.engine && heard.engine !== "none" ? heard.engine : result.engine,
    notice: heard.notice || result.notice || "",
    segments: [...kept, ...heard.segments].sort((a, b) => a.start - b.start),
  };
}

async function startLive() {
  hideError();
  if (state.localFile) return showError("영상 파일은 이미 통째로 소리를 알아듣고 자막을 만들었습니다.");
  if (!state.videoId || !state.player || !state.ready) return showError("먼저 위에 YouTube 링크를 넣고 '번역해서 보기'를 눌러 영상을 띄워 주세요.");
  if (!listen.liveSupported()) return showError("실시간 소리 번역은 PC의 크롬이나 엣지에서만 됩니다. 휴대폰에서는 '파일로 번역'에서 오디오·영상 파일을 올려 주세요.");
  const relay = relayBase();
  if (!relay) return showError("음성 인식 서버(Cloudflare) 주소가 설정되어 있지 않습니다.");
  const videoId = state.videoId, target = $("target").value;
  const key = listenKey(videoId, target);
  const saved = readCache(key);
  let result = saved && (sameSource(saved) || !saved.segments?.length) ? saved
    : { video_id: videoId, source_lang: null, source_choice: sourceChoice() || "auto", target_lang: target, engine: "none", segments: [], from: "audio", made: listen.AUDIO_RESULT_VERSION };
  // From now on the subtitles come from what is heard.
  showResult(result);
  const live = new listen.LiveListener({
    relayBase: relay, v: videoId, target, source: sourceChoice(), title: () => state.player?.getVideoData?.()?.title || "",
    videoTime: () => state.player.getCurrentTime(),
    isPlaying: () => state.player.getPlayerState?.() === 1,
    onStatus: (msg) => { $("listen-status").textContent = msg; },
    onResult: (heard) => {
      if (state.live !== live) return;
      result = mergeHeard(result, heard);
      writeCache(key, result);
      showResult(result);
      if (heard.segments.length) state.liveLast = { seg: heard.segments.at(-1), at: performance.now() };
      $("listen-status").textContent = `듣는 중… 지금까지 ${result.segments.length}줄${heard.notice ? ` · ⚠ ${heard.notice}` : ""}`;
    },
    onEnd: (err) => {
      if (state.live === live) state.live = null;
      $("listen").classList.remove("on");
      $("listen").textContent = "🎧 소리 듣고 번역 (실시간)";
      $("listen-status").textContent = err ? `멈췄습니다: ${err.message}` : `멈췄습니다. 들은 ${result.segments.length}줄은 저장되어 다음에 바로 나옵니다.`;
      if (err) notify("실시간 소리 번역이 멈췄습니다", err.message);
    },
  });
  try {
    await live.start();
  } catch (e) {
    return showError(e.message);
  }
  state.live = live;
  state.liveLast = null;
  $("listen").classList.add("on");
  $("listen").textContent = "■ 듣기 멈춤";
  if (state.player.getPlayerState?.() !== 1) state.player.playVideo();
}

// opts.fresh: made again from scratch (🔄 새로 번역), ignoring what was saved.
async function startMediaFile(opts) {
  const fresh = opts?.fresh === true;
  hideError();
  const f = $("media").files[0];
  if (!f) return showError("오디오나 영상 파일을 선택하세요.");
  const url = $("url").value.trim();
  if (!url) return showError("파일과 같은 영상의 YouTube 링크를 위에 넣어 주세요. 그 영상 위에 자막을 띄웁니다.");
  const relay = relayBase();
  if (!relay) return showError("음성 인식 서버(Cloudflare) 주소가 설정되어 있지 않습니다.");
  state.live?.stop();
  const job = ++state.job;
  const target = $("target").value;
  askNotify();
  let videoId = null;
  try {
    videoId = engine.extractVideoId(url);
    loadVideo(videoId);
    setBusy(true, "파일의 소리를 읽는 중…");
    const key = listenKey(videoId, target);
    const before = fresh ? null : readCache(key);
    if (fresh) localStorage.removeItem(key);
    const save = (r) => { r.media_name = f.name; writeCache(key, r); if (job === state.job) showResult(r); };
    const result = await transcribeUntilDone(relay, f, { v: videoId, target, source: sourceChoice(), resume: before?.from === "audio" && before.complete === false && sameSource(before) ? before : null },
      job, save, "소리를 알아듣고 번역하는 중…");
    if (result.complete) notify("자막을 다 만들었습니다", `${f.name} · 자막 ${result.segments.length}줄`);
    else notify("자막 만들기가 일부 구간에서 멈췄습니다", result.notice || f.name);
    if (job !== state.job) return;
    showResult(result);
    history.replaceState(null, "", `?v=${videoId}&lang=${target}`);
  } catch (e) {
    if (e.cancelled) return;
    notify("자막 만들기가 멈췄습니다", `${f.name} · ${e.message || e}`);
    if (job === state.job) showError(e.message || String(e));
  } finally {
    if (job === state.job) setBusy(false);
  }
}

// ------------------------------------------------------------- video with subtitles burned in
let burning = null;
async function startBurn() {
  hideError();
  if (burning) return;
  if (!state.segments.length) return showError("먼저 영상을 번역해서 자막을 띄워 주세요. 그 자막을 영상 파일에 입힙니다.");
  const f = $("burn-file").files[0] || state.localFile;
  if (!f) return showError("자막을 입힐 원본 영상 파일을 고르세요.");
  if (!burn.supported()) return showError("이 브라우저는 영상 만들기를 지원하지 않습니다. PC의 크롬이나 엣지를 써 주세요.");
  const status = (t) => { $("burn-status").textContent = t; };
  // Chrome/Edge: choose the file first, and the video is written there while it is
  // made, so even a whole film never has to fit in memory.
  const format = burn.pickFormat();
  const name = `${f.name.replace(/\.[^.]+$/, "")}.${state.result?.target_lang || "sub"}.자막.${format?.[1] || "mp4"}`;
  let sink = null;
  $("burn").disabled = true; // no second start while the save dialog is open
  if (format && window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: "영상", accept: { [format[0].split(";")[0]]: [`.${format[1]}`] } }] });
      sink = await handle.createWritable();
    } catch (e) {
      if (e.name === "AbortError") { $("burn").disabled = false; return status("저장할 곳을 고르지 않아 취소했습니다."); }
      sink = null; // can't write to disk here: keep it in memory (shorter videos only)
    }
  }
  askNotify();
  $("burn-link").hidden = true;
  $("burn").disabled = true;
  $("burn-cancel").hidden = false;
  const started = performance.now();
  burning = burn.burnSubtitles(f, {
    segments: state.segments, mode: $("mode").value, size: +$("size").value, offset: state.offset, sink, oneLine: oneLine(),
    capPos: readCapPos() == null ? null : readCapPos() / 100,
    cover: (({ style, pos, height }) => (style === "off" ? null : { style, bottom: pos / 100, height: height / 100 }))(readCover()),
    onProgress: (p) => {
      const el = (performance.now() - started) / 1000;
      const left = p > 0.02 ? el / p - el : null;
      status(`만드는 중… ${Math.round(p * 100)}%${left != null ? ` · 남은 시간 약 ${engine.formatDuration(left)}` : ""} · 이 탭을 띄워 둔 채 기다려 주세요.`);
    },
    onFixProgress: (p) => status(`녹화 끝. 넘기기가 되도록 파일을 정리하는 중… ${Math.round(p * 100)}%`),
    onHidden: (hidden) => {
      if (hidden) { document.title = "⏸ 영상 만들기 일시정지"; notify("자막 입힌 영상 만들기가 일시정지됐습니다", "이 탭이 화면에서 가려졌습니다. 탭을 다시 띄우면 이어서 만듭니다."); }
      else document.title = BASE_TITLE;
    },
  });
  try {
    const { blob, ext, saved, size, fixed, mime } = await burning.promise;
    const fixNote = (fixed === false && ext === "mp4" ? " (넘기기용 정리는 하지 못했습니다. 아래 '넘기기 되게 고치기'를 써 보세요.)" : "")
      + (burn.playsEverywhere(mime) === false ? ` ⚠️ 이 브라우저는 ${burn.codecName(mime) || "다른"} 형식으로만 만들 수 있어서, 윈도우 기본 재생기·휴대폰·TV에서는 안 열릴 수 있습니다. 크롬 창에 끌어다 놓거나 VLC·팟플레이어로 여세요.` : "");
    const kind = [ext.toUpperCase(), burn.codecName(mime)].filter(Boolean).join(" · ");
    if (saved) {
      status(`다 만들어서 고른 곳에 저장했습니다 (${(size / 1048576).toFixed(1)}MB, ${kind}).${fixNote}`);
      notify("자막 입힌 영상을 다 만들었습니다", `${name} · ${(size / 1048576).toFixed(1)}MB`);
    } else {
      const a = $("burn-link");
      if (a.href) URL.revokeObjectURL(a.href);
      a.href = URL.createObjectURL(blob);
      a.download = name.replace(/\.[^.]+$/, `.${ext}`);
      a.hidden = false;
      status(`다 만들었습니다 (${(blob.size / 1048576).toFixed(1)}MB, ${kind}). '영상 저장'을 누르세요.${fixNote}`);
      notify("자막 입힌 영상을 다 만들었습니다", "'영상 저장'을 누르세요.");
    }
  } catch (e) {
    sink?.abort().catch(() => {}); // don't leave a half-made file
    status(e.cancelled ? "취소했습니다." : `만들지 못했습니다: ${e.message}`);
    if (!e.cancelled) notify("자막 입힌 영상 만들기가 멈췄습니다", e.message);
  } finally {
    burning = null;
    $("burn").disabled = false;
    $("burn-cancel").hidden = true;
    if (document.hasFocus()) document.title = BASE_TITLE;
  }
}
$("burn-cancel").addEventListener("click", () => burning?.cancel());

// Older recordings (fragmented MP4) show no length and can't be skipped through
// in desktop players: rewrite one as a regular MP4, without recording it again.
async function startFix() {
  const f = $("fix-file").files[0];
  const status = (t) => { $("fix-status").textContent = t; };
  if (!f) return status("고칠 영상 파일을 고르세요.");
  if (!(await needsRemux(f))) return status("이 파일은 고칠 필요가 없거나, 고칠 수 있는 MP4가 아닙니다 (WebM은 아직 못 고칩니다).");
  const name = f.name.replace(/(\.[^.]+)?$/, ".넘기기.mp4");
  let sink = null;
  if (window.showSaveFilePicker) {
    try {
      sink = await (await window.showSaveFilePicker({ suggestedName: name, types: [{ description: "영상", accept: { "video/mp4": [".mp4"] } }] })).createWritable();
    } catch (e) { if (e.name === "AbortError") return status("저장할 곳을 고르지 않아 취소했습니다."); }
  } else if (f.size > MEMORY_FIX_LIMIT) {
    return status("이 브라우저에서는 큰 파일을 고칠 수 없습니다. PC의 크롬이나 엣지를 써 주세요.");
  }
  $("fix-go").disabled = true;
  try {
    const parts = [];
    const out = sink || { write: async (d) => parts.push(d) };
    const size = await remuxToSeekable(f, out, (p) => status(`고치는 중… ${Math.round(p * 100)}%`));
    if (sink) { await sink.close(); status(`다 고쳤습니다 (${(size / 1048576).toFixed(1)}MB). 이제 길이가 나오고 넘기기가 됩니다.`); }
    else {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob(parts, { type: "video/mp4" })); a.download = name; a.click();
      status("다 고쳤습니다. 내려받은 파일을 여세요.");
    }
    notify("영상을 다 고쳤습니다", name);
  } catch (e) {
    await sink?.abort().catch(() => {});
    status(`고치지 못했습니다: ${e.message}`);
  } finally {
    $("fix-go").disabled = false;
  }
}
const MEMORY_FIX_LIMIT = 700 * 1024 * 1024;
$("fix-go").addEventListener("click", startFix);

// Where the Cloudflare caption relay lives: the same site when it is served by the
// Worker (*.workers.dev), otherwise (GitHub Pages) the address in config.js.
function relayBase() {
  if (location.hostname.endsWith(".github.io")) return CFG.relayUrl ? CFG.relayUrl.replace(/\/?$/, "/") : "";
  return new URL("/", location.href).href;
}

function readCache(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } }
function writeCache(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { // storage full: drop older translations and try once more
    Object.keys(localStorage).filter((k) => k.startsWith("ytt:")).forEach((k) => localStorage.removeItem(k));
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* give up */ }
  }
}

function actionsUrl() {
  return CFG.repo ? `https://github.com/${CFG.repo}/actions/workflows/translate.yml` : "";
}

function koName(code) {
  try { return new Intl.DisplayNames(["ko"], { type: "language" }).of(code); } catch { return null; }
}

$("form").addEventListener("submit", (e) => { e.preventDefault(); start(); });
$("upload").addEventListener("click", () => start(true));
// 🔄 새로 번역: make what's on screen again from scratch, the same way it was made.
$("retranslate").addEventListener("click", () => {
  if (state.localFile) return startVideoFile({ fresh: true });                       // 🎞 video file
  const r = state.result;
  if (r?.from === "audio" && r.media_name && $("media").files[0]) return startMediaFile({ fresh: true }); // 파일로 번역 (sound)
  if (r?.from === "subfile" && $("file").files[0]) return start(true, true);          // subtitle file
  return start(false, true);                                                          // YouTube link
});
$("upload-media").addEventListener("click", startMediaFile);
$("burn").addEventListener("click", startBurn);
$("video-go").addEventListener("click", startVideoFile);
$("listen").addEventListener("click", () => (state.live ? state.live.stop() : startLive()));
$("mode").addEventListener("change", () => setMode($("mode").value));
$("fs-mode").addEventListener("change", () => setMode($("fs-mode").value));
$("size").addEventListener("input", () => setSize(+$("size").value));
$("fs-smaller").addEventListener("click", () => setSize(+$("size").value - 2));
$("fs-bigger").addEventListener("click", () => setSize(+$("size").value + 2));
$("offset").addEventListener("input", () => { state.offset = parseFloat($("offset").value) || 0; });
$("dl-srt").addEventListener("click", () => download("srt"));
$("dl-vtt").addEventListener("click", () => download("vtt"));
$("search").addEventListener("input", filterTranscript);

// ------------------------------------------------------------- translate flow
async function start(useFile = false, fresh = false) {
  hideError();
  const url = $("url").value.trim();
  if (!url) return showError("YouTube 링크를 입력하세요.");
  const target = $("target").value;
  localStorage.setItem("target", target);

  state.live?.stop();
  setBusy(true, useFile ? "자막 파일을 읽는 중…" : "번역 영상을 찾는 중…");
  const job = ++state.job; // a newer press cancels an older wait
  try {
    const result = await runBrowser(url, target, useFile, job, fresh);
    if (job !== state.job) return;
    showResult(result);
    history.replaceState(null, "", `?v=${result.video_id}&lang=${result.target_lang}`);
  } catch (err) {
    if (job !== state.job) return;
    if (err.soundFallback) {
      // The video's own file was picked under "파일로 번역": use its sound right away.
      if ($("media").files[0]) { setTimeout(startMediaFile, 0); return; }
      // Otherwise listen to the tab. Sharing the tab's sound needs a fresh click, so offer the button.
      showError(`YouTube에서 이 영상의 자막을 받아 오지 못했습니다 (${err.message}) 소리를 듣고 자막을 만들 수 있습니다. 아래 버튼을 누르고 '이 탭'과 '탭 오디오 공유'를 고르세요. 영상 파일이 있으면 '파일로 번역'에 골라 두고 다시 누르면 그 파일로 바로 만듭니다.`,
        null, null, { label: "🎧 소리 듣고 자막 만들기", onClick: () => { hideError(); startLive(); } });
      return;
    }
    showError(err.message || String(err), err.link, err.linkText);
  } finally {
    if (job === state.job) setBusy(false);
  }
}

async function runBrowser(url, target, useFile, job, fresh = false) {
  const videoId = engine.extractVideoId(url);
  if (!useFile) {
    // 1) AI translation saved in this browser, 2) natural AI translation (Claude) through
    // the Cloudflare Worker, and only if that isn't available: 3) machine translation
    // saved by the Actions queue, 4) live machine translation, 5) the Actions queue.
    const aiKey = `ytt:ai5:${videoId}.${target}`;
    if (fresh) { localStorage.removeItem(aiKey); localStorage.removeItem(listenKey(videoId, target)); }
    const cachedAI = readCache(aiKey);
    if (cachedAI) { loadVideo(videoId); return cachedAI; }
    const cachedAudio = readCache(listenKey(videoId, target));
    if (cachedAudio?.segments?.length) { loadVideo(videoId); return cachedAudio; }
    const relay = relayBase();
    let notice = "";
    if (relay) {
      loadVideo(videoId); // watch while translating
      try {
        const onEvent = (ev) => {
          if (job !== state.job) return;
          if (ev.type === "status") setBusy(true, ev.message);
          if (ev.type === "progress") setBusy(true, `AI가 영화 자막처럼 번역하는 중… (${ev.done}/${ev.total})`, 0.05 + 0.95 * ev.done / ev.total);
        };
        let result;
        try {
          result = await engine.translateWithAI(relay, videoId, target, onEvent, { fresh });
        } catch (e) {
          // YouTube turned the server away this time. It lets some requests through:
          // try just the captions a few times (the server keeps them once it has
          // them), then translate again.
          if (e.code !== "captions") throw e;
          const getCaptions = engine.relayCaptions(relay);
          let got = false;
          for (let i = 0; i < 4 && !got && job === state.job; i++) {
            setBusy(true, `YouTube가 자막 요청을 막아서 다시 시도하는 중… (${i + 1}/4)`);
            await new Promise((ok) => setTimeout(ok, 2000 + i * 3000));
            got = await getCaptions(videoId).then(() => true, () => false);
          }
          if (!got) throw e;
          result = await engine.translateWithAI(relay, videoId, target, onEvent, { fresh });
        }
        writeCache(aiKey, result);
        return result;
      } catch (e) {
        // No AI on this site (no key) or the Worker is down: quietly use machine translation.
        notice = e.relayDown || e.code === "no_key" ? "" : `AI 번역을 하지 못해 기계 번역으로 보여 드립니다: ${e.message}`;
        // A YouTube block or a video without captions won't change with another translator.
        // No captions to be had: make them from the sound instead.
        if (e.code === "captions") throw Object.assign(new Error(e.message), { soundFallback: true });
        if (e.relayDown) {
          const stored = await engine.loadStored(videoId, target);
          if (stored) return stored;
          return waitForTranslation(videoId, target, job);
        }
      }
      const stored = await engine.loadStored(videoId, target);
      if (stored) return { ...stored, notice };
      try {
        const result = await engine.translateVideoWith(engine.relayCaptions(relay), videoId, target, "auto",
          (m) => { if (job === state.job && !/^\s+번역 \d/.test(m)) setBusy(true, m.replace(/^자막 가져오는 중:.*/, "자막을 가져오는 중…")); },
          (d, t) => { if (job === state.job) setBusy(true, `Google로 번역 중… (${d}/${t})`, 0.1 + 0.9 * d / t); });
        return { ...result, notice };
      } catch (e) {
        if (!e.relayDown) {
          throw Object.assign(new Error(`${e.message} 자막 파일이 있으면 아래 '자막 파일 직접 업로드'를 쓰거나, 저장소 주인이 GitHub Actions의 'Translate video'로 번역할 수 있습니다.`),
            { link: actionsUrl(), linkText: " Actions에서 번역하기 →" });
        }
      }
    }
    const stored = await engine.loadStored(videoId, target);
    if (stored) { loadVideo(videoId); return stored; }
    return waitForTranslation(videoId, target, job);
  }

  loadVideo(videoId);
  const f = $("file").files[0];
  if (!f) throw new Error("자막 파일을 선택하세요.");
  const segments = engine.parseSubtitles(await f.text());
  setBusy(true, `Google로 ${segments.length}줄 번역 중…`, 0.1);
  const source = await engine.translateWithGoogle(segments, target, (d, t) => setBusy(true, `번역 중… (${d}/${t})`, 0.1 + 0.9 * d / t));
  return { video_id: videoId, source_lang: source, target_lang: target, engine: "google", segments, from: "subfile" };
}

function showResult(result) {
  state.result = result;
  state.segments = timeForDisplay(result, leadSeconds());
  state.current = -1;
  renderTranscript();
  const names = { claude: "AI (Claude, 자연스러운 번역)", youtube: "YouTube 자동번역", google: "Google 번역", none: "번역 안 함 (같은 언어)" };
  const lang = (c) => (c ? `${koName(c) || c}` : "?");
  $("meta").textContent = `${result.from === "audio" ? "소리 인식 · " : ""}원문 언어: ${lang(result.source_lang)} (${result.source_choice && result.source_choice !== "auto" ? "직접 고름" : "자동 인식"}) → ${lang(result.target_lang)} · 번역: ${names[result.engine] || result.engine} · 자막 ${state.segments.length}줄${result.notice ? ` · ⚠ ${result.notice}` : ""}`;
}

// ------------------------------------------------------------- player
function loadVideo(videoId) {
  $("main").hidden = false;
  useYouTube();
  state.videoId = videoId;
  if (state.yt && state.ytReady) { state.yt.loadVideoById(videoId); return; }
  if (window.YT && window.YT.Player) { createPlayer(); return; }
  window.onYouTubeIframeAPIReady = createPlayer;
  if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    document.head.appendChild(s);
  }
}

function createPlayer() {
  if (state.yt) return;
  state.yt = new YT.Player("player", {
    videoId: state.videoId,
    // fs: 0 hides YouTube's own fullscreen button, whose fullscreen would hide our subtitles.
    playerVars: { rel: 0, playsinline: 1, cc_load_policy: 0, iv_load_policy: 3, fs: 0 },
    events: { onReady: () => { state.ytReady = true; if (!state.localFile) state.ready = true; } },
  });
  if (!state.localFile) state.player = state.yt;
}

// Back from a local file to the YouTube player.
function useYouTube() {
  if (!state.localFile) return;
  const v = $("local-video");
  v.pause();
  URL.revokeObjectURL(v.src);
  v.removeAttribute("src");
  v.hidden = true;
  $("stage").classList.remove("local");
  $("listen").hidden = false;
  state.localFile = null;
  $("burn-status").textContent = "이 영상의 원본 파일(mp4 등)을 고르면, 지금 보이는 자막(표시 방식·글자 크기·싱크 그대로)을 입힌 영상을 만들어 저장합니다. 파일은 서버로 보내지 않습니다.";
  state.player = state.yt;
  state.ready = state.ytReady;
}

// Plays a video file the user picked in place of YouTube, through an object
// with the few YouTube player methods the rest of the page uses.
function loadLocalVideo(file) {
  $("main").hidden = false;
  state.yt?.pauseVideo?.();
  const v = $("local-video");
  if (v.src) URL.revokeObjectURL(v.src);
  v.src = URL.createObjectURL(file);
  v.hidden = false;
  $("stage").classList.add("local");
  $("listen").hidden = true; // the whole file is recognized up front
  state.localFile = file;
  state.videoId = null;
  $("burn-status").textContent = `지금 재생 중인 파일(${file.name})에 자막을 입힙니다. 다른 파일을 고를 필요 없이 '자막 입혀서 만들기'를 누르세요.`;
  state.ready = true;
  state.player = {
    getCurrentTime: () => v.currentTime,
    getPlayerState: () => (v.paused || v.ended ? 2 : 1),
    seekTo: (t) => { v.currentTime = t; },
    playVideo: () => v.play().catch(() => {}),
    pauseVideo: () => v.pause(),
    loadVideoById: () => {},
  };
}

const fileKey = (f, target) => `ytt:file2:${f.name}:${f.size}:${f.lastModified}.${target}`;
const fileBase = (f) => f.name.replace(/\.[^.]+$/, "");

async function startVideoFile(opts) {
  const fresh = opts?.fresh === true;
  hideError();
  const f = $("video-file").files[0];
  if (!f) return showError("자막을 만들 영상 파일을 고르세요.");
  const relay = relayBase();
  if (!relay) return showError("음성 인식 서버(Cloudflare) 주소가 설정되어 있지 않습니다.");
  state.live?.stop();
  const job = ++state.job;
  const target = $("target").value;
  localStorage.setItem("target", target);
  loadLocalVideo(f);
  history.replaceState(null, "", location.pathname);
  const key = fileKey(f, target);
  if (fresh) localStorage.removeItem(key);
  const saved = fresh ? null : readCache(key);
  // Made before with the same spoken-language choice: finished → show it; stopped
  // halfway (server error, daily limit) → go on from there. Otherwise start over.
  const cached = sameSource(saved) ? saved : null;
  if (cached?.segments?.length && cached.complete !== false) { showResult(cached); return; }
  if (cached?.segments?.length) showResult(cached);
  askNotify();
  setBusy(true, cached ? "멈췄던 곳부터 이어서 합니다…" : "파일의 소리를 읽는 중…");
  const save = (r) => { r.file_name = f.name; writeCache(key, r); if (job === state.job) showResult(r); };
  try {
    const result = await transcribeUntilDone(relay, f, { v: "", target, source: sourceChoice(), resume: cached }, job, save, "소리를 알아듣고 번역하는 중…");
    if (result.notice && job === state.job) showError(result.notice);
    if (result.complete) notify("자막을 다 만들었습니다", `${f.name} · 자막 ${result.segments.length}줄`);
    else notify("자막 만들기가 일부 구간에서 멈췄습니다", result.notice || f.name);
  } catch (e) {
    if (e.cancelled) return;
    const msg = `${e.message || e}${e.partial?.segments?.length ? " 지금까지 된 자막은 저장했습니다. 같은 파일로 다시 누르면 이어서 합니다." : ""}`;
    if (job === state.job) { showError(msg); notify("자막 만들기가 멈췄습니다", `${f.name} · ${msg}`); }
  } finally {
    if (job === state.job) setBusy(false);
  }
}

function tick() {
  if (state.player && state.ready && state.segments.length) {
    const t = state.player.getCurrentTime() - state.offset;
    const idx = findSegment(t);
    if (idx !== state.current) setCurrent(idx);
    // Live listening runs a few seconds behind the video: until a line for the
    // current moment exists, keep showing the line heard last.
    if (idx === -1 && state.live && state.liveLast && performance.now() - state.liveLast.at < 7000) {
      $("cap-tr").textContent = shownText(state.liveLast.seg.translation, oneLine());
      $("cap-orig").textContent = shownText(state.liveLast.seg.text, oneLine());
    }
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

function findSegment(t) {
  const segs = state.segments;
  let lo = 0, hi = segs.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid].start <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans >= 0 && t < segs[ans].end ? ans : -1;
}

function setCurrent(idx) {
  const list = $("transcript");
  if (state.current >= 0) list.children[state.current]?.classList.remove("active");
  state.current = idx;
  const seg = state.segments[idx];
  $("cap-tr").textContent = seg ? shownText(seg.translation, oneLine()) : "";
  $("cap-orig").textContent = seg ? shownText(seg.text, oneLine()) : "";
  if (idx >= 0) {
    const li = list.children[idx];
    li.classList.add("active");
    const box = list.getBoundingClientRect(), r = li.getBoundingClientRect();
    if (r.top < box.top || r.bottom > box.bottom) list.scrollTop += r.top - box.top - box.height / 3;
  }
}

// ------------------------------------------------------------- transcript
function renderTranscript() {
  const list = $("transcript");
  list.innerHTML = "";
  const frag = document.createDocumentFragment();
  state.segments.forEach((s, i) => {
    const li = document.createElement("li");
    li.dataset.i = i;
    const t = document.createElement("span"); t.className = "t"; t.textContent = fmtClock(s.start);
    const body = document.createElement("div");
    const tr = document.createElement("div"); tr.className = "tr-line"; tr.textContent = s.translation || s.text;
    const or = document.createElement("div"); or.className = "orig-line"; or.textContent = s.translation ? s.text : "";
    body.append(tr, or); li.append(t, body); frag.append(li);
  });
  list.append(frag);
  list.onclick = (e) => {
    const li = e.target.closest("li");
    if (li && state.player && state.ready) {
      state.player.seekTo(state.segments[li.dataset.i].start + state.offset, true);
      state.player.playVideo();
    }
  };
  filterTranscript();
}

function filterTranscript() {
  const q = $("search").value.trim().toLowerCase();
  for (const li of $("transcript").children) li.classList.toggle("hidden", !!q && !li.textContent.toLowerCase().includes(q));
}

const sourceChoice = () => $("source").value || "";
// A saved result counts only if it was made with the same spoken-language choice
// (results from before this choice existed are made again).
const sameSource = (r) => !!r && (r.source_choice || "") === (sourceChoice() || "auto") && r.made === listen.AUDIO_RESULT_VERSION;

// ------------------------------------------------------------- notifications
// Long jobs (a film's subtitles, burning them in) run while the user is elsewhere:
// when one stops or finishes, show a desktop notification and mark the tab title.
function askNotify() {
  try { if ("Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {}); } catch { /* not supported */ }
}
const BASE_TITLE = "YouTube 번역 자막";
function notify(title, body = "") {
  if (!document.hasFocus()) {
    document.title = `🔔 ${title}`;
    window.addEventListener("focus", () => { if (document.title === `🔔 ${title}`) document.title = BASE_TITLE; }, { once: true });
  }
  try {
    if ("Notification" in window && Notification.permission === "granted") {
      const n = new Notification(title, { body, tag: "ytt-job", renotify: true });
      n.onclick = () => { window.focus(); n.close(); };
    }
  } catch { /* phones need a service worker for notifications: the title mark is enough there */ }
}

// ------------------------------------------------------------- keep going until done
// A film's subtitles are made piece by piece. Pieces the server failed on are tried
// again after a pause, and when today's allowance runs out the work waits for the
// daily reset (09:00 in Korea, 00:00 UTC). It goes on as long as this tab stays open.
const RETRY_WAIT_MIN = window.__yttTest?.retryWaitMin || [1, 2, 5, 10, 10, 15, 15, 30, 30, 30, 60, 60];
function msUntilDailyReset() {
  if (window.__yttTest?.dailyWaitMs != null) return window.__yttTest.dailyWaitMs; // tests only
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 2) - now.getTime(); // 2 minutes after
}
function clockIn(ms) {
  return new Date(Date.now() + ms).toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit" });
}
async function transcribeUntilDone(relay, f, opts, job, save, label) {
  let resume = opts.resume || null, round = 0;
  const progress = (d, t) => { if (job === state.job) setBusy(true, `${label} (${d}/${t}) · 나온 자막부터 바로 볼 수 있습니다`, d / t); };
  for (;;) {
    let wait, why;
    try {
      const result = await listen.transcribeFile(relay, f, { ...opts, resume }, progress, save);
      save(result);
      if (result.complete || round >= RETRY_WAIT_MIN.length) return result;
      resume = result;
      wait = RETRY_WAIT_MIN[round++] * 60000;
      why = result.notice || "일부 구간을 인식하지 못했습니다.";
    } catch (e) {
      if (e.partial) { save(e.partial); resume = e.partial; }
      const retryable = e.code === "daily" || (e.partial && !e.partial.complete && e.code !== "no_ai");
      if (!retryable || round >= RETRY_WAIT_MIN.length) throw e;
      if (e.code === "daily") wait = msUntilDailyReset();
      else wait = RETRY_WAIT_MIN[round++] * 60000;
      why = e.message || String(e);
    }
    if (job !== state.job) throw Object.assign(new Error("다른 작업을 시작해서 멈췄습니다."), { cancelled: true });
    const when = clockIn(wait);
    notify("자막 만들기가 멈췄습니다", `${f.name} · ${why} ${when}에 자동으로 이어서 합니다.`);
    setBusy(true, `멈췄습니다: ${why} ${when}에 자동으로 이어서 합니다. 이 탭을 열어 두세요.`);
    // Wait, but give up as soon as another job starts on this page.
    const until = Date.now() + wait;
    while (Date.now() < until) {
      if (job !== state.job) throw Object.assign(new Error("다른 작업을 시작해서 멈췄습니다."), { cancelled: true });
      await new Promise((ok) => setTimeout(ok, Math.min(30000, until - Date.now())));
    }
    if (job === state.job) setBusy(true, `${label} 다시 시작합니다…`);
  }
}

// ------------------------------------------------------------- display timing
// Each subtitle comes up `lead` seconds before its words are said, so it can be
// read in time, but never while the one before is still being said: then it comes
// up right after. The one before goes away when the next comes up (no stacking).
// Sound-made subtitles end 0.3 s after the voice (set in listen.js), so the voice
// itself ends 0.3 s before their end.
function leadSeconds() {
  const v = parseFloat($("lead").value);
  return Number.isFinite(v) ? Math.min(2, Math.max(0, v)) : 0.6;
}
// Line layout: side by side (default) or split in two as the translation came.
const oneLine = () => $("layout").value !== "split";
$("layout").value = localStorage.getItem("layout") || "one";
$("layout").addEventListener("change", () => { localStorage.setItem("layout", $("layout").value); state.current = -1; });
$("lead").value = localStorage.getItem("lead") ?? "0.6";
$("lead").addEventListener("change", () => { localStorage.setItem("lead", String(leadSeconds())); if (state.result) showResult(state.result); });

// ------------------------------------------------------------- subtitle height
// Up and down only: the subtitle's bottom edge, in % of the picture's height from
// the bottom. null = the usual place (or the middle of the cover band).
function readCapPos() {
  const v = parseFloat(localStorage.getItem("capPos"));
  return Number.isFinite(v) ? Math.min(85, Math.max(0, v)) : null;
}
function setCapPos(v) {
  const st = $("stage");
  if (v == null) {
    localStorage.removeItem("capPos");
    st.classList.remove("custom-pos");
    st.style.removeProperty("--cap-pos");
    $("cap-pos").value = 9;
    return;
  }
  v = Math.round(Math.min(85, Math.max(0, v)) * 10) / 10;
  localStorage.setItem("capPos", String(v));
  st.classList.add("custom-pos");
  st.style.setProperty("--cap-pos", `${v}%`);
  $("cap-pos").value = v;
}
$("cap-pos").addEventListener("input", () => setCapPos(+$("cap-pos").value));
$("cap-pos-reset").addEventListener("click", () => setCapPos(null));
// Drag the subtitle itself up or down on the video (also in fullscreen).
$("overlay").addEventListener("pointerdown", (e) => {
  if (!e.target.classList.contains("cap")) return;
  e.preventDefault();
  const st = $("stage"), cap = $("overlay");
  const rect = st.getBoundingClientRect();
  // Keep the point grabbed at the same place within the subtitle.
  const grab = cap.getBoundingClientRect().bottom - e.clientY;
  st.classList.add("dragging-cap");
  const move = (ev) => setCapPos(((rect.bottom - (ev.clientY + grab)) / rect.height) * 100);
  const up = () => { st.classList.remove("dragging-cap"); window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
});

// ------------------------------------------------------------- display options
// Subtitles that are part of the video picture can't be erased, but they can be
// hidden under a blurred or black band, with the translation shown on top.
const COVER_STYLES = ["off", "blur", "black"];
function readCover() {
  const c = readCache("cover") || {};
  return { style: COVER_STYLES.includes(c.style) ? c.style : "off", pos: Number.isFinite(c.pos) ? c.pos : 4, height: Number.isFinite(c.height) ? c.height : 16 };
}
let coverAdjustTimer = 0;
function setCover(change = {}, adjusting = false) {
  const c = { ...readCover(), ...change };
  c.pos = Math.min(60, Math.max(0, c.pos)); c.height = Math.min(40, Math.max(4, c.height));
  localStorage.setItem("cover", JSON.stringify(c));
  $("cover-style").value = c.style; $("fs-cover").value = c.style;
  $("cover-pos").value = c.pos; $("cover-h").value = c.height;
  const st = $("stage");
  st.style.setProperty("--cover-bottom", `${c.pos}%`);
  st.style.setProperty("--cover-h", `${c.height}%`);
  st.classList.remove("cover-blur", "cover-black");
  if (c.style !== "off") st.classList.add(`cover-${c.style}`);
  st.classList.toggle("covered", c.style !== "off");
  // While the band is moved, outline it so it can be lined up with the old subtitles.
  if (adjusting) {
    st.classList.add("cover-adjust");
    clearTimeout(coverAdjustTimer);
    coverAdjustTimer = setTimeout(() => st.classList.remove("cover-adjust"), 1500);
  }
}
$("cover-style").addEventListener("change", () => setCover({ style: $("cover-style").value }, true));
$("fs-cover").addEventListener("change", () => setCover({ style: $("fs-cover").value }));
$("cover-pos").addEventListener("input", () => setCover({ pos: +$("cover-pos").value }, true));
$("cover-h").addEventListener("input", () => setCover({ height: +$("cover-h").value }, true));

function setMode(m) {
  $("mode").value = m; $("fs-mode").value = m;
  $("overlay").classList.remove("mode-tr", "mode-both", "mode-orig", "mode-off");
  $("overlay").classList.add(`mode-${m}`);
  localStorage.setItem("mode", m);
}

function setSize(px) {
  px = Math.min(60, Math.max(12, px));
  $("size").value = px;
  localStorage.setItem("size", String(px));
  applySize();
}

function applySize() {
  // Bigger in fullscreen, scaled by screen width so phones don't get oversized text.
  const scale = isFullscreen() ? Math.min(1.6, Math.max(1, innerWidth / 800)) : 1;
  const px = +$("size").value * scale;
  $("overlay").style.setProperty("--cap-size", `${px}px`);
}

// ------------------------------------------------------------- fullscreen
// We fullscreen our own wrapper (not YouTube's iframe) so the subtitle overlay stays on top.
// Browsers without element fullscreen (iPhone Safari) get a "fill the window" fallback.
const stage = $("stage");
const nativeFsSupported = !!(stage.requestFullscreen || stage.webkitRequestFullscreen);
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement;
const isFullscreen = () => stage.classList.contains("is-fs");

async function enterFullscreen() {
  if (nativeFsSupported) {
    try {
      await (stage.requestFullscreen ? stage.requestFullscreen({ navigationUI: "hide" }) : stage.webkitRequestFullscreen());
      try { await screen.orientation?.lock?.("landscape"); } catch { /* not allowed on this device */ }
      return;
    } catch { /* fall through to pseudo fullscreen */ }
  }
  stage.classList.add("pseudo-fs");
  document.body.classList.add("no-scroll");
  onFullscreenChange(true);
}

async function exitFullscreen() {
  if (fsElement()) {
    await (document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen());
  } else {
    stage.classList.remove("pseudo-fs");
    document.body.classList.remove("no-scroll");
    onFullscreenChange(false);
  }
}

function toggleFullscreen() { return isFullscreen() ? exitFullscreen() : enterFullscreen(); }

let hideTimer;
function flashBar() {
  stage.classList.add("show-bar");
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => stage.classList.remove("show-bar"), 2500);
}

function onFullscreenChange(on) {
  stage.classList.toggle("is-fs", on);
  if (on) flashBar(); else stage.classList.remove("show-bar");
  applySize();
}

addEventListener("resize", applySize);
document.addEventListener("fullscreenchange", () => onFullscreenChange(fsElement() === stage));
document.addEventListener("webkitfullscreenchange", () => onFullscreenChange(fsElement() === stage));
$("fs").addEventListener("click", toggleFullscreen);
$("fs-corner").addEventListener("click", enterFullscreen);
$("fs-exit").addEventListener("click", exitFullscreen);
stage.addEventListener("mousemove", () => isFullscreen() && flashBar());
stage.addEventListener("touchstart", () => isFullscreen() && flashBar(), { passive: true });

document.addEventListener("keydown", (e) => {
  if (e.target.closest("input, select, textarea") || e.ctrlKey || e.metaKey || e.altKey) return;
  if (!state.videoId) return;
  if (e.key === "f" || e.key === "F") { e.preventDefault(); toggleFullscreen(); }
  else if (e.key === "Escape" && stage.classList.contains("pseudo-fs")) exitFullscreen();
  else if (e.key === "c" || e.key === "C") {
    const order = ["both", "tr", "orig", "off"];
    setMode(order[(order.indexOf($("mode").value) + 1) % order.length]);
    if (isFullscreen()) flashBar();
  }
});

// ------------------------------------------------------------- export
function download(fmt) {
  if (!state.segments.length) return;
  const mode = $("mode").value;
  const one = oneLine();
  const lineFor = (s) => {
    const tr = shownText(s.translation, one), or = shownText(s.text, one);
    if (mode === "orig") return or;
    if (mode === "both" && tr) return `${tr}\n${or}`;
    return tr || or;
  };
  let out = fmt === "vtt" ? "WEBVTT\n\n" : "";
  state.segments.forEach((s, i) => {
    const a = fmtStamp(s.start, fmt), b = fmtStamp(s.end, fmt);
    out += fmt === "srt" ? `${i + 1}\n${a} --> ${b}\n${lineFor(s)}\n\n` : `${a} --> ${b}\n${lineFor(s)}\n\n`;
  });
  const blob = new Blob([out], { type: "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${state.videoId || (state.localFile ? fileBase(state.localFile) : "subtitles")}.${state.result?.target_lang || "sub"}.${fmt}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------- helpers
function fmtClock(sec) {
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const mm = String(m).padStart(h ? 2 : 1, "0"), ss = String(s).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function fmtStamp(sec, fmt) {
  const ms = Math.round(sec * 1000);
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000), r = ms % 1000;
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(h)}:${p(m)}:${p(s)}${fmt === "srt" ? "," : "."}${p(r, 3)}`;
}

// progress: 0..1 for a known amount, or null for a moving "working" animation.
function setBusy(busy, msg = "", progress = null) {
  $("upload").disabled = busy;
  $("status").hidden = !busy;
  $("status-text").textContent = msg;
  $("status").classList.toggle("indeterminate", busy && progress == null);
  $("bar-fill").style.width = progress == null ? "" : `${Math.round(progress * 100)}%`;
}
function showError(msg, link, linkText = " 번역 실행하러 가기 →", action = null) {
  $("error").textContent = msg;
  if (link) {
    const a = document.createElement("a");
    a.href = link; a.target = "_blank"; a.rel = "noopener"; a.textContent = linkText;
    $("error").append(a);
  }
  if (action) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "error-action"; b.textContent = action.label;
    b.addEventListener("click", action.onClick);
    $("error").append(document.createElement("br"), b);
  }
  $("error").hidden = false;
}
function hideError() { $("error").hidden = true; }

setMode(localStorage.getItem("mode") || "both");
setCover();
setCapPos(readCapPos());
setSize(+(localStorage.getItem("size") || 24));

// For debugging in the console / tests.
window.__ytt = { state, showResult, setCurrent, enterFullscreen, exitFullscreen };
