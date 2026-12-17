// Makes a browser-recorded MP4 seekable.
//
// MediaRecorder writes "fragmented" MP4: an empty index (moov) followed by small
// moof+mdat pieces, with no total length and no table of where each moment is.
// Browsers cope, but desktop players (Windows Media Player, many TVs) show no
// length and can't jump around. This rewrites the file as a regular MP4: one
// full index (moov, with every sample's time and position) in front, then the
// media data. Nothing is re-encoded: the samples are copied as they are, a few
// MB at a time, so even a two-hour film needs little memory.

const PIECE = 4 * 1024 * 1024;

// ------------------------------------------------------------- reading boxes
function readHead(bytes, o) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let size = dv.getUint32(o), hdr = 8;
  const type = String.fromCharCode(bytes[o + 4], bytes[o + 5], bytes[o + 6], bytes[o + 7]);
  if (size === 1) { size = Number(dv.getBigUint64(o + 8)); hdr = 16; }
  return { type, size, hdr };
}

// Child boxes of bytes[start, end).
function children(bytes, start = 0, end = bytes.length) {
  const out = [];
  for (let o = start; o + 8 <= end;) {
    const { type, size, hdr } = readHead(bytes, o);
    const len = size || end - o;
    if (len < 8 || o + len > end) break;
    out.push({ type, start: o, size: len, hdr, bytes: bytes.subarray(o, o + len) });
    o += len;
  }
  return out;
}
const child = (bytes, box, type, extra = 0) => children(bytes, box.start + box.hdr + extra, box.start + box.size).find((b) => b.type === type);

// Top-level boxes of the file, reading only their headers.
async function topBoxes(file) {
  const out = [];
  for (let o = 0; o + 8 <= file.size;) {
    const head = new Uint8Array(await file.slice(o, o + 16).arrayBuffer());
    const { type, size, hdr } = readHead(head, 0);
    const len = size || file.size - o;
    if (len < 8) break;
    out.push({ type, start: o, size: len, hdr });
    o += len;
  }
  return out;
}

// Whether a file is an MP4 that needs fixing (fragmented: has moof boxes).
export async function needsRemux(file) {
  try {
    let moov = false;
    for (let o = 0, n = 0; o + 8 <= file.size && n < 50; n++) {
      const { type, size } = readHead(new Uint8Array(await file.slice(o, o + 16).arrayBuffer()), 0);
      if (type === "moov") moov = true;
      if (type === "moof") return moov;
      if (size < 8) return false;
      o += size;
    }
  } catch { /* not an MP4 */ }
  return false;
}

// Every sample of every track, with its position in the file (mp4box reads the moofs).
async function readSamples(file) {
  const { createFile, MP4BoxBuffer } = await import("./vendor/mp4box/mp4box.all.mjs");
  const mp4 = createFile(false); // the media data itself is not kept
  let info = null;
  mp4.onReady = (i) => { info = i; };
  for (let pos = 0; pos < file.size;) {
    const ab = await file.slice(pos, pos + PIECE).arrayBuffer();
    const next = mp4.appendBuffer(MP4BoxBuffer.fromArrayBuffer(ab, pos));
    pos = typeof next === "number" && next > pos ? next : pos + ab.byteLength;
  }
  mp4.flush();
  if (!info) throw new Error("MP4 파일을 읽지 못했습니다.");
  const samples = new Map();
  for (const t of info.tracks) samples.set(t.id, mp4.getTrackById(t.id)?.samples || []);
  return samples;
}

// ------------------------------------------------------------- writing boxes
const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0); return b; };
const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n)); return b; };
const str = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const box = (type, ...parts) => { const body = concat(parts); return concat([u32(8 + body.length), str(type), body]); };
const fullBox = (type, version, flags, ...parts) => box(type, new Uint8Array([version, flags >> 16 & 255, flags >> 8 & 255, flags & 255]), ...parts);
// One table: entry count, then the entries (each a list of numbers written as 32-bit).
function table(type, version, rows, width) {
  const body = new Uint8Array(4 + rows.length * width * 4);
  const dv = new DataView(body.buffer);
  dv.setUint32(0, rows.length);
  rows.forEach((r, i) => r.forEach((v, j) => (version === 1 ? dv.setInt32 : dv.setUint32).call(dv, 4 + (i * width + j) * 4, v)));
  return fullBox(type, version, 0, body);
}

