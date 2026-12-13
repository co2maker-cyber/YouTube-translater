import { test } from "node:test";
import assert from "node:assert/strict";
import { extractVideoId, parseSubtitles, translateWithGoogle, fetchCaptions } from "../../assets/engine.js";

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

test("fetchCaptions needs a worker URL and surfaces errors", async () => {
  await assert.rejects(fetchCaptions("", "dQw4w9WgXcQ"), /Worker/);
  globalThis.fetch = async (u) => {
    assert.equal(String(u), "https://w.dev/captions?v=dQw4w9WgXcQ&tlang=ko");
    return Response.json({ error: "이 영상에는 자막이 없습니다." }, { status: 404 });
  };
  await assert.rejects(fetchCaptions("https://w.dev", "dQw4w9WgXcQ", "ko"), /자막이 없습니다/);
});
