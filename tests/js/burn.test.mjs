import { test } from "node:test";
import assert from "node:assert/strict";
import { segmentAt, wrapText } from "../../assets/burn.js";

test("segmentAt finds the line showing at a time", () => {
  const segs = [{ start: 1, end: 3, text: "a" }, { start: 4, end: 6, text: "b" }];
  assert.equal(segmentAt(segs, 0.5), null);
  assert.equal(segmentAt(segs, 2).text, "a");
  assert.equal(segmentAt(segs, 3.5), null);
  assert.equal(segmentAt(segs, 5.9).text, "b");
});

test("wrapText wraps by words, or by characters without spaces", () => {
  const ctx = { measureText: (s) => ({ width: s.length * 10 }) };
  assert.deepEqual(wrapText(ctx, "one two three four", 100), ["one two", "three four"]);
  assert.deepEqual(wrapText(ctx, "あいうえおかきくけこさし", 50), ["あいうえお", "かきくけこ", "さし"]);
});

test("wrapText keeps the line breaks of 2-line movie subtitles", () => {
  const ctx = { measureText: (s) => ({ width: s.length * 10 }) };
  assert.deepEqual(wrapText(ctx, "제 말은\n이게 된다는 거예요", 1000), ["제 말은", "이게 된다는 거예요"]);
});

test("drawCover paints the band where the old subtitles are", async () => {
  const { drawCover } = await import("../../assets/burn.js");
  const calls = [];
  const ctx = { fillRect: (...a) => calls.push(a), set fillStyle(v) { calls.push(["style", v]); } };
  drawCover(ctx, { videoWidth: 1280, videoHeight: 720 }, 1280, 720, { style: "black", bottom: 0.04, height: 0.16 });
  assert.deepEqual(calls, [["style", "#000"], [0, 576, 1280, 115]]);
  calls.length = 0;
  drawCover(ctx, {}, 1280, 720, null);
  assert.equal(calls.length, 0, "no cover: nothing drawn");
});

test("subtitles come up 0.6 s before the words, never while the previous words are still said", async () => {
  const { timeForDisplay } = await import("../../assets/timing.js");
  const segs = [
    { start: 2.0, duration: 1.9, text: "a" },  // said 2.0–3.6 (+0.3 linger)
    { start: 7.5, duration: 1.3, text: "b" },  // long pause before: full 0.6 s lead
    { start: 9.0, duration: 1.5, text: "c" },  // previous words end 8.5: comes up at 8.5, not 8.4
  ];
  const out = timeForDisplay({ from: "audio", segments: segs }, 0.6);
  assert.deepEqual(out.map((s) => [+s.start.toFixed(2), +s.end.toFixed(2)]), [[1.4, 3.9], [6.9, 8.5], [8.5, 10.5]]);
  const none = timeForDisplay({ from: "audio", segments: segs }, 0);
  assert.equal(none[1].start, 7.5);
});

test("one-line layout: a translation split in two is shown side by side", async () => {
  const { shownText } = await import("../../assets/timing.js");
  assert.equal(shownText("너처럼 아름답고 맑았지\n너처럼", true), "너처럼 아름답고 맑았지 너처럼");
  assert.equal(shownText("너처럼 아름답고 맑았지\n너처럼", false), "너처럼 아름답고 맑았지\n너처럼");
  assert.equal(shownText(undefined, true), "");
});

test("burned subtitles go at the chosen height (bottom edge, from the bottom)", async () => {
  const { drawSubtitle } = await import("../../assets/burn.js");
  const ys = [];
  const ctx = new Proxy({ measureText: (s) => ({ width: s.length * 10 }), fillText: (t, x, y) => ys.push(y) }, { get: (o, k) => (k in o ? o[k] : () => {}), set: () => true });
  drawSubtitle(ctx, { text: "", translation: "가나다" }, 1280, 720, { mode: "tr", size: 24 });
  const usual = ys.pop();
  drawSubtitle(ctx, { text: "", translation: "가나다" }, 1280, 720, { mode: "tr", size: 24, capPos: 0.5 });
  const half = ys.pop();
  assert.ok(usual > 600, `usual place near the bottom (${usual})`);
  assert.ok(half < 360 && half > 300, `half way up (${half})`);
});

test("recording prefers H.264 + AAC (plays in the Windows player) and names the codecs", async () => {
  const { pickFormat, playsEverywhere, codecName } = await import("../../assets/burn.js");
  // A browser with H.264 + AAC only at the baseline profile still gets it before VP9/Opus.
  const only = new Set(["video/mp4;codecs=avc1.42e01e,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus"]);
  assert.equal(pickFormat((t) => only.has(t))[0], "video/mp4;codecs=avc1.42e01e,mp4a.40.2");
  assert.equal(pickFormat((t) => t === "video/webm")[1], "webm");
  assert.equal(pickFormat(() => false), null);
  assert.equal(playsEverywhere("video/mp4;codecs=avc1.640028,mp4a.40.2"), true);
  assert.equal(playsEverywhere("video/mp4;codecs=vp9,opus"), false);
  assert.equal(playsEverywhere("video/mp4;codecs=avc1,opus"), false);
  assert.equal(playsEverywhere("video/webm;codecs=vp9,opus"), false);
  assert.equal(playsEverywhere("video/mp4"), null);
  assert.equal(codecName("video/mp4;codecs=avc1.640028,mp4a.40.2"), "H.264/AAC");
  assert.equal(codecName("video/mp4;codecs=vp9,opus"), "VP9/Opus");
});
