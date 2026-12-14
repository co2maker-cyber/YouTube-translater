import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { needsRemux, remuxToSeekable } from "../../assets/remux.js";
import { createFile, MP4BoxBuffer } from "../../assets/vendor/mp4box/mp4box.all.mjs";

// A 6-second clip recorded by Chrome's MediaRecorder (fragmented MP4, VP9 + Opus).
const recorded = new Blob([readFileSync(new URL("../fixtures/recorded-fragmented.mp4", import.meta.url))]);

function topTypes(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), out = [];
  for (let o = 0; o + 8 <= bytes.length;) {
    let size = dv.getUint32(o); const type = new TextDecoder().decode(bytes.subarray(o + 4, o + 8));
    if (size === 1) size = Number(dv.getBigUint64(o + 8));
    out.push(type); o += size;
  }
  return out;
}
function samplesOf(bytes) {
  const mp4 = createFile(); let info;
  mp4.onReady = (i) => { info = i; };
  mp4.appendBuffer(MP4BoxBuffer.fromArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), 0));
  mp4.flush();
  return { info, samples: info.tracks.map((t) => mp4.getTrackById(t.id).samples) };
}

test("recorded MP4 becomes a regular, seekable MP4 with every sample kept", async () => {
  assert.equal(await needsRemux(recorded), true);
  const parts = [];
  const written = await remuxToSeekable(recorded, { write: async (d) => parts.push(d) });
  const out = new Uint8Array(await new Blob(parts).arrayBuffer());
  assert.equal(out.length, written);
  assert.deepEqual(topTypes(out), ["ftyp", "moov", "mdat"]);
  assert.equal(await needsRemux(new Blob([out])), false, "nothing left to fix");

  const before = samplesOf(new Uint8Array(await recorded.arrayBuffer()));
  const after = samplesOf(out);
  assert.equal(after.info.isFragmented, false);
  assert.ok(after.info.duration / after.info.timescale > 5.9, "the length is written in the index");
  after.samples.forEach((list, k) => {
    assert.deepEqual(list.map((s) => [s.size, s.dts, s.cts, s.is_sync]), before.samples[k].map((s) => [s.size, s.dts, s.cts, s.is_sync]));
  });
  // Same bytes for a sample in the middle of the video track.
  const src = new Uint8Array(await recorded.arrayBuffer());
  const a = before.samples[0][90], b = after.samples[0][90];
  assert.deepEqual(out.subarray(b.offset, b.offset + b.size), src.subarray(a.offset, a.offset + a.size));
});