// Copies a header box (mvhd, tkhd, mdhd) with its duration field set.
function withDuration(b, duration, durationAt) {
  const out = b.bytes.slice();
  const dv = new DataView(out.buffer);
  const v1 = out[b.hdr] === 1;
  const at = b.hdr + (v1 ? durationAt.v1 : durationAt.v0);
  if (v1) dv.setBigUint64(at, BigInt(Math.round(duration)));
  else dv.setUint32(at, Math.min(0xffffffff, Math.round(duration)));
  return out;
}
// A track header marked enabled and in the movie: some players (Windows) skip a track without these flags.
const enabled = (tkhd, hdr) => { tkhd[hdr + 3] |= 0x03; return tkhd; };
const timescaleOf = (b) => new DataView(b.bytes.buffer, b.bytes.byteOffset).getUint32(b.hdr + (b.bytes[b.hdr] === 1 ? 20 : 12));
const MVHD = { v0: 16, v1: 24 }, TKHD = { v0: 20, v1: 28 }, MDHD = { v0: 16, v1: 24 };

function runs(values) {
  const out = [];
  for (const v of values) { const last = out[out.length - 1]; if (last && last[1] === v) last[0]++; else out.push([1, v]); }
  return out;
}

// stbl for one track. offsets: where each of its chunks starts in the new file.
function sampleTable(stsd, samples, chunks, offsets, isVideo) {
  const parts = [stsd.bytes, table("stts", 0, runs(samples.map((s) => s.duration)), 2)];
  const comp = samples.map((s) => s.cts - s.dts);
  if (comp.some((c) => c !== 0)) parts.push(table("ctts", comp.some((c) => c < 0) ? 1 : 0, runs(comp), 2));
  if (isVideo && samples.some((s) => !s.is_sync)) {
    parts.push(table("stss", 0, samples.flatMap((s, i) => (s.is_sync ? [[i + 1]] : [])), 1));
  }
  const stsc = [];
  chunks.forEach((c, i) => { const n = c.to - c.from; if (!stsc.length || stsc[stsc.length - 1][1] !== n) stsc.push([i + 1, n, 1]); });
  parts.push(table("stsc", 0, stsc, 3));
  const stsz = new Uint8Array(8 + samples.length * 4);
  const dz = new DataView(stsz.buffer);
  dz.setUint32(4, samples.length);
  samples.forEach((s, i) => dz.setUint32(8 + i * 4, s.size));
  parts.push(fullBox("stsz", 0, 0, stsz));
  const co64 = new Uint8Array(4 + offsets.length * 8);
  const dc = new DataView(co64.buffer);
  dc.setUint32(0, offsets.length);
  offsets.forEach((o, i) => dc.setBigUint64(4 + i * 8, BigInt(o)));
  parts.push(fullBox("co64", 0, 0, co64));
  return box("stbl", ...parts);
}

