import { test } from "node:test";
import assert from "node:assert/strict";
import { extractVideoId, parseSubtitles, translateWithGoogle, loadStored, loadLibrary } from "../../assets/engine.js";

test("extractVideoId", () => {
  for (const u of ["https://youtu.be/dQw4w9WgXcQ?si=x", "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
    "youtube.com/shorts/dQw4w9WgXcQ", "dQw4w9WgXcQ"]) assert.equal(extractVideoId(u), "dQw4w9WgXcQ");
  assert.throws(() => extractVideoId("https://example.com/watch?v=dQw4w9WgXcQ"));
});

test("parseSubtitles SRT/VTT", () => {
  const s = parseSubtitles("1\r\n00:00:01,000 --> 00:00:03,500\r\nHello\r\nworld\r\n\r\n2\r\n00:00:04,000 --> 00:00:05,000\r\n<i>Bye</i>");
  assert.deepEqual(s.map((x) => [x.start, x.duration, x.text]), [[1, 2.5, "Hello world"], [4, 1, "Bye"]]);
  assert.equal(parseSubtitles("WEBVTT\n\n01:00:00.500 --> 01:00:01.000\nLate")[0].start, 3600.5);
  assert.throws(() => parseSubtitles("nothing"));
});

test("translateWithGoogle batches lines and falls back per line on mismatch", async () => {
  const seen = [];
  globalThis.fetch = async (u) => {
    const q = new URL(u).searchParams.get("q");
    seen.push(q);
    const out = q === "a\nb" ? "A" /* mismatch -> per-line */ : q.toUpperCase();
    return Response.json([[[out, q]]]);
  };
  const segs = [{ text: "a" }, { text: "b" }];
  await translateWithGoogle(segs, "ko");
  assert.deepEqual(segs.map((s) => s.translation), ["A", "B"]);
  assert.deepEqual(seen, ["a\nb", "a", "b"]);
});

test("loadStored returns null for videos not translated yet", async () => {
  globalThis.fetch = async (u) => {
    if (String(u) === "data/dQw4w9WgXcQ.ko.json") return Response.json({ video_id: "dQw4w9WgXcQ", segments: [] });
    if (String(u) === "data/index.json") return Response.json([{ video_id: "dQw4w9WgXcQ", target_lang: "ko" }]);
    return new Response("not found", { status: 404 });
  };
  assert.equal((await loadStored("dQw4w9WgXcQ", "ko")).video_id, "dQw4w9WgXcQ");
  assert.equal(await loadStored("dQw4w9WgXcQ", "ja"), null);
  assert.equal((await loadLibrary()).length, 1);
  globalThis.fetch = async () => new Response("", { status: 404 });
  assert.deepEqual(await loadLibrary(), []);
});

test("translateWithGoogle retries 429 and gives up on other errors", async () => {
  const { GOOGLE_RETRY } = await import("../../assets/engine.js");
  GOOGLE_RETRY.baseMs = 1;
  let calls = 0;
  globalThis.fetch = async (u) => {
    calls++;
    if (calls < 3) return new Response("", { status: 429 });
    return Response.json([[[new URL(u).searchParams.get("q").toUpperCase(), ""]]]);
  };
  const segs = [{ text: "a" }];
  await translateWithGoogle(segs, "ko");
  assert.equal(segs[0].translation, "A");
  assert.equal(calls, 3);

  calls = 0;
  globalThis.fetch = async () => { calls++; return new Response("", { status: 400 }); };
  await assert.rejects(translateWithGoogle([{ text: "a" }], "ko"), /400/);
  assert.equal(calls, 1);

  calls = 0;
  globalThis.fetch = async () => { calls++; return new Response("", { status: 429 }); };
  await assert.rejects(translateWithGoogle([{ text: "a" }], "ko"), /429/);
  assert.equal(calls, GOOGLE_RETRY.tries);
});

test("translateWithGoogle returns the detected source language", async () => {
  const seen = [];
  globalThis.fetch = async (u) => {
    const p = new URL(u).searchParams; seen.push(p.get("sl"));
    return Response.json([[[p.get("q").toUpperCase(), ""]], null, "ja"]);
  };
  const segs = [{ text: "konnichiwa" }];
  assert.equal(await translateWithGoogle(segs, "ko"), "ja");
  assert.equal(segs[0].translation, "KONNICHIWA");
  assert.deepEqual(seen, ["auto"]);
  await translateWithGoogle([{ text: "x" }], "ko", null, "en");
  assert.equal(seen.at(-1), "en");
});
