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

test("streaming resampler and chunker match the one-shot versions", async () => {
  const { Resampler, Chunker } = await import("../../assets/listen.js");
  const src = new Float32Array(48000 * 5).map((_, i) => Math.sin(i / 7));
  const whole = resample(src, 44100);
  const r = new Resampler(44100);
  const pieces = [];
  for (let i = 0; i < src.length; i += 1024) pieces.push(r.push(src.subarray(i, i + 1024)));
  const joined = Float32Array.from(pieces.flatMap((p) => [...p]));
  assert.ok(Math.abs(joined.length - whole.length) <= 1, "at most one sample apart at the very end");
  assert.ok(whole.every((v, i) => Math.abs(v - joined[i]) < 1e-6));

  const long = new Float32Array(RATE * 150).map((_, i) => (Math.floor(i / RATE) % 7 < 5 ? Math.sin(i / 3) : 0));
  const c = new Chunker(60);
  const streamed = [];
  for (let i = 0; i < long.length; i += 5000) streamed.push(...c.push(long.subarray(i, i + 5000)));
  streamed.push(...c.end());
  const oneShot = splitChunks(long, 60);
  assert.deepEqual(streamed.map((x) => [+x.offset.toFixed(3), x.samples.length]), oneShot.map((x) => [+x.offset.toFixed(3), x.samples.length]));
});

test("spoken language: a wrong first guess (music, credits) doesn't stick", async () => {
  const { LanguageVote } = await import("../../assets/listen.js");
  const v = new LanguageVote();
  const heard = (language, n = 1) => ({ language, segments: Array(n).fill({}) });
  v.add(heard("cy")); // opening music heard as Welsh
  assert.equal(v.lang, "", "one guess is not enough");
  v.add(heard("zh")); v.add(heard("zh"));
  assert.equal(v.lang, "", "two out of three is not enough");
  v.add(heard("zh")); v.add(heard("zh", 0)); // a piece with no speech doesn't vote
  assert.equal(v.lang, "zh");
  assert.equal(v.best, "zh");
  const chosen = new LanguageVote("ru");
  chosen.add(heard("en")); chosen.add(heard("en")); chosen.add(heard("en"));
  assert.equal(chosen.lang, "ru", "the user's choice always wins");
});

test("mono mix: films in 5.1 keep the centre (dialogue) channel", async () => {
  const { mixWeights } = await import("../../assets/listen.js");
  assert.deepEqual(mixWeights(2), [0.5, 0.5]);
  assert.deepEqual(mixWeights(6), [0.2, 0.2, 0.6, 0, 0, 0]); // L R C LFE SL SR
  assert.equal(mixWeights(8)[2], 0.6);
});

test("audio clean-up: rumble under 100 Hz is cut, speech-range sound kept and brought up", async () => {
  const { cleanAudio } = await import("../../assets/listen.js");
  const tone = (hz, amp, sec = 1) => Float32Array.from({ length: RATE * sec }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / RATE));
  const rms = (x) => Math.sqrt(x.reduce((n, v) => n + v * v, 0) / x.length);
  const mixed = tone(40, 0.3).map((v, i) => v + 0.1 * Math.sin(2 * Math.PI * 1000 * i / RATE));
  const out = cleanAudio(mixed);
  // Strength of one frequency in a signal (second half, after the filter settles).
  const amp = (x, hz) => { let c = 0, d = 0; const h = x.length >> 1; for (let i = h; i < x.length; i++) { c += x[i] * Math.cos(2 * Math.PI * hz * i / RATE); d += x[i] * Math.sin(2 * Math.PI * hz * i / RATE); } return 2 * Math.hypot(c, d) / (x.length - h); };
  const before = amp(mixed, 40) / amp(mixed, 1000), after = amp(out, 40) / amp(out, 1000);
  assert.ok(Math.abs(before - 3) < 0.05);
  assert.ok(after < 1.3, `40 Hz : 1000 Hz went from 3 to ${after.toFixed(2)}`);
  const voice = cleanAudio(tone(1000, 0.1));
  assert.ok(Math.max(...voice.map(Math.abs)) > 0.85, "quiet voice brought near full scale");
  assert.ok(Math.max(...out.map(Math.abs)) <= 0.91);
  const hush = cleanAudio(tone(1000, 0.005));
  assert.ok(Math.max(...hush.map(Math.abs)) < 0.01, "near-silence is not made loud");
});

