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

// Before recognition: cut the rumble below ~100 Hz (bass, wind, hum), where no
// speech is but which can drown it in a film's mix, and bring the level up so the
// loudest sound is near full scale (quiet recordings are heard better).
export function cleanAudio(samples, rate = RATE) {
  const out = new Float32Array(samples.length);
  const rc = 1 / (2 * Math.PI * 100), dt = 1 / rate, a = rc / (rc + dt);
  let prevX = 0, prevY = 0, peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    const y = a * (prevY + x - prevX);
    out[i] = y; prevX = x; prevY = y;
    const m = Math.abs(y);
    if (m > peak) peak = m;
  }
  // Don't blow up near-silence (that would only make noise loud).
  if (peak > 0.02 && peak < 0.9) { const g = 0.9 / peak; for (let i = 0; i < out.length; i++) out[i] *= g; }
  return out;
}

// ------------------------------------------------------------- precise starts
// Whisper's word times tend to start a few tenths of a second before the voice.
// The sound itself is still here, so each subtitle's start is moved to the moment
// the voice really begins: within a short window around Whisper's time, the first
// point where the energy in the voice band (about 300–3000 Hz) rises clearly above
// what came just before (silence, or the music under it) and stays up.
// segments: [{ start, duration, … }] in seconds; samples: 16 kHz mono starting at offsetSec.
export function refineTimes(segments, samples, offsetSec = 0, rate = RATE) {
  const hop = Math.round(rate * 0.01), win = Math.round(rate * 0.02);
  const band = voiceBand(samples, rate);
  const frames = Math.floor((band.length - win) / hop);
  if (frames <= 0) return segments;
  const energy = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let e = 0;
    for (let i = f * hop, end = i + win; i < end; i++) e += band[i] * band[i];
    energy[f] = e / win;
  }
  const db = (e) => 10 * Math.log10(e + 1e-10);
  const frameAt = (t) => Math.round((t - offsetSec) * rate / hop);
  const loud = (f, floor) => db(energy[f]) > floor + 9 && db(energy[f]) > -55;
  const out = segments.map((s, k) => {
    // Whisper is usually early (seen up to 0.8 s), rarely late: look a little before, more after.
    const from = Math.max(0, frameAt(s.start - 0.3)), to = Math.min(frames - 6, frameAt(s.start + 1.2));
    if (to <= from) return s;
    // Level before the voice: the quietest stretch in the half second before the window.
    const pre = energy.slice(Math.max(0, from - 50), Math.max(1, from));
    const sorted = [...pre].sort((a, b) => a - b);
    const floor = db(sorted[Math.floor(sorted.length * 0.5)] ?? 0);
    const prev = segments[k - 1], limit = prev ? prev.start + 0.2 : -Infinity;
    let start = s.start;
    for (let f = from; f <= to; f++) {
      // Up by 9 dB over that level, and staying there for 50 ms.
      let ok = true;
      for (let j = 0; j < 5 && ok; j++) ok = loud(f + j, floor);
      if (!ok) continue;
      const t = offsetSec + (f * hop) / rate;
      if (t <= limit) continue;
      if (t < s.start + s.duration - 0.3) start = Math.round(t * 100) / 100;
      break;
    }
    // End: the last moment the voice is still up (Whisper's end is often late),
    // plus 0.3 s to finish reading, never into the next subtitle.
    let end = s.start + s.duration;
    const next = segments[k + 1];
    const stop = Math.min(frames - 1, frameAt(Math.min(end + 0.5, next ? next.start - 0.05 : Infinity)));
    for (let f = stop; f >= frameAt(start + 0.3); f--) {
      if (!loud(f, floor) || !loud(Math.max(0, f - 2), floor)) continue;
      const voiceEnd = offsetSec + (f * hop + win) / rate;
      end = Math.max(start + 0.7, Math.min(voiceEnd + 0.3, next ? next.start : Infinity));
      break;
    }
    return { ...s, start, duration: Math.round((end - start) * 100) / 100 };
  });
  return out;
}

export const refineStarts = refineTimes;

