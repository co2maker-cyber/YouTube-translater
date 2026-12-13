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

test("translation queue: finds the run for a video and estimates time", async () => {
  const { activeRun, lastRun, estimateSeconds, formatDuration, PAGES_SECONDS } = await import("../../assets/engine.js");
  const runs = [
    { id: 3, status: "in_progress", display_title: "번역 ko: https://youtu.be/dQw4w9WgXcQ", created_at: "2026-12-13T11:00:00Z" },
    { id: 2, status: "completed", conclusion: "success", display_title: "번역 ja: dQw4w9WgXcQ", created_at: "2026-12-13T10:00:00Z", run_started_at: "2026-12-13T10:00:05Z", updated_at: "2026-12-13T10:01:00Z" },
    { id: 1, status: "completed", conclusion: "success", display_title: "번역 ko: other", created_at: "2026-12-13T09:00:00Z", run_started_at: "2026-12-13T09:00:05Z", updated_at: "2026-12-13T09:02:00Z" },
    { id: 0, status: "completed", conclusion: "failure", display_title: "번역 ko: x", created_at: "2026-12-13T08:00:00Z", run_started_at: "2026-12-13T08:00:05Z", updated_at: "2026-12-13T08:30:00Z" },
  ];
  assert.equal(activeRun(runs, "dQw4w9WgXcQ", "ko").id, 3);
  assert.equal(activeRun(runs, "dQw4w9WgXcQ", "ja"), null);
  assert.equal(lastRun(runs, "dQw4w9WgXcQ", "ja").id, 2);
  assert.equal(estimateSeconds(runs), 120 + PAGES_SECONDS); // median of 60s and 120s successful runs
  assert.equal(estimateSeconds([]), 60 + PAGES_SECONDS);
  assert.equal(formatDuration(75), "1분 15초");
  assert.equal(formatDuration(120), "2분");
  assert.equal(formatDuration(9.6), "10초");
});

test("relayCaptions calls the Worker and marks an unreachable relay", async () => {
  const { relayCaptions } = await import("../../assets/engine.js");
  globalThis.fetch = async (u) => {
    assert.equal(String(u), "https://w.dev/api/captions?v=dQw4w9WgXcQ&tlang=ko");
    return Response.json({ error: "이 영상에는 자막이 없습니다." }, { status: 404 });
  };
  await assert.rejects(relayCaptions("https://w.dev/")("dQw4w9WgXcQ", "", "ko"), (e) => /자막이 없습니다/.test(e.message) && !e.relayDown);
  globalThis.fetch = async () => new Response("<html>not found</html>", { status: 404 });
  await assert.rejects(relayCaptions("https://w.dev/")("dQw4w9WgXcQ", "", ""), (e) => e.relayDown === true);
  globalThis.fetch = async () => { throw new TypeError("network"); };
  await assert.rejects(relayCaptions("https://w.dev/")("dQw4w9WgXcQ", "", ""), (e) => e.relayDown === true);
});
