// Cuts a 16-bit PCM WAV into pieces of about `maxSec` seconds, each ending at
// the quietest moment near its end, so no word is cut in half. Whisper (turbo)
// given 30 s or more of dense talk sometimes writes down only its last second or
// two; given about 10 s it hears nearly all of it.

const tag = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

// { rate, channels, dataStart, dataLen } or null.
export function parseWav(bytes) {
  if (bytes.length < 44 || tag(bytes, 0) !== "RIFF" || tag(bytes, 8) !== "WAVE") return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let o = 12, rate = 0, channels = 0, bits = 0;
  while (o + 8 <= bytes.length) {
    const id = tag(bytes, o), len = dv.getUint32(o + 4, true);
    if (id === "fmt ") { channels = dv.getUint16(o + 10, true); rate = dv.getUint32(o + 12, true); bits = dv.getUint16(o + 22, true); }
    if (id === "data") return bits === 16 && rate && channels ? { rate, channels, dataStart: o + 8, dataLen: Math.min(len, bytes.length - o - 8) & ~1 } : null;
    o += 8 + len + (len % 2);
  }
  return null;
}

function wavFile(pcmBytes, rate, channels) {
  const out = new Uint8Array(44 + pcmBytes.length);
  const dv = new DataView(out.buffer);
  const str = (o, s) => { for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i); };
  str(0, "RIFF"); dv.setUint32(4, 36 + pcmBytes.length, true); str(8, "WAVE");
  str(12, "fmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, channels, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * channels * 2, true); dv.setUint16(32, channels * 2, true); dv.setUint16(34, 16, true);
  str(36, "data"); dv.setUint32(40, pcmBytes.length, true);
  out.set(pcmBytes, 44);
  return out;
}

// Returns [{ start (seconds), bytes (a WAV) }]. A file not longer than maxSec + 3 s stays whole.
export function splitWav(bytes, maxSec = 10, searchSec = 3) {
  const w = parseWav(bytes);
  if (!w) return [{ start: 0, bytes }];
  const frame = w.channels * 2, n = Math.floor(w.dataLen / frame);
  const dv = new DataView(bytes.buffer, bytes.byteOffset + w.dataStart, n * frame);
  const at = (i) => dv.getInt16(i * frame, true); // first channel is enough to find a pause
  const win = Math.round(w.rate / 10), step = Math.round(win / 2);
  const cuts = [0];
  for (let s = 0; n - s > (maxSec + searchSec) * w.rate;) {
    const target = s + maxSec * w.rate, from = target - searchSec * w.rate;
    let best = target, bestE = Infinity;
    for (let a = from; a + win <= target; a += step) {
      let e = 0;
      for (let i = a; i < a + win; i += 4) { const x = at(i); e += x * x; }
      if (e < bestE) { bestE = e; best = a + Math.round(win / 2); }
    }
    cuts.push(best);
    s = best;
  }
  cuts.push(n);
  const pcm = bytes.subarray(w.dataStart, w.dataStart + n * frame);
  const out = [];
  for (let k = 0; k + 1 < cuts.length; k++) {
    out.push({ start: cuts[k] / w.rate, bytes: wavFile(pcm.subarray(cuts[k] * frame, cuts[k + 1] * frame), w.rate, w.channels) });
  }
  return out;
}

export function bytesToBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