// Voice band: a second-order high-pass at 300 Hz and low-pass at 3 kHz.
function voiceBand(x, rate) {
  const biquad = (input, type, f0) => {
    const w = 2 * Math.PI * f0 / rate, c = Math.cos(w), al = Math.sin(w) / (2 * Math.SQRT1_2);
    const b0 = type === "hp" ? (1 + c) / 2 : (1 - c) / 2, b1 = type === "hp" ? -(1 + c) : 1 - c, b2 = b0;
    const a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
    const out = new Float32Array(input.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < input.length; i++) {
      const y = (b0 * input[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      x2 = x1; x1 = input[i]; y2 = y1; y1 = y; out[i] = y;
    }
    return out;
  };
  return biquad(biquad(x, "hp", 300), "lp", 3000);
}

// ------------------------------------------------------------- songs
// Over music Whisper often hears nothing at all where someone sings. Stretches of
// a piece with no subtitle for at least `minGap` seconds but with steady sound in
// the voice band are sent again on their own ("song"), at most `budget` seconds
// a piece so a film doesn't cost much more. segments: absolute times; samples: the
// piece's 16 kHz audio starting at offsetSec. Returns [{ from, to }] in seconds.
// Whisper, given 30 s or more, sometimes writes down only the last second or two
// of dense talk; given about 10 s it hears nearly all of it, so stretches are
// re-heard in pieces of at most `maxLen` seconds, cut at the quietest moment.
export function songGaps(segments, samples, offsetSec = 0, { minGap = 6, maxLen = 10, budget = 45, rate = RATE } = {}) {
  const dur = samples.length / rate;
  const busy = segments
    .map((s) => [s.start - offsetSec, s.start - offsetSec + (s.duration ?? (s.end - s.start))])
    .filter(([a, b]) => b > 0 && a < dur)
    .sort((x, y) => x[0] - y[0]);
  const gaps = [];
  let t = 0;
  for (const [a, b] of busy) { if (a - t >= minGap) gaps.push([t, a]); t = Math.max(t, b); }
  if (dur - t >= minGap) gaps.push([t, dur]);
  if (!gaps.length) return [];
  // Loudness in the voice band, 100 ms frames, against the piece's own loudest moments.
  const band = voiceBand(cleanAudio(samples, rate), rate);
  const hop = Math.round(rate / 10), db = [];
  for (let i = 0; i + hop <= band.length; i += hop) {
    let e = 0;
    for (let j = i; j < i + hop; j++) e += band[j] * band[j];
    db.push(10 * Math.log10(e / hop + 1e-10));
  }
  const top = [...db].sort((a, b) => b - a)[Math.floor(db.length * 0.05)] ?? -100;
  const isLoud = (f) => db[f] > top - 20 && db[f] > -50;
  // Inside each gap: runs of steady sound (dips under 1.5 s don't end a run), 3 s or longer.
  const out = [];
  for (const [a, b] of gaps) {
    let runStart = -1, lastLoud = -1;
    const close = () => {
      if (runStart < 0) return;
      const x0 = runStart / 10, x1 = (lastLoud + 1) / 10;
      if (x1 - x0 < 3) { runStart = -1; return; }
      for (let x = x0; x < x1 - 0.5;) {
        let y = x1;
        if (x1 - x > maxLen) {
          // Cut at the quietest 100 ms in the last 3 s of the piece.
          let best = x + maxLen, bestDb = Infinity;
          for (let f = Math.round((x + maxLen - 3) * 10); f < Math.round((x + maxLen) * 10); f++) if (db[f] < bestDb) { bestDb = db[f]; best = f / 10; }
          y = best;
        }
        out.push({ from: Math.max(a, x - 0.3), to: Math.min(b, y + 0.3) });
        x = y;
      }
      runStart = -1;
    };
    for (let f = Math.ceil(a * 10); f < Math.min(db.length, Math.floor(b * 10)); f++) {
      if (!isLoud(f)) { if (runStart >= 0 && f - lastLoud > 15) close(); continue; }
      if (runStart < 0) runStart = f;
      lastLoud = f;
    }
    close();
  }
  // Within the budget, the longest stretches first; then back in time order.
  const picked = [];
  let used = 0;
  for (const g of [...out].sort((p, q) => (q.to - q.from) - (p.to - p.from))) {
    if (used + (g.to - g.from) > budget) continue;
    picked.push(g); used += g.to - g.from;
  }
  return picked.sort((p, q) => p.from - q.from).map((g) => ({ from: offsetSec + g.from, to: offsetSec + g.to }));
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

// Results made from the sound by an older version are made again when the
// button is pressed: 2 = long stretches cut into pieces (v1.17), 3 = misheard
// words corrected from context, cleaner audio (v1.23), 4 = starts set from the
// sound itself and the film's audio delay (v1.27), 5 = one short piece per subtitle (v1.28),
// 6 = ends set from the sound, one sentence per subtitle within Korean length (v1.29),
// 7 = stretches with sound but no subtitle (songs) listened to again (v1.33),
// 8 = whole files heard by Deepgram Nova-3 (v1.34), 9 = missed stretches re-heard 10 s at a time (v1.35),
// 10 = Whisper hears every piece in ~10 s parts cut at pauses (v1.36),
// 11 = Nova-3 and Whisper together, Claude sees both wordings (v1.37),
// 12 = stereo films heard from the centre of the mix (v1.38).
export const AUDIO_RESULT_VERSION = 12;

// ------------------------------------------------------------- spoken language
// Without a language picked by the user, Whisper guesses it for every piece. A film
// often opens with music or credits, where the guess is wrong, so the language is
// only settled once several pieces with speech agree.
export class LanguageVote {
  constructor(chosen = "") { this.chosen = chosen; this.counts = new Map(); this.total = 0; }
  // Language to ask Whisper for ("" = let it guess).
  get lang() {
    if (this.chosen) return this.chosen;
    for (const [l, n] of this.counts) if (n >= 3 && n >= this.total * 2 / 3) return l;
    return "";
  }
  // Best answer so far, for showing and for machine translation.
  get best() {
    if (this.chosen) return this.chosen;
    let best = "", most = 0;
    for (const [l, n] of this.counts) if (n > most) { best = l; most = n; }
    return best;
  }
  add(result) {
    if (this.chosen || !result?.language || !result.segments?.length) return;
    const l = String(result.language).split("-")[0];
    this.counts.set(l, (this.counts.get(l) || 0) + 1);
    this.total++;
  }
}

// ------------------------------------------------------------- one chunk
// waitMs: after "too many requests"; failWaitsMs: after a server error or a
// dropped connection (the server sometimes fails one request and serves the next).
export const LISTEN_RETRY = { tries: 3, waitMs: 15000, failWaitsMs: [3000, 10000, 25000] };
// quality "file": a whole file is being done (not live), so the translation may take longer and be more careful.
// title: the video's or file's name, a hint for names and words (songs especially).
export async function listenChunk(relayBase, { v, target, offset, samples, context = [], lang = "", quality = "", title = "" }) {
  const body = JSON.stringify({ v, target, offset, lang, context, quality, title: String(title || "").slice(0, 200), audio: bytesToBase64(encodeWav(cleanAudio(samples))) });
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  for (let attempt = 0, failed = 0; ; attempt++) {
    let r, data = null;
    try {
      r = await fetch(new URL("api/listen", relayBase), { method: "POST", headers: { "Content-Type": "application/json" }, body });
      data = await r.json().catch(() => null);
    } catch { r = null; }
    if (!data || (r.status >= 500 && !data.segments)) {
      if (failed < LISTEN_RETRY.failWaitsMs.length) { await sleep(LISTEN_RETRY.failWaitsMs[failed++]); continue; }
      if (!r) throw Object.assign(new Error("음성 인식 서버(Cloudflare)에 연결할 수 없습니다."), { relayDown: true });
      if (!data) throw Object.assign(new Error(`음성 인식 서버가 응답하지 않습니다 (${r.status}).`), { relayDown: true });
    }
    // Too many chunks per minute: wait and send again.
    if (r.status === 429 && data.code === "rate" && attempt < LISTEN_RETRY.tries) { await sleep(LISTEN_RETRY.waitMs); continue; }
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
// Long files (a whole film) must never be decoded in one go: the browser would
// hold the entire soundtrack at full quality (about 1.4 GB per hour) and the tab
// runs out of memory. MP4/MOV/M4A files are read a few MB at a time and decoded
// piece by piece (WebCodecs); only ~2 minutes of 16 kHz audio is kept at once.
// Other formats still need the one-shot decoder, so they are limited in length.
const ONE_SHOT_MAX_MIN = 30;
const PIECE = 4 * 1024 * 1024;

// Streaming version of resample(): keeps the leftover input between calls.
export class Resampler {
  constructor(fromRate, toRate = RATE) { this.ratio = fromRate / toRate; this.buf = new Float32Array(0); this.base = 0; this.n = 0; }
  push(x) {
    const buf = new Float32Array(this.buf.length + x.length);
    buf.set(this.buf); buf.set(x, this.buf.length);
    const out = new Float32Array(Math.ceil(buf.length / this.ratio) + 1);
    let k = 0;
    for (;;) {
      const a = Math.floor(this.n * this.ratio) - this.base, b = Math.floor((this.n + 1) * this.ratio) - this.base;
      if (b > buf.length) break;
      let sum = 0;
      for (let j = a; j < b; j++) sum += buf[j];
      out[k++] = b > a ? sum / (b - a) : buf[a] || 0;
      this.n++;
    }
    const drop = Math.floor(this.n * this.ratio) - this.base;
    this.buf = buf.slice(drop); this.base += drop;
    return out.subarray(0, k);
  }
}

// Streaming version of splitChunks(): collects 16 kHz audio and hands out
// chunks of up to `seconds`, cut at a quiet moment.
export class Chunker {
  constructor(seconds = 60, offset = 0) { this.max = seconds * RATE; this.parts = []; this.len = 0; this.offset = offset; }
  push(x) {
    if (x.length) { this.parts.push(x); this.len += x.length; }
    const out = [];
    while (this.len >= this.max) {
      const all = this.join();
      let end = quietCut(all.subarray(0, this.max));
      if (end <= 0) end = this.max;
      out.push({ offset: this.offset, samples: all.slice(0, end) });
      this.offset += end / RATE;
      const rest = all.slice(end);
      this.parts = rest.length ? [rest] : []; this.len = rest.length;
    }
    return out;
  }
  end() { return this.len ? [{ offset: this.offset, samples: this.join() }] : []; }
  join() {
    if (this.parts.length === 1) return this.parts[0];
    const all = new Float32Array(this.len);
    let o = 0;
    for (const p of this.parts) { all.set(p, o); o += p.length; }
    this.parts = [all];
    return all;
  }
}

export async function decodeFile(file) {
  if (file.size > 500 * 1024 * 1024) throw new Error("파일이 너무 큽니다 (최대 500MB).");
  const buf = await file.arrayBuffer();
  // Decoding in a 16 kHz context resamples for us.
  const ctx = new OfflineAudioContext(1, 1, RATE);
  let audio;
  try { audio = await ctx.decodeAudioData(buf); }
  catch { throw new Error("이 파일의 소리를 읽지 못했습니다. mp3, m4a, wav, mp4, webm 파일을 써 보세요."); }
  const at16 = (x) => (audio.sampleRate === RATE ? x : resample(x, audio.sampleRate));
  // Stereo: the centre (dialogue); otherwise mixed down to mono.
  if (audio.numberOfChannels === 2) return centerOf(at16(audio.getChannelData(0)), at16(audio.getChannelData(1)));
  const out = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const ch = audio.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += ch[i] / audio.numberOfChannels;
  }
  return at16(out);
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

// Length of a media file in seconds, read by the browser's player (no decoding).
function mediaDuration(file) {
  return new Promise((ok) => {
    const el = document.createElement("video");
    const url = URL.createObjectURL(file);
    const done = (d) => { URL.revokeObjectURL(url); el.removeAttribute("src"); ok(Number.isFinite(d) ? d : null); };
    el.preload = "metadata";
    el.onloadedmetadata = () => done(el.duration);
    el.onerror = () => done(null);
    el.src = url;
  });
}

// Reads the MP4 index (moov) and finds the first audio track the browser can decode.
// Returns null when the file isn't MP4 or its sound needs the one-shot decoder.
export async function openMp4Audio(file) {
  if (typeof AudioDecoder === "undefined") return null;
  const head = new Uint8Array(await file.slice(4, 8).arrayBuffer());
  if (String.fromCharCode(...head) !== "ftyp") return null;
  const { createFile, MP4BoxBuffer } = await import("./vendor/mp4box/mp4box.all.mjs");
  const mp4 = createFile(false); // index only: the media data itself is not kept
  let info = null, failed = false;
  mp4.onReady = (i) => { info = i; };
  mp4.onError = () => { failed = true; };
  let pos = 0;
  // Fragmented files list their samples all through the file, so read to the end.
  while (!failed && pos < file.size && (!info || info.isFragmented)) {
    const ab = await file.slice(pos, pos + PIECE).arrayBuffer();
    const next = mp4.appendBuffer(MP4BoxBuffer.fromArrayBuffer(ab, pos));
    pos = typeof next === "number" && next > pos ? next : pos + ab.byteLength;
  }
  if (!info || failed) return null;
  for (const t of info.audioTracks || []) {
    const trak = mp4.getTrackById(t.id);
    const entry = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0];
    let codec = t.codec;
    if (/^mp4a\.(6b|69)$/i.test(codec)) codec = "mp3";
    if (/^opus$/i.test(codec) || /^Opus$/.test(entry?.type)) codec = "opus";
    const config = { codec, sampleRate: t.audio?.sample_rate || entry?.getSampleRate?.(), numberOfChannels: t.audio?.channel_count || entry?.getChannelCount?.() };
    const dsi = entry?.esds?.esd?.findDescriptor?.(4)?.findDescriptor?.(5)?.data;
    if (dsi) config.description = new Uint8Array(dsi);
    let ok = false;
    try { ok = (await AudioDecoder.isConfigSupported(config)).supported; } catch { ok = false; }
    const samples = trak.samples || [];
    if (ok && samples.length) return { config, samples, duration: t.duration / t.timescale, shift: editShift(trak, t.timescale, mp4.moov?.mvhd?.timescale || 1000) };
  }
  return null;
}

// ------------------------------------------------------------- centre of a stereo mix
// Films put dialogue in the middle of a stereo mix (the same in both channels)
// and spread music and effects to the sides. Bin by bin of the spectrum, only
// what both channels share is kept (gain = similarity³), so wide music drops
// away while speech stays. Measured on speech under louder stereo music, the
// recognizers' errors went from about 66-70% to 9-22%; with speech louder, no
// worse. A mono mix (both channels the same) passes unchanged.
// Streaming: push() takes both channels at 16 kHz and returns the samples that
// are done (always the same total as went in, after end()).
export class CenterExtractor {
  constructor(size = 1024, power = 3) {
    this.size = size; this.hop = size / 4; this.power = power;
    this.win = Float32Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / size));
    this.L = new Float32Array(0); this.R = new Float32Array(0); this.inBase = 0; this.n = 0;
    this.acc = new Float64Array(0); this.nrm = new Float64Array(0); this.outBase = 0;
    this.s = -size + this.hop; // where the next frame starts (absolute sample)
    this.re1 = new Float64Array(size); this.im1 = new Float64Array(size); this.re2 = new Float64Array(size); this.im2 = new Float64Array(size);
  }
  push(L, R) {
    const join = (a, b) => { const o = new Float32Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
    this.L = join(this.L, L); this.R = join(this.R, R); this.n += L.length;
    this.frames(false);
    return this.take(Math.min(this.s, this.n));
  }
  end() { this.frames(true); return this.take(this.n); }
  frames(final) {
    const { size, hop, win, re1, im1, re2, im2 } = this;
    while (this.s + size <= this.n || (final && this.s < this.n)) {
      const s = this.s;
      for (let i = 0; i < size; i++) {
        const k = s + i - this.inBase, ok = s + i >= 0 && s + i < this.n;
        re1[i] = ok ? this.L[k] * win[i] : 0; re2[i] = ok ? this.R[k] * win[i] : 0; im1[i] = 0; im2[i] = 0;
      }
      fft(re1, im1); fft(re2, im2);
      for (let k = 0; k < size; k++) {
        const pl = re1[k] * re1[k] + im1[k] * im1[k], pr = re2[k] * re2[k] + im2[k] * im2[k];
        const c = pl + pr > 1e-12 ? Math.max(0, 2 * (re1[k] * re2[k] + im1[k] * im2[k]) / (pl + pr)) : 0;
        const g = c ** this.power / 2;
        re1[k] = g * (re1[k] + re2[k]); im1[k] = g * (im1[k] + im2[k]);
      }
      fft(re1, im1, true);
      this.grow(s + size);
      for (let i = 0; i < size; i++) {
        const k = s + i - this.outBase;
        if (k >= 0) { this.acc[k] += re1[i] * win[i]; this.nrm[k] += win[i] * win[i]; }
      }
      this.s += hop;
      // Input before the next frame is no longer needed.
      const drop = Math.max(0, this.s - this.inBase);
      if (drop > 8192) { this.L = this.L.slice(drop); this.R = this.R.slice(drop); this.inBase += drop; }
    }
  }
  grow(upTo) {
    const need = upTo - this.outBase;
    if (need <= this.acc.length) return;
    const acc = new Float64Array(Math.max(need, this.acc.length * 2)), nrm = new Float64Array(acc.length);
    acc.set(this.acc); nrm.set(this.nrm); this.acc = acc; this.nrm = nrm;
  }
  take(upTo) {
    const m = Math.max(0, upTo - this.outBase);
    const out = new Float32Array(m);
    for (let i = 0; i < m; i++) out[i] = this.nrm[i] > 1e-6 ? this.acc[i] / this.nrm[i] : 0;
    this.acc = this.acc.slice(m); this.nrm = this.nrm.slice(m); this.outBase += m;
    return out;
  }
}

export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (2 * Math.PI / len) * (inverse ? 1 : -1), wr = Math.cos(ang), wi = Math.sin(ang), half = len / 2;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

// Whole stereo signal at once (for files decoded in one go).
export function centerOf(L, R) {
  const c = new CenterExtractor();
  const a = c.push(L, R), b = c.end();
  const out = new Float32Array(a.length + b.length);
  out.set(a); out.set(b, a.length);
  return out;
}

// How much of each channel goes into the mono mix. Films in 5.1/7.1 keep the
// dialogue in the centre channel (Chrome gives the channels as L, R, C, LFE,
// surrounds...): take it with a little of the front pair, and leave out the bass
// and surround channels, where music and effects would bury the words.
export function mixWeights(channels) {
  if (channels >= 6) return Array.from({ length: channels }, (_, c) => (c === 2 ? 0.6 : c < 2 ? 0.2 : 0));
  return Array(channels).fill(1 / channels);
}

// Decodes the MP4 audio track a window of the file at a time and yields 16 kHz
// mono chunks of about a minute. Reading pauses while chunks wait to be sent.
// Where the track's time 0 sits on the film's timeline, from its edit list:
// players start the sound after any empty edit (a delay) and from the first
// edit's media time (skipping e.g. encoder priming). Without this the subtitles
// of some films would all be off by that much.
export function editShift(trak, trackScale, movieScale) {
  const entries = trak?.edts?.elst?.entries || [];
  let delay = 0;
  for (const e of entries) {
    if (e.media_time === -1) { delay += e.segment_duration / movieScale; continue; }
    return delay - e.media_time / trackScale;
  }
  return delay;
}

async function* mp4AudioChunks(file, { config, samples, shift = 0 }) {
  const ready = [];
  let resampler = null, resampler2 = null, center = null, chunker = null, error = null, wake = null;
  const decoder = new AudioDecoder({
    output: (data) => {
      try {
        const n = data.numberOfFrames, chs = data.numberOfChannels;
        if (!resampler) {
          resampler = new Resampler(data.sampleRate);
          chunker = new Chunker(60, Math.max(0, data.timestamp / 1e6 + shift));
          // Stereo: keep both channels to take the centre (dialogue) at 16 kHz.
          if (chs === 2) { resampler2 = new Resampler(data.sampleRate); center = new CenterExtractor(); }
        }
        if (center) {
          const L = new Float32Array(n), R = new Float32Array(n);
          data.copyTo(L, { planeIndex: 0, format: "f32-planar" });
          data.copyTo(R, { planeIndex: 1, format: "f32-planar" });
          ready.push(...chunker.push(center.push(resampler.push(L), resampler2.push(R))));
          return;
        }
        const mono = new Float32Array(n), tmp = new Float32Array(n);
        const weights = mixWeights(chs);
        for (let c = 0; c < chs; c++) {
          if (!weights[c]) continue;
          data.copyTo(tmp, { planeIndex: c, format: "f32-planar" });
          for (let i = 0; i < n; i++) mono[i] += tmp[i] * weights[c];
        }
        ready.push(...chunker.push(resampler.push(mono)));
      } catch (e) { error = e; } finally { data.close(); wake?.(); }
    },
    error: (e) => { error = e; wake?.(); },
  });
  decoder.configure(config);
  const waitDequeue = () => new Promise((ok) => { wake = ok; decoder.addEventListener("dequeue", ok, { once: true }); });
  let i = 0;
  while (i < samples.length) {
    while (ready.length) yield ready.shift();
    if (error) throw error;
    // One read covers every next sample within a few MB of the file.
    const from = samples[i].offset;
    let j = i;
    while (j < samples.length && samples[j].offset >= from && samples[j].offset + samples[j].size - from <= PIECE) j++;
    if (j === i) j = i + 1;
    const to = Math.max(...samples.slice(i, j).map((s) => s.offset + s.size));
    const bytes = new Uint8Array(await file.slice(from, to).arrayBuffer());
    for (; i < j; i++) {
      const s = samples[i];
      decoder.decode(new EncodedAudioChunk({
        type: "key", timestamp: Math.round(s.cts * 1e6 / s.timescale), duration: Math.round(s.duration * 1e6 / s.timescale),
        data: bytes.subarray(s.offset - from, s.offset - from + s.size),
      }));
    }
    while (decoder.decodeQueueSize > 64 && !error) await waitDequeue();
  }
  await decoder.flush();
  decoder.close();
  if (error) throw error;
  if (center) ready.push(...chunker.push(center.end()));
  if (chunker) ready.push(...chunker.end());
  while (ready.length) yield ready.shift();
}

// ------------------------------------------------------------- Matroska / WebM
// MKV (most downloaded films) and WebM are read like MP4: the file is walked a
// few MB at a time to list where each audio frame is, then only those bytes are
// decoded (WebCodecs). A whole film never has to fit in memory.
const EBML_ID = { EBML: 0x1A45DFA3, Segment: 0x18538067, Info: 0x1549A966, TimecodeScale: 0x2AD7B1, Duration: 0x4489,
  Tracks: 0x1654AE6B, TrackEntry: 0xAE, TrackNumber: 0xD7, TrackType: 0x83, CodecID: 0x86, CodecPrivate: 0x63A2,
  DefaultDuration: 0x23E383, Audio: 0xE1, SamplingFrequency: 0xB5, Channels: 0x9F, FlagDefault: 0x88,
  Cluster: 0x1F43B675, Timecode: 0xE7, SimpleBlock: 0xA3, BlockGroup: 0xA0, Block: 0xA1 };
// Elements that sit directly in the Segment: one of these ends a Cluster of unknown size.
const SEGMENT_CHILDREN = new Set([0x114D9B74, EBML_ID.Info, EBML_ID.Tracks, EBML_ID.Cluster, 0x1C53BB6B, 0x1941A469, 0x1043A770, 0x1254C367]);

// Reads bytes of a File at any position through a window of a few MB.
class FileWindow {
  constructor(file) { this.file = file; this.start = 0; this.bytes = new Uint8Array(0); }
  async at(pos, len) {
    if (pos < this.start || pos + len > this.start + this.bytes.length) {
      this.start = pos;
      this.bytes = new Uint8Array(await this.file.slice(pos, pos + Math.max(len, PIECE)).arrayBuffer());
    }
    return this.bytes.subarray(pos - this.start, pos - this.start + len);
  }
}

// EBML variable-length number at b[o]: { value, length, unknown } (unknown: all value bits set).
export function readVint(b, o, keepMarker = false) {
  const first = b[o];
  if (!first) return null;
  let len = 1;
  while (!(first & (0x80 >> (len - 1)))) len++;
  if (o + len > b.length) return null;
  let value = keepMarker ? first : first & (0xff >> len), all = (first & (0xff >> len)) === (0xff >> len);
  for (let i = 1; i < len; i++) { value = value * 256 + b[o + i]; if (b[o + i] !== 0xff) all = false; }
  return { value, length: len, unknown: !keepMarker && all };
}

async function readElement(w, pos, end) {
  if (pos + 2 > end) return null;
  const h = await w.at(pos, Math.min(12, end - pos));
  const id = readVint(h, 0, true);
  if (!id || id.length > 4) return null;
  const size = readVint(h, id.length);
  if (!size) return null;
  const data = pos + id.length + size.length;
  return { id: id.value, data, end: size.unknown ? Infinity : data + size.value, unknown: size.unknown };
}

const uint = (b) => b.reduce((n, x) => n * 256 + x, 0);
const float = (b) => (b.length === 4 ? new DataView(b.buffer, b.byteOffset, 4).getFloat32(0) : new DataView(b.buffer, b.byteOffset, 8).getFloat64(0));

// Frames of one (Simple)Block: [{ offset, size }] in the file, after any lacing.
// head: the block's first bytes (track number, time, flags, lacing sizes).
export function blockFrames(head, blockStart, blockSize) {
  const track = readVint(head, 0);
  let o = track.length;
  const time = (head[o] << 24 >> 16) | head[o + 1]; // signed 16-bit
  const flags = head[o + 2];
  o += 3;
  const lacing = (flags >> 1) & 3;
  if (!lacing) return { track: track.value, time, frames: [{ offset: blockStart + o, size: blockSize - o }] };
  const count = head[o++] + 1, sizes = [];
  if (lacing === 1) { // Xiph
    for (let i = 0; i < count - 1; i++) { let n = 0, x; do { x = head[o++]; n += x; } while (x === 255); sizes.push(n); }
  } else if (lacing === 3) { // EBML
    const first = readVint(head, o); o += first.length; sizes.push(first.value);
    for (let i = 1; i < count - 1; i++) {
      const d = readVint(head, o); o += d.length;
      sizes.push(sizes[i - 1] + d.value - (2 ** (7 * d.length - 1) - 1)); // signed difference
    }
  } else { // fixed
    const each = (blockSize - o) / count;
    for (let i = 0; i < count - 1; i++) sizes.push(each);
  }
  sizes.push(blockSize - o - sizes.reduce((a, b) => a + b, 0));
  const frames = [];
  let at = blockStart + o;
  for (const size of sizes) { frames.push({ offset: at, size }); at += size; }
  return { track: track.value, time, frames };
}

function mkvCodec(id, priv) {
  if (/^A_AAC/.test(id)) {
    const config = { codec: "mp4a.40.2" };
    if (priv?.length) { config.description = priv; config.codec = `mp4a.40.${priv[0] >> 3 || 2}`; }
    return config;
  }
  if (id === "A_OPUS") return { codec: "opus", ...(priv?.length ? { description: priv } : {}) };
  if (id === "A_VORBIS") return { codec: "vorbis", description: priv };
  if (id === "A_FLAC") return { codec: "flac", description: priv };
  if (id === "A_MPEG/L3" || id === "A_MPEG/L2") return { codec: "mp3" };
  if (id === "A_AC3") return { codec: "ac-3" };
  if (id === "A_EAC3") return { codec: "ec-3" };
  return null;
}

// { config, samples, duration, shift } like openMp4Audio, or null (not MKV/WebM).
// Throws a readable error for an MKV whose sound this browser can't decode.
export async function openMkvAudio(file) {
  if (typeof AudioDecoder === "undefined") return null;
  const w = new FileWindow(file);
  const magic = await w.at(0, 4);
  if (uint(magic) !== EBML_ID.EBML) return null;
  const ebml = await readElement(w, 0, file.size);
  const seg = ebml && await readElement(w, ebml.end, file.size);
  if (!seg || seg.id !== EBML_ID.Segment) return null;
  const segEnd = Math.min(seg.end, file.size);
  let scale = 1e6, durationTicks = 0, track = null, tried = [];
  const samples = [];
  for (let pos = seg.data; pos < segEnd;) {
    const el = await readElement(w, pos, segEnd);
    if (!el) break;
    if (el.id === EBML_ID.Info) {
      for (let p = el.data; p < el.end;) {
        const c = await readElement(w, p, el.end); if (!c) break;
        const b = await w.at(c.data, c.end - c.data);
        if (c.id === EBML_ID.TimecodeScale) scale = uint(b);
        if (c.id === EBML_ID.Duration) durationTicks = float(b);
        p = c.end;
      }
    } else if (el.id === EBML_ID.Tracks) {
      const audio = [];
      for (let p = el.data; p < el.end;) {
        const t = await readElement(w, p, el.end); if (!t) break;
        if (t.id === EBML_ID.TrackEntry) {
          const info = { def: 1 };
          for (let q = t.data; q < t.end;) {
            const c = await readElement(w, q, t.end); if (!c) break;
            const b = await w.at(c.data, c.end - c.data);
            if (c.id === EBML_ID.TrackNumber) info.number = uint(b);
            if (c.id === EBML_ID.TrackType) info.type = uint(b);
            if (c.id === EBML_ID.CodecID) info.codecId = String.fromCharCode(...b).replace(/\0+$/, "");
            if (c.id === EBML_ID.CodecPrivate) info.priv = b.slice();
            if (c.id === EBML_ID.DefaultDuration) info.frameNs = uint(b);
            if (c.id === EBML_ID.FlagDefault) info.def = uint(b);
            if (c.id === EBML_ID.Audio) {
              for (let r = c.data; r < c.end;) {
                const a = await readElement(w, r, c.end); if (!a) break;
                const ab = await w.at(a.data, a.end - a.data);
                if (a.id === EBML_ID.SamplingFrequency) info.rate = float(ab);
                if (a.id === EBML_ID.Channels) info.channels = uint(ab);
                r = a.end;
              }
            }
            q = c.end;
          }
          if (info.type === 2) audio.push(info);
        }
        p = t.end;
      }
      // The default audio track first, then the others in order; the first this browser decodes is used.
      for (const t of audio.sort((a, b) => b.def - a.def)) {
        const config = mkvCodec(t.codecId, t.priv);
        tried.push(t.codecId);
        if (!config) continue;
        Object.assign(config, { sampleRate: Math.round(t.rate || 48000), numberOfChannels: t.channels || 2 });
        let ok = false;
        try { ok = (await AudioDecoder.isConfigSupported(config)).supported; } catch { ok = false; }
        if (ok) { track = { ...t, config }; break; }
      }
      if (!track) {
        throw new Error(`이 MKV 파일의 소리 형식(${tried.join(", ") || "알 수 없음"})은 브라우저가 풀지 못합니다. 소리를 AAC로 바꾼 MP4나 MKV로 변환해서 올려 주세요.`);
      }
    } else if (el.id === EBML_ID.Cluster) {
      if (!track) return null;
      let clusterTime = 0, p = el.data;
      const end = Math.min(el.end, segEnd);
      while (p < end) {
        const c = await readElement(w, p, segEnd);
        if (!c) { p = end; break; }
        // A cluster of unknown size (files recorded live) ends where the next one starts.
        if (el.unknown && SEGMENT_CHILDREN.has(c.id)) break;
        if (c.id === EBML_ID.Timecode) clusterTime = uint(await w.at(c.data, c.end - c.data));
        let block = c.id === EBML_ID.SimpleBlock ? c : null;
        if (c.id === EBML_ID.BlockGroup) {
          for (let q = c.data; q < c.end;) { const g = await readElement(w, q, c.end); if (!g) break; if (g.id === EBML_ID.Block) block = g; q = g.end; }
        }
        if (block) {
          const head = await w.at(block.data, Math.min(block.end - block.data, 4096));
          if (readVint(head, 0)?.value === track.number) {
            const { time, frames } = blockFrames(head, block.data, block.end - block.data);
            const step = (track.frameNs || 0) / scale;
            frames.forEach((f, k) => samples.push({ offset: f.offset, size: f.size, cts: clusterTime + time + k * step, duration: step, timescale: 1e9 / scale }));
          }
        }
        p = Math.min(c.end, segEnd);
      }
      pos = el.unknown ? p : end;
      continue;
    }
    if (!Number.isFinite(el.end)) break;
    pos = el.end;
  }
  if (!track || !samples.length) return null;
  const duration = durationTicks ? durationTicks * scale / 1e9 : (samples.at(-1).cts / samples.at(-1).timescale);
  return { config: track.config, samples, duration, shift: 0 };
}

// { duration (seconds or null), chunks: async iterable of {offset, samples} }
export async function fileAudioChunks(file) {
  const mp4 = await openMp4Audio(file).catch(() => null);
  if (mp4) return { duration: mp4.duration || (await mediaDuration(file)), chunks: mp4AudioChunks(file, mp4) };
  // MKV / WebM: read a piece at a time the same way (its sound decoded by WebCodecs).
  const mkv = await openMkvAudio(file);
  if (mkv) return { duration: mkv.duration || (await mediaDuration(file)), chunks: mp4AudioChunks(file, mkv) };
  const duration = await mediaDuration(file);
  if (duration && duration > ONE_SHOT_MAX_MIN * 60) {
    throw new Error(`이 형식의 파일은 한 번에 통째로 풀어야 해서, ${ONE_SHOT_MAX_MIN}분이 넘으면 브라우저 메모리가 모자랍니다. 긴 영상은 MP4·MKV(또는 M4A) 파일로 올리거나 ${ONE_SHOT_MAX_MIN}분 이하로 나눠 주세요.`);
  }
  const samples = await decodeFile(file);
  return { duration: samples.length / RATE, chunks: splitChunks(samples) };
}

// Recognizes and translates the whole file. A piece that keeps failing is
// skipped (listed in `failed`) instead of stopping a two-hour film halfway.
// opts.resume: an earlier, unfinished result for the same file: pieces it already
// has are not sent again. onPartial(result) gets the result so far after each piece.
// A file name as a title: without the extension, brackets of tags and dots/underscores.
export function titleFromFileName(name) {
  return String(name || "").replace(/\.[^.]+$/, "").replace(/\[[^\]]*\]/g, " ").replace(/[._]+/g, " ")
    .replace(/\b(1080p|720p|2160p|4k|x26[45]|h26[45]|bluray|web-?dl|hdrip|aac|ac3|dts)\b/gi, " ").replace(/\s+/g, " ").trim();
}

export async function transcribeFile(relayBase, file, { v, target, resume = null, source = "", title = titleFromFileName(file.name) }, onProgress, onPartial) {
  const { duration, chunks } = await fileAudioChunks(file);
  const it = chunks[Symbol.asyncIterator] ? chunks[Symbol.asyncIterator]() : chunks[Symbol.iterator]();
  const expected = Math.max(1, Math.ceil((duration || 60) / 60));
  const key = (offset) => offset.toFixed(2);
  const doneBefore = new Set(resume?.done || []);
  const kept = resume?.segments || []; // lines of the pieces done before
  const heard = [];
  const results = [], failed = [];
  const vote = new LanguageVote(source);
  if (!source && resume?.source_lang) for (let i = 0; i < 3; i++) vote.add({ language: resume.source_lang, segments: [1] });
  let next = 0, done = 0, notice = "", engine = resume?.engine || "none", fatal = null, exhausted = false;
  const snapshot = (finished) => ({
    video_id: v, source_lang: vote.best || null, source_choice: source || "auto", target_lang: target, engine, from: "audio", made: AUDIO_RESULT_VERSION,
    segments: [...kept, ...heard.flat()].sort((a, b) => a.start - b.start),
    notice: failed.length
      ? `${failed.length}개 구간(${failed.slice(0, 5).map((s) => formatClock(s)).join(", ")}${failed.length > 5 ? " 등" : ""})은 서버 오류로 인식하지 못했습니다. 같은 파일로 다시 누르면 그 구간만 다시 합니다.`
      : notice,
    done: [...doneBefore, ...results.filter((r) => r && !r.skipped).map((r) => r.at)],
    complete: finished && exhausted && !fatal && !failed.length,
  });
  const work = async () => {
    while (!fatal) {
      const i = next++;
      const { value: chunk, done: end } = await it.next();
      if (end) { exhausted = true; return; }
      const at = key(chunk.offset);
      if (doneBefore.has(at)) {
        results[i] = { at, skipped: true, segments: kept.filter((s) => s.start >= chunk.offset && s.start < chunk.offset + chunk.samples.length / RATE) };
        onProgress?.(++done, Math.max(expected, done));
        continue;
      }
      // Earlier piece's last lines (if already done) keep names and tone consistent.
      const context = (results[i - 1]?.segments || []).slice(-6).map((s) => s.text);
      try {
        const r = await listenChunk(relayBase, { v, target, offset: chunk.offset, samples: chunk.samples, context, lang: vote.lang, quality: "file", title });
        r.segments = refineTimes(r.segments, chunk.samples, chunk.offset); // start and end each subtitle with the voice
        vote.add(r);
        // Stretches with sound but no subtitle (singing under music, usually): listen to each again on its own.
        for (const g of songGaps(r.segments, chunk.samples, chunk.offset)) {
          const a = Math.round((g.from - chunk.offset) * RATE), b = Math.round((g.to - chunk.offset) * RATE);
          const part = chunk.samples.subarray(a, b);
          const before = r.segments.filter((s) => s.start < g.from).slice(-6).map((s) => s.text);
          try {
            const sung = await listenChunk(relayBase, { v, target, offset: g.from, samples: part, context: before, lang: vote.lang || vote.best, quality: "song", title });
            const fit = refineTimes(sung.segments, part, g.from)
              .filter((s) => s.start >= g.from - 0.1 && s.start < g.to && !r.segments.some((o) => s.start < o.start + o.duration && o.start < s.start + s.duration));
            r.segments = [...r.segments, ...fit].sort((x, y) => x.start - y.start);
          } catch (e) {
            // A failed re-listen only loses what it might have added (out of today's
            // allowance: the next piece stops the work, this one is kept).
            if (e.code === "daily" || e.code === "no_ai") break;
          }
        }
        if (r.notice) notice = r.notice;
        if (r.engine && r.engine !== "none") engine = r.engine;
        results[i] = { at, segments: r.segments };
        heard.push(r.segments);
      } catch (e) {
        // Out of today's allowance, or the site has no speech recognition: stop, keep what we have.
        if (e.code === "daily" || e.code === "no_ai") { fatal = e; return; }
        failed.push(chunk.offset);
      }
      onProgress?.(++done, Math.max(expected, done));
      onPartial?.(snapshot(false));
    }
  };
  await Promise.all([work(), work()]);
  const result = snapshot(true);
  if (fatal) throw Object.assign(fatal, { partial: result });
  if (!result.segments.length) {
    throw Object.assign(new Error(failed.length ? `음성 인식 서버 오류로 인식하지 못했습니다. 잠시 뒤 다시 눌러 주세요.` : "파일에서 말소리를 찾지 못했습니다."), { partial: result });
  }
  return result;
}

function formatClock(sec) {
  const s = Math.floor(sec), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${m}:${String(s % 60).padStart(2, "0")}`;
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
    this.context = []; this.vote = new LanguageVote(this.o.source || ""); this.queue = Promise.resolve(); this.pending = 0;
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
        const r = await listenChunk(this.o.relayBase, { v: this.o.v, target: this.o.target, offset, samples, context: this.context, lang: this.vote.lang, title: this.o.title?.() || "" });
        r.segments = refineTimes(r.segments, samples, offset);
        this.vote.add(r);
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