test("file names become a title hint", async () => {
  const { titleFromFileName } = await import("../../assets/listen.js");
  assert.equal(titleFromFileName("白日焰火 Black Coal Thin Ice 2014 GER Bluray 1080p x265.mp4"), "白日焰火 Black Coal Thin Ice 2014 GER");
  assert.equal(titleFromFileName("안녕 영원히 Прощай Навеки - 서울의 밤_계엄령 버전.mp4"), "안녕 영원히 Прощай Навеки - 서울의 밤 계엄령 버전");
});

test("subtitle starts are moved to where the voice really begins (also under music)", async () => {
  const { refineStarts } = await import("../../assets/listen.js");
  const sec = 6, x = new Float32Array(RATE * sec);
  // quiet music (110 Hz + 165 Hz) all along; a "voice" (harmonics of 180 Hz, 300–2500 Hz) from 2.00 to 3.50 s
  for (let i = 0; i < x.length; i++) {
    const t = i / RATE;
    x[i] = 0.05 * Math.sin(2 * Math.PI * 110 * t) + 0.05 * Math.sin(2 * Math.PI * 165 * t);
    if (t >= 2 && t < 3.5) for (const h of [2, 3, 5, 8, 12]) x[i] += 0.06 * Math.sin(2 * Math.PI * 180 * h * t);
  }
  const [s] = refineStarts([{ start: 11.6, duration: 2.2, text: "a" }], x, 10); // Whisper said 0.4 s early
  assert.ok(Math.abs(s.start - 12.0) <= 0.05, `start ${s.start}`);
  assert.ok(Math.abs(s.start + s.duration - 13.8) < 0.02, "the end stays where it was");
  const [n] = refineStarts([{ start: 14.5, duration: 1, text: "b" }], x, 10); // nothing starts near here
  assert.equal(n.start, 14.5);
});

test("film audio delay from the MP4 edit list", async () => {
  const { editShift } = await import("../../assets/listen.js");
  assert.equal(editShift({ edts: { elst: { entries: [{ segment_duration: 1436, media_time: -1 }, { segment_duration: 100064, media_time: 0 }] } } }, 16000, 1000), 1.436);
  assert.equal(editShift({ edts: { elst: { entries: [{ segment_duration: 5000, media_time: 1024 }] } } }, 48000, 1000), -1024 / 48000);
  assert.equal(editShift({}, 48000, 1000), 0);
});

test("songGaps: a long stretch with sound but no subtitle is listened to again; silence is not", async () => {
  const { songGaps } = await import("../../assets/listen.js");
  const n = 60 * RATE, x = new Float32Array(n);
  const tone = (from, to, amp) => { for (let i = from * RATE; i < to * RATE; i++) x[i] = amp * Math.sin(2 * Math.PI * 800 * i / RATE); };
  tone(0, 5, 0.5);    // talk, has a subtitle
  tone(10, 25, 0.4);  // singing, no subtitle
  tone(40, 42, 0.5);  // talk, has a subtitle
  // 45-60: silence, no subtitle
  const segs = [{ start: 100, duration: 5 }, { start: 140, duration: 2 }];
  const gaps = songGaps(segs, x, 100);
  // Just the singing, with a little room on each side, in pieces of about 10 s at most.
  assert.equal(gaps.length, 2);
  assert.ok(Math.abs(gaps[0].from - 109.7) <= 0.15, `from ${gaps[0].from}`);
  assert.ok(Math.abs(gaps.at(-1).to - 125.3) <= 0.15, `to ${gaps.at(-1).to}`);
  assert.ok(gaps.every((g) => g.to - g.from <= 10.6));
  assert.ok(gaps[1].from <= gaps[0].to, "pieces touch");
  assert.deepEqual(songGaps([{ start: 100, duration: 60 }], x, 100), [], "all covered");
  // Budget: never more than 45 s of re-listening a piece.
  const loud = new Float32Array(n).map((_, i) => 0.4 * Math.sin(2 * Math.PI * 800 * i / RATE));
  const all = songGaps([], loud, 0);
  assert.ok(all.reduce((t, g) => t + g.to - g.from, 0) <= 45);
});

