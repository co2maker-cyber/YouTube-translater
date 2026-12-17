import { test } from "node:test";
import assert from "node:assert/strict";
import { splitSegment, MAX_SEC } from "../../worker/segments.js";

const words = (list) => list.map(([word, start, end]) => ({ word, start, end }));

test("short segments stay as they are", () => {
  assert.deepEqual(splitSegment({ start: 1, end: 3, text: " Привет! " }), [{ start: 1, end: 3, text: "Привет!" }]);
});

test("a 24-second segment is cut by its word timings at sentence ends", () => {
  const seg = { start: 28.8, end: 52.4, text: "x".repeat(300), words: words([
    [" Почему?", 28.8, 29.4], [" Потому", 29.6, 30.0], [" что", 30.0, 30.2], [" дорога", 30.2, 30.6], [" закрыта.", 30.6, 31.4],
    [" Ты", 32.0, 32.2], [" всегда", 32.2, 32.6], [" так", 32.6, 32.8], [" говоришь.", 32.8, 33.6],
    ...Array.from({ length: 40 }, (_, i) => [` слово${i}`, 34 + i * 0.45, 34.4 + i * 0.45]),
  ]) };
  const out = splitSegment(seg);
  assert.ok(out.length >= 5, `cut into ${out.length}`);
  assert.equal(out[0].text, "Почему? Потому что дорога закрыта.");
  assert.equal(out[1].text, "Ты всегда так говоришь.");
  for (const p of out) assert.ok(p.end - p.start <= MAX_SEC + 0.01, `${p.text} is ${p.end - p.start}s`);
  assert.equal(out.at(-1).end, 34.4 + 39 * 0.45);
});

test("without word timings: cut at sentences, time shared by length", () => {
  const out = splitSegment({ start: 0, end: 20, text: "Первое предложение здесь. Второе предложение чуть длиннее этого. Третье. Четвёртое предложение, тоже не короткое." });
  assert.ok(out.length >= 3);
  assert.equal(out[0].start, 0);
  assert.ok(Math.abs(out.at(-1).end - 20) < 1e-9);
  assert.ok(out.every((p, i) => i === 0 || Math.abs(p.start - out[i - 1].end) < 1e-9), "back to back");
});

test("Chinese words without spaces are joined without spaces", () => {
  const seg = { start: 0, end: 12, text: "很长的一句话", words: words([["我们", 0, 0.5], ["今天", 0.5, 1], ["去", 1, 1.2], ["哪里？", 1.2, 2], ["不知道。", 2.5, 3.5], ...Array.from({ length: 12 }, (_, i) => ["字", 4 + i * 0.6, 4.5 + i * 0.6])]) };
  const out = splitSegment(seg);
  assert.equal(out[0].text, "我们今天去哪里？");
});

test("made-up credit lines are recognised", async () => {
  const { isMadeUp } = await import("../../worker/segments.js");
  for (const t of ["Субтитры сделал DimaTorzok", "Редактор субтитров А.Семкин", "Thanks for watching!", "시청해 주셔서 감사합니다", "字幕由Amara.org社区提供"]) assert.ok(isMadeUp(t), t);
  for (const t of ["Прощай навеки", "Я грущу", "Thanks for coming", "감사합니다"]) assert.ok(!isMadeUp(t), t);
});

test("silence rule: 'no speech' alone doesn't drop singing; loops are dropped", async () => {
  const { isHeard, fillGaps } = await import("../../worker/segments.js");
  assert.ok(isHeard({ text: "Прощай навеки", no_speech_prob: 0.9, avg_logprob: -0.4 }), "sung clearly");
  assert.ok(!isHeard({ text: "Спасибо", no_speech_prob: 0.9, avg_logprob: -1.4 }), "silence, unsure");
  assert.ok(!isHeard({ text: "да да да да да да да да да да да да да да", no_speech_prob: 0.1, avg_logprob: -0.3, compression_ratio: 3.6 }), "loop");
  assert.ok(!isHeard({ text: "да да да да да да", no_speech_prob: 0.1, avg_logprob: -1.2, compression_ratio: 2.6 }), "repeats and unsure");
  assert.ok(isHeard({ text: "снова и снова я грущу о них снова и снова", no_speech_prob: 0.3, avg_logprob: -0.3, compression_ratio: 2.7 }), "a chorus, clearly sung");
  assert.ok(isHeard({ text: "Привет", no_speech_prob: 0.7 }), "no confidence given: kept up to 0.8");
  assert.ok(!isHeard({ text: "Привет", no_speech_prob: 0.85 }));

  const main = [{ start: 0, end: 3, text: "a" }, { start: 10, end: 12, text: "b" }];
  const extra = [{ start: 0.5, end: 3.2, text: "a'" }, { start: 4, end: 8, text: "song" }, { start: 11, end: 14, text: "b'" }];
  // "song" fills a gap; a' and b' are the same moments the first listen already has.
  assert.deepEqual(fillGaps(main, extra).map((x) => x.text), ["a", "song", "b"]);
});

