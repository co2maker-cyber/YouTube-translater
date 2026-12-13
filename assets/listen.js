// Speech recognition of the video's audio, through the Worker's /api/listen
// (Whisper for the words, Claude for the translation).
//
// Two sources:
//  - LiveListener: the browser tab's own audio while the YouTube video plays
//    (getDisplayMedia "share this tab" with audio; desktop Chrome/Edge).
//  - transcribeFile: an audio or video file the user picks.
// Audio is turned into 16 kHz mono WAV chunks, cut at quiet moments so words
// aren't split between chunks.

import { translateWithGoogle } from "./engine.js";

export const RATE = 16000;

// ------------------------------------------------------------- audio helpers
export function resample(input, fromRate, toRate = RATE) {
  if (fromRate === toRate) return Float32Array.from(input);
  const ratio = fromRate / toRate;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    // Average the source samples this output sample covers (simple low-pass).
    const a = Math.floor(i * ratio), b = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = a; j < b; j++) sum += input[j];
    out[i] = b > a ? sum / (b - a) : input[a] || 0;
  }
  return out;
}

export function encodeWav(samples, rate = RATE) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const dv = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); dv.setUint32(4, 36 + samples.length * 2, true); str(8, "WAVE");
  str(12, "fmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  str(36, "data"); dv.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    dv.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Uint8Array(buf);
}

export function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Index (in samples) of the quietest 100 ms within the last `searchSec` of
// `samples`, so a chunk can end between words. Falls back to the end.
export function quietCut(samples, rate = RATE, searchSec = 3) {
  const win = Math.floor(rate / 10);
  const from = Math.max(0, samples.length - Math.floor(searchSec * rate));
  let best = samples.length, bestE = Infinity;
  for (let s = from; s + win <= samples.length; s += Math.floor(win / 2)) {
    let e = 0;
    for (let i = s; i < s + win; i++) e += samples[i] * samples[i];
    if (e < bestE) { bestE = e; best = s + Math.floor(win / 2); }
  }
  return best;
}

// ------------------------------------------------------------- one chunk
export const LISTEN_RETRY = { tries: 3, waitMs: 15000 };
export async function listenChunk(relayBase, { v, target, offset, samples, context = [], lang = "" }) {
  const body = JSON.stringify({ v, target, offset, lang, context, audio: bytesToBase64(encodeWav(samples)) });
  for (let attempt = 0; ; attempt++) {
    let r;
    try {
      r = await fetch(new URL("api/listen", relayBase), { method: "POST", headers: { "Content-Type": "application/json" }, body });
    } catch {
      throw Object.assign(new Error("음성 인식 서버(Cloudflare)에 연결할 수 없습니다."), { relayDown: true });
    }
    const data = await r.json().catch(() => null);
    if (!data) throw Object.assign(new Error(`음성 인식 서버가 응답하지 않습니다 (${r.status}).`), { relayDown: true });
    // Too many chunks per minute: wait and send again.
    if (r.status === 429 && data.code === "rate" && attempt < LISTEN_RETRY.tries) { await new Promise((ok) => setTimeout(ok, LISTEN_RETRY.waitMs)); continue; }
    if (!r.ok) throw Object.assign(new Error(data.error || `음성 인식 실패 (${r.status})`), { code: data.code });
    // No AI key on the site, or Claude failed for this chunk: machine-translate it here.
    if (data.engine === null && data.segments.length) {
      await translateWithGoogle(data.segments, target, null, (data.language || "auto").split("-")[0]);
      data.engine = "google";
      if (data.error) data.notice = `AI 번역을 하지 못해 기계 번역으로 보여 드립니다: ${data.error}`;
    }
    return data;
  }
}

// ------------------------------------------------------------- uploaded file
export async function decodeFile(file) {
  if (file.size > 500 * 1024 * 1024) throw new Error("파일이 너무 큽니다 (최대 500MB).");
  const buf = await file.arrayBuffer();
  // Decoding in a 16 kHz context resamples for us and keeps memory small.
  const ctx = new OfflineAudioContext(1, 1, RATE);
  let audio;
  try { audio = await ctx.decodeAudioData(buf); }
  catch { throw new Error("이 파일의 소리를 읽지 못했습니다. mp3, m4a, wav, mp4, webm 파일을 써 보세요."); }
  // Mix down to mono.
  const out = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const ch = audio.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += ch[i] / audio.numberOfChannels;
  }
  return audio.sampleRate === RATE ? out : resample(out, audio.sampleRate);
}

export function splitChunks(samples, seconds = 60) {
  const chunks = [];
  let start = 0;
  while (start < samples.length) {
    let end = Math.min(samples.length, start + seconds * RATE);
    if (end < samples.length) end = start + quietCut(samples.subarray(start, end));
    if (end <= start) end = Math.min(samples.length, start + seconds * RATE);
    chunks.push({ offset: start / RATE, samples: samples.subarray(start, end) });
    start = end;
  }
  return chunks;
}

