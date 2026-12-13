import { test } from "node:test";
import assert from "node:assert/strict";
import { resample, encodeWav, quietCut, splitChunks, listenChunk, bytesToBase64, LISTEN_RETRY, RATE } from "../../assets/listen.js";
LISTEN_RETRY.waitMs = 1;

const tone = (sec, rate = RATE, amp = 0.5) => Float32Array.from({ length: Math.round(sec * rate) }, (_, i) => amp * Math.sin(i / 5));

test("resample and WAV encoding", () => {
  const out = resample(tone(1, 48000), 48000);
  assert.equal(out.length, RATE);
  const wav = encodeWav(out);
  assert.equal(wav.length, 44 + RATE * 2);
  assert.equal(String.fromCharCode(...wav.subarray(0, 4)), "RIFF");
  const dv = new DataView(wav.buffer);
  assert.equal(dv.getUint32(24, true), RATE);
  assert.equal(bytesToBase64(new Uint8Array([104, 105])), "aGk=");
});

test("chunks end at quiet moments", () => {
  // 10 s of sound with a silent gap at 8.5–8.8 s.
  const s = tone(10);
  s.fill(0, Math.round(8.5 * RATE), Math.round(8.8 * RATE));
  const cut = quietCut(s.subarray(0, 9 * RATE));
  assert.ok(cut > 8.5 * RATE && cut < 8.8 * RATE, `cut at ${cut / RATE}s`);
  const long = tone(130);
  const chunks = splitChunks(long, 60);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].offset, 0);
  assert.equal(chunks.reduce((n, c) => n + c.samples.length, 0), long.length);
});

test("listenChunk sends WAV, retries when rate limited, machine-translates without AI", async () => {
  const sent = [];
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    url = String(url);
    if (url.startsWith("https://translate.googleapis.com/")) {
      const q = new URL(url).searchParams.get("q");
      return Response.json([[[q.split("\n").map((l) => "G:" + l).join("\n"), q]], null, "en"]);
    }
    calls++;
    sent.push(JSON.parse(init.body));
    if (calls === 1) return Response.json({ error: "too many", code: "rate" }, { status: 429 });
    return Response.json({ language: "en", engine: null, segments: [{ start: 10, duration: 2, text: "hello there", translation: "" }] });
  };
  const r = await listenChunk("https://w.dev/", { v: "dQw4w9WgXcQ", target: "ko", offset: 10, samples: tone(2), context: ["before"] });
  assert.equal(calls, 2);
  assert.equal(sent[0].offset, 10);
  assert.deepEqual(sent[0].context, ["before"]);
  assert.ok(sent[0].audio.startsWith("UklGR")); // base64 of "RIFF"
  assert.equal(r.engine, "google");
  assert.equal(r.segments[0].translation, "G:hello there");
});
