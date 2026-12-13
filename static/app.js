"use strict";

const $ = (id) => document.getElementById(id);
const state = { player: null, ready: false, segments: [], current: -1, offset: 0, videoId: null, result: null };

// ------------------------------------------------------------- setup
init();

async function init() {
  try {
    const cfg = await (await fetch("/api/config")).json();
    const sel = $("target");
    for (const [code, name] of Object.entries(cfg.languages)) {
      sel.add(new Option(`${koName(code) || name} (${code})`, code));
    }
    sel.value = localStorage.getItem("target") || "ko";
    $("engine").value = localStorage.getItem("engine") || "auto";
    if (!cfg.claude_available) {
      $("engine").querySelector('option[value="claude"]').disabled = true;
      $("engine").querySelector('option[value="auto"]').textContent = "자동 (YouTube)";
      $("upload").disabled = true;
    } else {
      $("engine").querySelector('option[value="auto"]').textContent = "자동 (Claude)";
    }
  } catch { /* server not reachable: errors will show on submit */ }

  const params = new URLSearchParams(location.search);
  if (params.get("v")) {
    $("url").value = `https://www.youtube.com/watch?v=${params.get("v")}`;
    if (params.get("lang")) $("target").value = params.get("lang");
    start();
  }
}

function koName(code) {
  try { return new Intl.DisplayNames(["ko"], { type: "language" }).of(code); } catch { return null; }
}

$("form").addEventListener("submit", (e) => { e.preventDefault(); start(); });
$("upload").addEventListener("click", () => start(true));
$("mode").addEventListener("change", applyMode);
$("size").addEventListener("input", applySize);
$("offset").addEventListener("input", () => { state.offset = parseFloat($("offset").value) || 0; });
$("fs").addEventListener("click", toggleFullscreen);
$("dl-srt").addEventListener("click", () => download("srt"));
$("dl-vtt").addEventListener("click", () => download("vtt"));
$("search").addEventListener("input", filterTranscript);
$("mode").value = localStorage.getItem("mode") || "both";
$("size").value = localStorage.getItem("size") || "24";
applyMode(); applySize();

// ------------------------------------------------------------- translate flow
async function start(useFile = false) {
  hideError();
  const url = $("url").value.trim();
  if (!url) return showError("YouTube 링크를 입력하세요.");
  const target = $("target").value;
  const engine = $("engine").value;
  localStorage.setItem("target", target);
  localStorage.setItem("engine", engine);

  let res;
  setBusy(true, "요청 중…", 0.02);
  try {
    if (useFile) {
      const f = $("file").files[0];
      if (!f) throw new Error("자막 파일을 선택하세요.");
      const fd = new FormData();
      fd.append("url", url); fd.append("target_lang", target); fd.append("file", f);
      res = await api("/api/translate-file", { method: "POST", body: fd });
    } else {
      res = await api("/api/translate", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, target_lang: target, engine }),
      });
    }
    // Start the video right away so the user can watch while translation runs.
    loadVideo(res.video_id);
    const result = await poll(res.job_id);
    showResult(result);
    history.replaceState(null, "", `?v=${result.video_id}&lang=${result.target_lang}`);
  } catch (err) {
    showError(err.message || String(err));
  } finally {
    setBusy(false);
  }
}

async function api(path, opts) {
  const r = await fetch(path, opts);
  let data = null;
  try { data = await r.json(); } catch { /* non-JSON */ }
  if (!r.ok) throw new Error((data && data.detail) || `요청 실패 (${r.status})`);
  return data;
}

async function poll(jobId) {
  for (;;) {
    const job = await api(`/api/jobs/${jobId}`);
    setBusy(true, job.message, job.progress);
    if (job.status === "done") return job.result;
    if (job.status === "error") throw new Error(job.error);
    await new Promise((r) => setTimeout(r, 800));
  }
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
  const engineName = { claude: "Claude", youtube: "YouTube 자동번역" }[result.engine] || result.engine;
  $("meta").textContent = `원문 언어: ${result.source_lang || "?"} → ${result.target_lang} · 번역: ${engineName} · 자막 ${state.segments.length}줄`;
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
    playerVars: { rel: 0, playsinline: 1, cc_load_policy: 0, iv_load_policy: 3, fs: 0 },
    events: { onReady: () => { state.ready = true; tick(); } },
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
    if (r.top < box.top || r.bottom > box.bottom) {
      list.scrollTop += r.top - box.top - box.height / 3;
    }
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
    if (li && state.player) { state.player.seekTo(state.segments[li.dataset.i].start + state.offset, true); state.player.playVideo(); }
  };
  filterTranscript();
}

function filterTranscript() {
  const q = $("search").value.trim().toLowerCase();
  for (const li of $("transcript").children) {
    li.classList.toggle("hidden", !!q && !li.textContent.toLowerCase().includes(q));
  }
}

// ------------------------------------------------------------- display options
function applyMode() {
  const m = $("mode").value;
  $("overlay").className = `overlay mode-${m}`;
  localStorage.setItem("mode", m);
}

function applySize() {
  const px = `${$("size").value}px`;
  $("overlay").style.setProperty("--cap-size", px);
  $("overlay").style.setProperty("--cap-base", px);
  localStorage.setItem("size", $("size").value);
}

function toggleFullscreen() {
  // Fullscreen the wrapper (not the iframe) so the subtitle overlay stays visible.
  const stage = $("stage");
  if (document.fullscreenElement) document.exitFullscreen();
  else (stage.requestFullscreen || stage.webkitRequestFullscreen).call(stage);
}
document.addEventListener("fullscreenchange", () => {
  const o = $("overlay");
  o.style.setProperty("--cap-size", document.fullscreenElement ? `calc(${$("size").value}px * 1.6)` : `${$("size").value}px`);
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
  $("status").hidden = !busy;
  $("status-text").textContent = msg;
  $("bar-fill").style.width = `${Math.round(progress * 100)}%`;
}
function showError(msg) { $("error").textContent = msg; $("error").hidden = false; }
function hideError() { $("error").hidden = true; }