export async function transcribeFile(relayBase, file, { v, target }, onProgress) {
  const samples = await decodeFile(file);
  const chunks = splitChunks(samples);
  const results = new Array(chunks.length);
  let next = 0, done = 0, lang = "", notice = "", engine = "none";
  const work = async () => {
    while (next < chunks.length) {
      const i = next++;
      // Earlier chunk's last lines (if already done) keep names and tone consistent.
      const context = (results[i - 1]?.segments || []).slice(-6).map((s) => s.text);
      const r = await listenChunk(relayBase, { v, target, offset: chunks[i].offset, samples: chunks[i].samples, context, lang });
      lang = lang || r.language || "";
      if (r.notice) notice = r.notice;
      if (r.engine && r.engine !== "none") engine = r.engine;
      results[i] = r;
      onProgress?.(++done, chunks.length);
    }
  };
  await Promise.all([work(), work()]);
  const segments = results.flatMap((r) => r.segments);
  if (!segments.length) throw new Error("파일에서 말소리를 찾지 못했습니다.");
  return { video_id: v, source_lang: lang || null, target_lang: target, engine, segments, notice, from: "audio" };
}

// ------------------------------------------------------------- live tab audio
export const liveSupported = () => !!navigator.mediaDevices?.getDisplayMedia && typeof AudioContext !== "undefined";

export class LiveListener {
  // opts: relayBase, v, target, videoTime(), isPlaying(), onResult(result), onStatus(text), onEnd(error?)
  constructor(opts) { this.o = opts; this.chunkSec = 12; }

  async start() {
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: true, audio: true, preferCurrentTab: true, selfBrowserSurface: "include", systemAudio: "include",
      });
    } catch {
      throw new Error("화면 공유를 취소했거나 허용되지 않았습니다. 다시 눌러 '이 탭'을 고르고 '탭 오디오 공유'를 켜 주세요.");
    }
    if (!stream.getAudioTracks().length) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error("소리가 공유되지 않았습니다. 다시 눌러 '이 탭'을 고르고 '탭 오디오도 공유'를 켜 주세요.");
    }
    stream.getVideoTracks().forEach((t) => t.stop()); // only the sound is needed
    this.stream = stream;
    stream.getAudioTracks()[0].addEventListener("ended", () => this.stop());

    this.ctx = new AudioContext();
    const src = this.ctx.createMediaStreamSource(stream);
    // ScriptProcessor is deprecated but works everywhere getDisplayMedia audio does.
    this.proc = this.ctx.createScriptProcessor(4096, 1, 1);
    this.buf = []; this.bufLen = 0; this.chunkStart = null; this.lastTime = null;
    this.context = []; this.lang = ""; this.queue = Promise.resolve(); this.pending = 0;
    this.proc.onaudioprocess = (e) => this.onAudio(e.inputBuffer.getChannelData(0));
    src.connect(this.proc);
    this.proc.connect(this.ctx.destination); // required for onaudioprocess to fire; outputs silence
    this.running = true;
    this.o.onStatus?.("듣는 중… 영상을 재생하면 약 5~15초 뒤 자막이 나옵니다.");
  }

  onAudio(data) {
    if (!this.running) return;
    const t = this.o.videoTime();
    const playing = this.o.isPlaying();
    // Paused, or jumped to another time: send what we have and start over.
    const jumped = this.lastTime != null && Math.abs(t - this.lastTime) > 1.5 + data.length / this.ctx.sampleRate;
    this.lastTime = t;
    if (!playing || jumped) { this.flush(); if (!playing) return; }
    if (this.chunkStart == null) this.chunkStart = t;
    this.buf.push(Float32Array.from(data)); this.bufLen += data.length;
    if (this.bufLen / this.ctx.sampleRate >= this.chunkSec) this.flush(true);
  }

  // Sends the buffered audio. With `keepTail`, the part after the quietest
  // moment near the end stays for the next chunk.
  flush(keepTail = false) {
    if (!this.bufLen) { this.chunkStart = null; return; }
    const all = new Float32Array(this.bufLen);
    let o = 0;
    for (const b of this.buf) { all.set(b, o); o += b.length; }
    const rate = this.ctx.sampleRate;
    let cut = all.length;
    if (keepTail) cut = quietCut(all, rate, 2);
    const head = all.subarray(0, cut), tail = all.subarray(cut);
    const offset = this.chunkStart;
    this.buf = tail.length ? [Float32Array.from(tail)] : []; this.bufLen = tail.length;
    this.chunkStart = tail.length ? offset + cut / rate : null;
    if (head.length / rate < 1.5) return; // too short to hold words
    this.send(offset, resample(head, rate));
  }

  send(offset, samples) {
    this.pending++;
    // One request at a time keeps the context (previous lines) in order.
    this.queue = this.queue.then(async () => {
      try {
        const r = await listenChunk(this.o.relayBase, { v: this.o.v, target: this.o.target, offset, samples, context: this.context, lang: this.lang });
        this.lang = this.lang || r.language || "";
        this.context = [...this.context, ...r.segments.map((s) => s.text)].slice(-6);
        this.o.onResult?.(r);
      } catch (e) {
        this.o.onStatus?.(`⚠ ${e.message}`);
        if (e.code === "daily" || e.code === "no_ai" || e.relayDown) this.stop(e);
      } finally {
        this.pending--;
      }
    });
  }

  stop(err) {
    if (this.stopped) return;
    this.running = false; this.stopped = true;
    try { this.flush(); } catch { /* ignore */ }
    this.proc?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close().catch(() => {});
    this.o.onEnd?.(err);
  }
}