test("centre of a stereo mix: what both channels share stays, wide sound drops, nothing is lost or shifted", async () => {
  const { CenterExtractor, centerOf } = await import("../../assets/listen.js");
  const n = 3 * RATE;
  const voice = Float32Array.from({ length: n }, (_, i) => 0.3 * Math.sin(2 * Math.PI * 440 * i / RATE));
  // Mono (both the same): passes unchanged.
  const same = centerOf(voice, voice);
  assert.equal(same.length, n);
  let d = 0; for (let i = 0; i < n; i++) d = Math.max(d, Math.abs(same[i] - voice[i]));
  assert.ok(d < 1e-4, `unchanged: ${d}`);
  // Different sounds left and right (wide music): mostly gone; the voice in the middle stays.
  let seed = 1; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  const L = voice.map((v) => v + 0.3 * rnd()), R = voice.map((v) => v + 0.3 * rnd());
  const out = centerOf(L, R);
  const rms = (x) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);
  const before = rms(L.map((v, i) => (v + R[i]) / 2 - voice[i])), after = rms(out.map((v, i) => v - voice[i]));
  assert.ok(after < before * 0.6, `noise ${before.toFixed(3)} → ${after.toFixed(3)}`);
  // Streaming in uneven pieces gives the same samples, the same count.
  const c = new CenterExtractor(); const parts = [];
  for (let i = 0; i < n; i += 777) parts.push(c.push(L.subarray(i, i + 777), R.subarray(i, i + 777)));
  parts.push(c.end());
  const got = parts.flatMap((p) => [...p]);
  assert.equal(got.length, n);
  assert.ok(got.every((v, i) => Math.abs(v - out[i]) < 1e-6));
});

test("MKV: laced blocks are split into their frames (Xiph, EBML, fixed)", async () => {
  const { blockFrames } = await import("../../assets/listen.js");
  // track 1, time +5, flags: Xiph lacing (0x02), 3 frames of 300, 10 and the rest.
  const xiph = Uint8Array.from([0x81, 0, 5, 0x02, 2, 255, 45, 10]);
  assert.deepEqual(blockFrames(xiph, 1000, 8 + 400), { track: 1, time: 5, frames: [{ offset: 1008, size: 300 }, { offset: 1308, size: 10 }, { offset: 1318, size: 90 }] });
  // EBML lacing (0x06): first size 100 (vint 0x40 0x64), then a difference of -20 (0xBF - 63 = 0? use 2-byte: 0x5F 0xEB = 8171 - 8191 = -20).
  const ebml = Uint8Array.from([0x82, 0xff, 0xfe, 0x06, 2, 0x40, 0x64, 0x5f, 0xeb]);
  const e = blockFrames(ebml, 0, 9 + 250);
  assert.equal(e.track, 2); assert.equal(e.time, -2);
  assert.deepEqual(e.frames.map((f) => f.size), [100, 80, 70]);
  // Fixed lacing (0x04): 4 equal frames.
  const fixed = Uint8Array.from([0x81, 0, 0, 0x04, 3]);
  assert.deepEqual(blockFrames(fixed, 0, 5 + 400).frames.map((f) => f.size), [100, 100, 100, 100]);
  // No lacing: one frame after the 4-byte header.
  assert.deepEqual(blockFrames(Uint8Array.from([0x81, 0, 0, 0x80]), 50, 104).frames, [{ offset: 54, size: 100 }]);
});

test("MKV: the audio frames of a real file are found a piece at a time (no whole-file decode)", async () => {
  const { openMkvAudio } = await import("../../assets/listen.js");
  const { readFileSync } = await import("node:fs");
  const bytes = readFileSync(new URL("../fixtures/tone.mkv", import.meta.url));
  globalThis.AudioDecoder = { isConfigSupported: async (c) => ({ supported: c.codec === "opus" }) };
  try {
    const mkv = await openMkvAudio(new File([bytes], "tone.mkv"));
    assert.equal(mkv.config.codec, "opus");
    assert.equal(mkv.config.sampleRate, 48000);
    assert.ok(Math.abs(mkv.duration - 2) < 0.1, `duration ${mkv.duration}`);
    // Opus frames of 20 ms: about 100 in 2 s, in time order, each inside the file.
    assert.ok(mkv.samples.length >= 95 && mkv.samples.length <= 105, `${mkv.samples.length} frames`);
    assert.ok(mkv.samples.every((s, i) => s.offset + s.size <= bytes.length && (!i || s.cts >= mkv.samples[i - 1].cts)));
    // Not an MKV: left to the other readers.
    assert.equal(await openMkvAudio(new File([new Uint8Array(64)], "x.bin")), null);
  } finally { delete globalThis.AudioDecoder; }
});
