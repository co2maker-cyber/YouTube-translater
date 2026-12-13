import * as engine from "./engine.js";

const $ = (id) => document.getElementById(id);
const CFG = window.APP_CONFIG || {};
const state = {
  player: null, ready: false, segments: [], current: -1, offset: 0, videoId: null, result: null,
};
const settings = {
  get apiKey() { return localStorage.getItem("apiKey") || ""; },
  get model() { return localStorage.getItem("model") || CFG.claudeModel || "claude-opus-5-5"; },
};

init();

// ------------------------------------------------------------- setup
async function init() {
  for (const [code, name] of Object.entries(engine.LANGUAGES)) $("target").add(new Option(`${koName(code) || name} (${code})`, code));
  $("target").value = localStorage.getItem("target") || "ko";

  $("api-key").value = settings.apiKey;
  $("model").value = localStorage.getItem("model") || "";
  fillEngines();
  renderLibrary();

  const params = new URLSearchParams(location.search);
  if (params.get("v")) {
    $("url").value = `https://www.youtube.com/watch?v=${params.get("v")}`;
    if (params.get("lang")) $("target").value = params.get("lang");
    start();
  }
}

function fillEngines() {
  const sel = $("engine");
  const prev = localStorage.getItem("engine") || sel.value || "auto";
  sel.innerHTML = "";
  // Only for uploaded subtitle files; linked videos come pre-translated from data/.
  const claude = !!settings.apiKey;
  const opts = [["google", "Google 번역 (무료)"], ["claude", claude ? "Claude (내 키)" : "Claude (설정에 API 키 필요)", !claude]];
  for (const [v, label, disabled] of opts) {
    const o = new Option(label, v); o.disabled = !!disabled; sel.add(o);
  }
  sel.value = [...sel.options].some((o) => o.value === prev && !o.disabled) ? prev : "google";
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

function actionsUrl() {
  return CFG.repo ? `https://github.com/${CFG.repo}/actions/workflows/translate.yml` : "";
}

function koName(code) {
  try { return new Intl.DisplayNames(["ko"], { type: "language" }).of(code); } catch { return null; }
}

$("form").addEventListener("submit", (e) => { e.preventDefault(); start(); });
$("upload").addEventListener("click", () => start(true));
$("save-settings").addEventListener("click", async () => {
  const set = (k, v) => (v ? localStorage.setItem(k, v) : localStorage.removeItem(k));
  set("apiKey", $("api-key").value.trim());
  set("model", $("model").value.trim());
  fillEngines();
  $("saved").textContent = "저장했습니다.";
  setTimeout(() => ($("saved").textContent = ""), 2000);
});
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
async function start(useFile = false) {
  hideError();
  const url = $("url").value.trim();
  if (!url) return showError("YouTube 링크를 입력하세요.");
  const target = $("target").value;
  localStorage.setItem("target", target);
  localStorage.setItem("engine", $("engine").value);

  setBusy(true, "요청 중…", 0.02);
  try {
    const result = await runBrowser(url, target, useFile);
    showResult(result);
    history.replaceState(null, "", `?v=${result.video_id}&lang=${result.target_lang}`);
  } catch (err) {
    showError(err.message || String(err), err.link);
  } finally {
    setBusy(false);
  }
}

async function runBrowser(url, target, useFile) {
  const videoId = engine.extractVideoId(url);
  if (!useFile) {
    setBusy(true, "번역을 불러오는 중…", 0.3);
    const stored = await engine.loadStored(videoId, target);
    if (stored) { loadVideo(videoId); return stored; }
    const others = (await engine.loadLibrary()).filter((e) => e.video_id === videoId).map((e) => koName(e.target_lang) || e.target_lang);
    let msg = "이 영상은 아직 이 언어로 번역되지 않았습니다.";
    if (others.length) msg += ` 번역된 언어: ${others.join(", ")}.`;
    msg += " 저장소 주인은 GitHub Actions의 'Translate video'에 링크를 넣어 실행하면 1~2분 뒤 볼 수 있습니다. 자막 파일이 있으면 아래 '자막 파일 직접 업로드'를 쓰세요.";
    throw Object.assign(new Error(msg), { link: actionsUrl() });
  }

  loadVideo(videoId);
  const eng = $("engine").value;
  if (eng === "claude" && !settings.apiKey) throw new Error("Claude 번역을 쓰려면 '설정'에서 API 키를 입력하세요.");
  const f = $("file").files[0];
  if (!f) throw new Error("자막 파일을 선택하세요.");
  const segments = engine.parseSubtitles(await f.text());

  const progress = (d, t) => setBusy(true, `번역 중… (${d}/${t})`, 0.1 + 0.9 * d / t);
  if (eng === "claude") {
    setBusy(true, `Claude로 ${segments.length}줄 번역 중…`, 0.1);
    await engine.translateWithClaude(segments, target, null, { apiKey: settings.apiKey, model: settings.model }, progress);
  } else {
    setBusy(true, `Google로 ${segments.length}줄 번역 중…`, 0.1);
    await engine.translateWithGoogle(segments, target, progress);
  }
  return { video_id: videoId, source_lang: null, target_lang: target, engine: eng, segments };
}

function showResult(result) {
  state.result = result;
  state.segments = result.segments.map((s) => ({ ...s, end: s.start + Math.max(s.duration, 0.3) }));
  // Clip each cue at the next one's start so overlapping auto-captions don't stack.
  for (let i = 0; i < state.segments.length - 1; i++) {
    const next = state.segments[i + 1].start;
    if (state.segments[i].end > next) state.segments[i].end = next;
  }
  state.current = -1;
  renderTranscript();
  const names = { claude: "Claude", youtube: "YouTube 자동번역", google: "Google 번역" };
  $("meta").textContent = `원문 언어: ${result.source_lang || "?"} → ${result.target_lang} · 번역: ${names[result.engine] || result.engine} · 자막 ${state.segments.length}줄`;
}

// ------------------------------------------------------------- player
function loadVideo(videoId) {
  $("main").hidden = false;
  state.videoId = videoId;
  if (state.player && state.ready) { state.player.loadVideoById(videoId); return; }
  if (window.YT && window.YT.Player) { createPlayer(); return; }
  window.onYouTubeIframeAPIReady = createPlayer;
  if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    document.head.appendChild(s);
  }
}