// ------------------------------------------------------------- remux
// out: { write(Uint8Array) } (e.g. a FileSystemWritableFileStream). Returns bytes written.
export async function remuxToSeekable(file, out, onProgress) {
  const top = await topBoxes(file);
  const moovHead = top.find((b) => b.type === "moov");
  if (!moovHead) throw new Error("MP4 파일이 아닙니다.");
  const moov = new Uint8Array(await file.slice(moovHead.start, moovHead.start + moovHead.size).arrayBuffer());
  const moovBox = { start: 0, size: moov.length, hdr: moovHead.hdr };
  const mvhd = child(moov, moovBox, "mvhd");
  const movieScale = timescaleOf(mvhd);
  const all = await readSamples(file);

  // Each track: its header boxes from the old index and its samples, cut into chunks of about a second.
  const tracks = [];
  for (const trak of children(moov, moovBox.start + moovBox.hdr, moov.length).filter((b) => b.type === "trak")) {
    const tkhd = child(moov, trak, "tkhd");
    const id = new DataView(tkhd.bytes.buffer, tkhd.bytes.byteOffset).getUint32(tkhd.hdr + (tkhd.bytes[tkhd.hdr] === 1 ? 20 : 12));
    const samples = all.get(id) || [];
    if (!samples.length) continue;
    const mdia = child(moov, trak, "mdia"), mdhd = child(moov, mdia, "mdhd"), hdlr = child(moov, mdia, "hdlr");
    const minf = child(moov, mdia, "minf"), stbl = child(moov, minf, "stbl");
    const media = children(moov, minf.start + minf.hdr, minf.start + minf.size).filter((b) => ["vmhd", "smhd", "nmhd", "sthd", "dinf"].includes(b.type));
    const scale = timescaleOf(mdhd);
    const last = samples[samples.length - 1];
    const duration = last.dts + last.duration - samples[0].dts;
    const chunks = [];
    for (let i = 0; i < samples.length;) {
      let j = i, bytes = 0;
      while (j < samples.length && (samples[j].dts - samples[i].dts) < scale && bytes + samples[j].size <= PIECE) bytes += samples[j++].size;
      if (j === i) bytes = samples[j++].size;
      chunks.push({ from: i, to: j, bytes, time: samples[i].dts / scale });
      i = j;
    }
    const isVideo = new TextDecoder().decode(hdlr.bytes.subarray(hdlr.hdr + 8, hdlr.hdr + 12)) === "vide";
    tracks.push({ tkhd, mdhd, hdlr, media, stsd: child(moov, stbl, "stsd"), samples, chunks, scale, duration, isVideo });
  }
  if (!tracks.length) throw new Error("영상에 담긴 내용이 없습니다.");

  // Chunks of all tracks in time order, so sound and picture sit next to each other.
  const order = tracks.flatMap((t, k) => t.chunks.map((c, n) => ({ k, n, c }))).sort((a, b) => a.c.time - b.c.time || a.k - b.k);
  const movieDuration = Math.max(...tracks.map((t) => (t.duration / t.scale) * movieScale));
  const buildMoov = (offsets) => box("moov",
    withDuration(mvhd, movieDuration, MVHD),
    ...tracks.map((t, k) => box("trak",
      enabled(withDuration(t.tkhd, (t.duration / t.scale) * movieScale, TKHD), t.tkhd.hdr),
      box("mdia", withDuration(t.mdhd, t.duration, MDHD), t.hdlr.bytes,
        box("minf", ...t.media.map((b) => b.bytes), sampleTable(t.stsd, t.samples, t.chunks, offsets[k], t.isVideo))))));
  const ftyp = box("ftyp", str("isom"), u32(0x200), str("isomiso2avc1mp41"));
  const zero = tracks.map((t) => t.chunks.map(() => 0));
  const moovLen = buildMoov(zero).length; // offsets don't change its size (64-bit each)
  const total = tracks.reduce((n, t) => n + t.chunks.reduce((m, c) => m + c.bytes, 0), 0);
  const offsets = tracks.map((t) => t.chunks.map(() => 0));
  let at = ftyp.length + moovLen + 16;
  for (const { k, n, c } of order) { offsets[k][n] = at; at += c.bytes; }

  let buffered = [], bufLen = 0, written = 0, copied = 0;
  const flush = async () => { if (bufLen) { await out.write(concat(buffered)); written += bufLen; buffered = []; bufLen = 0; } };
  const put = async (b) => { buffered.push(b); bufLen += b.length; if (bufLen >= PIECE) await flush(); };
  await put(ftyp);
  await put(buildMoov(offsets));
  await put(concat([u32(1), str("mdat"), u64(16 + total)]));
  for (const { k, c } of order) {
    const s = tracks[k].samples.slice(c.from, c.to);
    const from = Math.min(...s.map((x) => x.offset)), to = Math.max(...s.map((x) => x.offset + x.size));
    if (to - from <= 2 * PIECE) {
      const span = new Uint8Array(await file.slice(from, to).arrayBuffer());
      for (const x of s) await put(span.slice(x.offset - from, x.offset - from + x.size));
    } else {
      for (const x of s) await put(new Uint8Array(await file.slice(x.offset, x.offset + x.size).arrayBuffer()));
    }
    copied += c.bytes;
    onProgress?.(copied / total);
  }
  await flush();
  return written;
}
