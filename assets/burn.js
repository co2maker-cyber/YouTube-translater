// Burns the translated subtitles into a video file the user picks, right in
// the browser (nothing is uploaded): the video plays in a hidden element, each
// frame is drawn onto a canvas with the subtitle on top, and the canvas plus
// the video's own sound are recorded with MediaRecorder.
// Takes about as long as the video itself, and the tab must stay visible
// (browsers slow down drawing in background tabs).

import { remuxToSeekable } from "./remux.js";
import { shownText } from "./timing.js";

export const supported = () =>
  typeof MediaRecorder !== "undefined" && !!HTMLCanvasElement.prototype.captureStream && typeof AudioContext !== "undefined";

// Best format this browser can record. H.264 picture + AAC sound in MP4 comes
// first, at a few profiles (high, main, baseline): it is the only kind every
// player opens, the Windows one included. Other kinds (VP9, Opus, WebM) play in
// browsers, VLC and PotPlayer, but often not in the Windows player, phones or TVs.
export const FORMATS = [
  ["video/mp4;codecs=avc1.640028,mp4a.40.2", "mp4"],
  ["video/mp4;codecs=avc1.4d401f,mp4a.40.2", "mp4"],
  ["video/mp4;codecs=avc1.42e01e,mp4a.40.2", "mp4"],
  ["video/mp4;codecs=avc1,mp4a", "mp4"],
  ["video/mp4", "mp4"],
  ["video/webm;codecs=vp9,opus", "webm"],
  ["video/webm;codecs=vp8,opus", "webm"],
  ["video/webm", "webm"],
];
export function pickFormat(isSupported = (t) => MediaRecorder.isTypeSupported(t)) {
  return FORMATS.find(([t]) => isSupported(t)) || null;
}

// Whether a recording's type (e.g. MediaRecorder.mimeType) is H.264 + AAC in MP4,
// which plays everywhere. A bare "video/mp4" says nothing about the codecs: unknown.
export function playsEverywhere(mime) {
  const m = String(mime || "").toLowerCase();
  if (!m.startsWith("video/mp4")) return false;
  if (!m.includes("codecs")) return null;
  return /avc1|avc3|h264/.test(m) && /mp4a|aac/.test(m);
}

// Short name of the codecs for the status line: "H.264/AAC", "VP9/Opus" …
export function codecName(mime) {
  const m = String(mime || "").toLowerCase();
  const v = /avc|h264/.test(m) ? "H.264" : /vp9|vp09/.test(m) ? "VP9" : /vp8/.test(m) ? "VP8" : /av01|av1/.test(m) ? "AV1" : "";
  const a = /mp4a|aac/.test(m) ? "AAC" : /opus/.test(m) ? "Opus" : "";
  return [v, a].filter(Boolean).join("/");
}

// Segment showing at time t (seconds), segments sorted by start, each with `end`.
export function segmentAt(segments, t) {
  let lo = 0, hi = segments.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segments[mid].start <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans >= 0 && t < segments[ans].end ? segments[ans] : null;
}