function createPlayer() {
  if (state.player) return;
  state.player = new YT.Player("player", {
    videoId: state.videoId,
    // fs: 0 hides YouTube's own fullscreen button, whose fullscreen would hide our subtitles.
    playerVars: { rel: 0, playsinline: 1, cc_load_policy: 0, iv_load_policy: 3, fs: 0 },
    events: { onReady: () => { state.ready = true; } },
  });
}

function tick() {
  if (state.player && state.ready && state.segments.length) {
    const t = state.player.getCurrentTime() - state.offset;
    const idx = findSegment(t);
    if (idx !== state.current) setCurrent(idx);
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
  $("cap-tr").textContent = seg ? seg.translation || "" : "";
  $("cap-orig").textContent = seg ? seg.text : "";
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

// ------------------------------------------------------------- display options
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
  const lineFor = (s) => {
    if (mode === "orig") return s.text;
    if (mode === "both" && s.translation) return `${s.translation}\n${s.text}`;
    return s.translation || s.text;
  };
  let out = fmt === "vtt" ? "WEBVTT\n\n" : "";
  state.segments.forEach((s, i) => {
    const a = fmtStamp(s.start, fmt), b = fmtStamp(s.end, fmt);
    out += fmt === "srt" ? `${i + 1}\n${a} --> ${b}\n${lineFor(s)}\n\n` : `${a} --> ${b}\n${lineFor(s)}\n\n`;
  });
  const blob = new Blob([out], { type: "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${state.videoId}.${state.result?.target_lang || "sub"}.${fmt}`;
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

function setBusy(busy, msg = "", progress = 0) {
  $("go").disabled = busy;
  $("upload").disabled = busy;
  $("status").hidden = !busy;
  $("status-text").textContent = msg;
  $("bar-fill").style.width = `${Math.round(progress * 100)}%`;
}
function showError(msg, link) {
  $("error").textContent = msg;
  if (link) {
    const a = document.createElement("a");
    a.href = link; a.target = "_blank"; a.rel = "noopener"; a.textContent = " 번역 실행하러 가기 →";
    $("error").append(a);
  }
  $("error").hidden = false;
}
function hideError() { $("error").hidden = true; }

setMode(localStorage.getItem("mode") || "both");
setSize(+(localStorage.getItem("size") || 24));

// For debugging in the console / tests.
window.__ytt = { state, showResult, setCurrent, enterFullscreen, exitFullscreen };
