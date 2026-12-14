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