// Splits text into lines that fit maxWidth (by words, or by characters for
// languages written without spaces).
export function wrapText(ctx, text, maxWidth) {
  // Line breaks the subtitle already has (movie-style 2-line cues) are kept.
  if (text.includes("\n")) return text.split("\n").flatMap((part) => (part.trim() ? wrapText(ctx, part, maxWidth) : []));
  const words = text.includes(" ") ? text.split(/(\s+)/) : [...text];
  const lines = [];
  let line = "";
  for (const w of words) {
    const test = line + w;
    if (line && ctx.measureText(test.trim()).width > maxWidth) { lines.push(line.trim()); line = w.trimStart(); }
    else line = test;
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

// Hides the subtitles that are part of the picture: the band from cover.bottom
// to cover.bottom + cover.height (fractions of the height, from the bottom) is
// blurred and darkened, or painted black.
export function drawCover(ctx, video, w, h, cover) {
  if (!cover || cover.style === "off") return;
  const y = Math.round(h * (1 - cover.bottom - cover.height)), bh = Math.round(h * cover.height);
  if (cover.style === "black") { ctx.fillStyle = "#000"; ctx.fillRect(0, y, w, bh); return; }
  const blur = Math.max(4, Math.round(h / 40)), m = blur * 2;
  // Blur a slightly taller strip so the band's edges don't fade to clear.
  const top = Math.max(0, y - m), bottom = Math.min(h, y + bh + m);
  const sy = (top / h) * video.videoHeight, sh = ((bottom - top) / h) * video.videoHeight;
  ctx.save();
  ctx.beginPath(); ctx.rect(0, y, w, bh); ctx.clip();
  ctx.filter = `blur(${blur}px) brightness(0.75)`;
  ctx.drawImage(video, 0, sy, video.videoWidth, sh, 0, top, w, bottom - top);
  ctx.filter = "none";
  ctx.fillStyle = "rgba(0,0,0,0.2)";
  ctx.fillRect(0, y, w, bh);
  ctx.restore();
}

// Draws one subtitle like the on-screen overlay: original (yellow, smaller)
// above the translation (white, bold), each on a dark rounded box. With a cover
// band the subtitle sits in the middle of it.
// capPos: the subtitle's bottom edge as a fraction of the height from the bottom (null = usual place).
export function drawSubtitle(ctx, seg, w, h, { mode = "both", size = 24, cover = null, oneLine = true, capPos = null } = {}) {
  if (!seg || mode === "off") return;
  const scale = h / 540; // size is set for a ~540 px tall player
  const trPx = Math.round(size * scale), orPx = Math.round(size * 0.72 * scale);
  const font = (px, bold) => `${bold ? "600 " : ""}${px}px system-ui, -apple-system, "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", sans-serif`;
  const blocks = [];
  if ((mode === "both" || mode === "orig") && seg.text) blocks.push({ text: shownText(seg.text, oneLine), px: orPx, bold: false, color: "#ffd54a" });
  if ((mode === "both" || mode === "tr") && seg.translation) blocks.push({ text: shownText(seg.translation, oneLine), px: trPx, bold: true, color: "#ffffff" });
  if (!blocks.length) return;

  const maxW = w * 0.88;
  const laid = blocks.map((b) => {
    ctx.font = font(b.px, b.bold);
    const lines = wrapText(ctx, b.text, maxW - b.px);
    return { ...b, lines, lineH: Math.round(b.px * 1.35) };
  });
  const gap = Math.round(4 * scale), padY = Math.round(2 * scale) + 2;
  const total = laid.reduce((n, b) => n + b.lines.length * b.lineH + padY * 2, 0) + gap * (laid.length - 1);
  let y = capPos != null ? Math.round(h * (1 - capPos)) - total
    : cover && cover.style !== "off"
      ? Math.round(h * (1 - cover.bottom - cover.height / 2) - total / 2)
      : Math.round(h * 0.91) - total;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const b of laid) {
    ctx.font = font(b.px, b.bold);
    const boxW = Math.min(maxW, Math.max(...b.lines.map((l) => ctx.measureText(l).width)) + b.px * 0.8);
    const boxH = b.lines.length * b.lineH + padY * 2;
    ctx.fillStyle = "rgba(0,0,0,0.72)";
    roundRect(ctx, (w - boxW) / 2, y, boxW, boxH, Math.round(6 * scale));
    ctx.fill();
    ctx.fillStyle = b.color;
    b.lines.forEach((l, i) => ctx.fillText(l, w / 2, y + padY + b.lineH * (i + 0.5)));
    y += boxH + gap;
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// Recording kept in memory (when it can't be written to disk as it goes) is
// limited, or a long film would crash the tab.
export const MEMORY_LIMIT = 1.5 * 1024 ** 3;

// The recording goes first to a scratch file in the browser's own storage (OPFS),
// then is rewritten into the chosen file as a regular, seekable MP4.
async function scratchFile(bytesNeeded) {
  try {
    const root = await navigator.storage.getDirectory();
    // Leftovers from a closed tab.
    for await (const name of root.keys()) if (name.startsWith("burn-")) await root.removeEntry(name).catch(() => {});
    const { quota = 0, usage = 0 } = (await navigator.storage.estimate?.()) || {};
    if (quota && quota - usage < bytesNeeded * 1.1) return null;
    const name = `burn-${Date.now()}.mp4`;
    const handle = await root.getFileHandle(name, { create: true });
    return { root, name, handle, writable: await handle.createWritable() };
  } catch { return null; }
}

// Returns { promise, cancel }. promise resolves to { blob, ext } or, with
// opts.sink (a FileSystemWritableFileStream), to { saved: true, size, ext }:
// the recording is written to that file piece by piece instead of kept in memory.
// opts: segments (with start/end), mode, size, offset (sync seconds), onProgress(0..1), sink
export function burnSubtitles(file, opts) {
  let cancelled = false, cleanup = () => {};
  const promise = (async () => {
    const format = pickFormat();
    if (!format) throw new Error("이 브라우저는 영상 녹화를 지원하지 않습니다. PC의 크롬이나 엣지를 써 주세요.");
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.src = url;
    video.playsInline = true;
    video.preload = "auto";
    await new Promise((ok, fail) => {
      video.onloadedmetadata = ok;
      video.onerror = () => fail(new Error("이 영상 파일을 열지 못했습니다. mp4나 webm 파일을 써 보세요."));
    });
    if (!video.videoWidth) throw new Error("영상에 화면이 없습니다. 소리만 있는 파일에는 자막을 입힐 수 없습니다.");

    // Keep very large videos at most 1080 px tall so recording keeps up.
    const k = Math.min(1, 1080 / video.videoHeight);
    const w = Math.round(video.videoWidth * k / 2) * 2, h = Math.round(video.videoHeight * k / 2) * 2;
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high"; // a big film made smaller stays sharp
    const fps = 30;
    // Generous bitrate (about 12 Mbps at 1080p): recording is live and can't take a
    // second pass, so it needs more bits than a film's own file for the same picture.
    const videoBits = Math.min(20_000_000, Math.max(4_000_000, Math.round(w * h * fps * 0.2)));
    const estimate = video.duration * (videoBits + 192_000) / 8;
    // In memory an MP4 is held twice for a moment (recorded, then made seekable).
    if (!opts.sink && estimate * (format[1] === "mp4" ? 2 : 1) > MEMORY_LIMIT) {
      URL.revokeObjectURL(url);
      throw new Error("영상이 길어서 브라우저 메모리에 담을 수 없습니다. PC의 크롬이나 엣지에서 하면 만들면서 바로 파일로 저장합니다.");
    }

    // The video's sound goes into the recording only (not to the speakers).
    const actx = new AudioContext();
    const dest = actx.createMediaStreamDestination();
    try { actx.createMediaElementSource(video).connect(dest); } catch { /* no audio track */ }
    // Where the browser tells us each new frame of the film, the canvas is drawn exactly
    // once per film frame and recorded as it changes: no doubled or skipped frames
    // (a 24 fps film recorded at a fixed 30 judders). Otherwise draw 30 times a second.
    const perFrame = typeof video.requestVideoFrameCallback === "function";
    const stream = new MediaStream([...canvas.captureStream(perFrame ? undefined : fps).getVideoTracks(), ...dest.stream.getAudioTracks()]);
    const recorder = new MediaRecorder(stream, {
      mimeType: format[0],
      videoBitsPerSecond: videoBits,
      audioBitsPerSecond: 192_000,
    });
    const scratch = opts.sink && format[1] === "mp4" ? await scratchFile(estimate) : null;
    const target = scratch ? scratch.writable : opts.sink;
    const dropScratch = async () => {
      if (!scratch) return;
      await scratch.writable.abort?.().catch(() => {});
      await scratch.root.removeEntry(scratch.name).catch(() => {});
    };
    const chunks = [];
    let written = 0, writing = Promise.resolve(), writeError = null;
    recorder.ondataavailable = (e) => {
      if (!e.data.size) return;
      if (!target) { chunks.push(e.data); return; }
      written += e.data.size;
      writing = writing.then(() => target.write(e.data)).catch((err) => { writeError = writeError || err; });
    };

    let raf = 0;
    // A hidden tab stops drawing frames: pause video and recording until it is visible again.
    const onVisibility = () => {
      if (cancelled || video.ended || recorder.state === "inactive") return;
      if (document.hidden) { pausedForHidden = true; video.pause(); recorder.pause(); opts.onHidden?.(true); }
      else if (pausedForHidden) { pausedForHidden = false; recorder.resume(); video.play(); loop(); opts.onHidden?.(false); }
    };
    let pausedForHidden = false;
    document.addEventListener("visibilitychange", onVisibility);
    cleanup = () => {
      document.removeEventListener("visibilitychange", onVisibility);
      cancelAnimationFrame(raf);
      if (perFrame) video.cancelVideoFrameCallback?.(raf);
      video.pause();
      if (recorder.state !== "inactive") recorder.stop();
      actx.close().catch(() => {});
      URL.revokeObjectURL(url);
    };

    const draw = () => {
      ctx.drawImage(video, 0, 0, w, h);
      drawCover(ctx, video, w, h, opts.cover);
      drawSubtitle(ctx, segmentAt(opts.segments, video.currentTime - (opts.offset || 0)), w, h, opts);
      opts.onProgress?.(video.duration ? video.currentTime / video.duration : 0);
    };
    const loop = () => {
      draw();
      if (!video.ended && !cancelled && !pausedForHidden) raf = perFrame ? video.requestVideoFrameCallback(loop) : requestAnimationFrame(loop);
    };

    const done = new Promise((ok) => { recorder.onstop = ok; });
    video.currentTime = 0;
    await new Promise((ok) => { video.onseeked = ok; if (video.readyState >= 2 && video.currentTime === 0) ok(); });
    draw();
    recorder.start(1000);
    const recordedAs = recorder.mimeType || format[0]; // what the browser really chose
    await actx.resume();
    await video.play();
    loop();
    await new Promise((ok) => { video.onended = ok; video.onpause = () => cancelled && ok(); });
    draw();
    if (recorder.state !== "inactive") recorder.stop();
    await done;
    cleanup();
    await writing;
    if (cancelled) { await dropScratch(); throw Object.assign(new Error("취소했습니다."), { cancelled: true }); }
    if (writeError) { await dropScratch(); throw new Error(`파일에 쓰지 못했습니다: ${writeError.message}`); }
    if (opts.sink) {
      let fixed = false;
      if (scratch) {
        await scratch.writable.close();
        const recorded = await scratch.handle.getFile();
        try {
          written = await remuxToSeekable(recorded, opts.sink, opts.onFixProgress);
          fixed = true;
        } catch {
          // Couldn't rewrite it: save the recording as it is (plays, but can't be skipped through).
          await opts.sink.truncate(0);
          await opts.sink.seek?.(0);
          for (let o = 0; o < recorded.size; o += 8 * 1024 * 1024) await opts.sink.write(recorded.slice(o, o + 8 * 1024 * 1024));
          written = recorded.size;
        }
        await scratch.root.removeEntry(scratch.name).catch(() => {});
      }
      await opts.sink.close();
      return { saved: true, size: written, ext: format[1], fixed, mime: recordedAs };
    }
    let blob = new Blob(chunks, { type: format[0].split(";")[0] });
    let fixed = false;
    if (format[1] === "mp4") {
      try {
        const parts = [];
        await remuxToSeekable(blob, { write: async (d) => parts.push(d) }, opts.onFixProgress);
        blob = new Blob(parts, { type: "video/mp4" });
        fixed = true;
      } catch { /* keep the recording as it is */ }
    }
    return { blob, ext: format[1], fixed, mime: recordedAs };
  })();
  return {
    promise,
    cancel: () => { cancelled = true; cleanup(); },
  };
}