test("short segments take their words' own times (Whisper's segment edges are loose)", () => {
  const out = splitSegment({ start: 9.2, end: 14.8, text: "Ты всегда так говоришь.", words: [
    { word: " Ты", start: 10.1, end: 10.3 }, { word: " всегда", start: 10.3, end: 10.8 }, { word: " так", start: 10.8, end: 11.0 }, { word: " говоришь.", start: 11.0, end: 11.7 }] });
  assert.deepEqual(out, [{ start: 10.1, end: 11.7, text: "Ты всегда так говоришь." }]);
});

test("combining two listens: where they overlap, the one that heard more words wins", async () => {
  const { fillGaps } = await import("../../worker/segments.js");
  const main = [{ start: 33.2, end: 35, text: "город приходит" }, { start: 60, end: 62, text: "Верно" }];
  const extra = [{ start: 33.1, end: 36, text: "Город приходит вечер" }, { start: 36, end: 41.5, text: "за окном уже третий день ноябрь" }, { start: 60.2, end: 61.8, text: "Верно" }];
  assert.deepEqual(fillGaps(main, extra).map((x) => x.text), ["Город приходит вечер", "за окном уже третий день ноябрь", "Верно"]);
});

test("pieces stay within about 4 s and cut at a comma or the longest breath", () => {
  const w = (list) => list.map(([word, start, end]) => ({ word, start, end }));
  // a sung line with no pause long enough on its own, 6.5 s
  const out = splitSegment({ start: 0, end: 6.5, text: "x".repeat(70), words: w([
    [" Сказочный", 0, 0.7], [" праздник", 0.75, 1.4], [" лета", 1.45, 2.0], [" был", 2.4, 2.7], [" прекрасен", 2.75, 3.6],
    [" и", 3.65, 3.8], [" чист,", 3.85, 4.6], [" как", 4.9, 5.2], [" ты,", 5.25, 5.7], [" как", 5.95, 6.1], [" ты.", 6.15, 6.5]]) });
  assert.deepEqual(out.map((p) => p.text), ["Сказочный праздник лета", "был прекрасен и чист,", "как ты, как ты."]);
  assert.ok(out.every((p) => p.end - p.start <= 4));
});

test("novaSegments: words become segments at pauses; Chinese is joined without spaces", async () => {
  const { novaSegments } = await import("../../worker/nova.js");
  const r = novaSegments({ results: { channels: [{ alternatives: [{ words: [
    { word: "你好", start: 0, end: 0.5, confidence: 0.9 }, { word: "朋友", start: 0.6, end: 1, confidence: 0.9 },
    { word: "再见", start: 3, end: 3.5, confidence: 0.9 },
  ] }] }] } });
  assert.deepEqual(r.segments.map((s) => [s.start, s.end, s.text]), [[0, 1, "你好朋友"], [3, 3.5, "再见"]]);
  assert.deepEqual(novaSegments({}).segments, []);
});

test("isMadeUp: Whisper loops and Chinese sign-offs are not what was said", async () => {
  const { isMadeUp } = await import("../../worker/segments.js");
  assert.ok(isMadeUp("请不吝点赞 转发 转发 转发 转发 转发 转发"));
  assert.ok(isMadeUp("转发转发转发转发转发转发"));
  assert.ok(!isMadeUp("Перемен! Перемен! Перемен! Перемен!"), "a sung word four times stays");
  assert.ok(isMadeUp("да да да да да"));
  assert.ok(!isMadeUp("凡此五者，将莫不闻，知之者胜，不知者不胜。"));
  assert.ok(!isMadeUp("Мы ждём перемен, мы ждём перемен"));
  assert.ok(!isMadeUp("哈哈，好啊"));
});

test("fillGaps: in a chain of overlaps, the losing list's lines outside the winner are kept", async () => {
  const { fillGaps } = await import("../../worker/segments.js");
  const a = [{ start: 0, end: 4, text: "a b c d" }, { start: 7, end: 10, text: "q r s" }];
  const b = [{ start: 3, end: 7, text: "x y z w v u" }, { start: 6.5, end: 11, text: "p q r s t" }];
  // b wins (more words); a's line "a b c d" has words b doesn't and stays; "q r s" is b's line heard again.
  assert.deepEqual(fillGaps(a, b).map((x) => x.text), ["a b c d", "x y z w v u", "p q r s t"]);
});

test("fillGaps: a line only one recognizer caught survives inside the other's long cluster", async () => {
  const { fillGaps } = await import("../../worker/segments.js");
  const nova = [{ start: 13.5, end: 17, text: "В семь часов утра Карл Иванович разбудил меня, ударив над самой моей головой хлопушкой." }];
  const whisper = [
    { start: 7.6, end: 14.5, text: "в который мне минуло десять лет и в который я получил такие чудесные подарки, в семь часов утра" },
    { start: 14.5, end: 16, text: "Карл Иваныч..." },
  ];
  const out = fillGaps(nova, whisper).map((x) => x.text);
  assert.ok(out.some((t) => t.includes("разбудил")), out.join(" | "));
  assert.ok(out.some((t) => t.includes("чудесные подарки")));
});
