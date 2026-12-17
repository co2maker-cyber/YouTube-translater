import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../worker/worker.js";
import { RETRY } from "../../worker/settings.js";
import { BATCH, translateWithClaude, buildCues } from "../../worker/claude.js";
RETRY.delayMs = 1;

// 150 caption lines in English for "longvideo01", Korean captions for "korean00001".
const lines = (n, word) => [...Array(n)].map((_, i) => `<text start="${i * 2}" dur="2">${word} ${i}</text>`).join("");
let claudeCalls = [], claudeMode = "ok", youtubeBlocks = false;
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  if (url.startsWith("https://www.youtube.com/oembed")) return Response.json({ title: "Test video" });
  if (url.startsWith("https://www.youtube.com/watch")) return new Response(`"INNERTUBE_API_KEY": "K"`);
  if (url.includes("/youtubei/v1/player")) {
    const id = JSON.parse(init.body).videoId;
    if (id === "blockedvid1" && youtubeBlocks) return Response.json({ playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in to confirm you're not a bot" } });
    const lang = id === "korean00001" ? "ko" : "en";
    return Response.json({ playabilityStatus: { status: "OK" }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [
      { baseUrl: `https://yt/tt?v=${id}`, languageCode: lang, isTranslatable: true, name: { simpleText: lang } },
    ] } } });
  }
  if (url.startsWith("https://yt/tt")) return new Response(`<transcript>${url.includes("korean") ? lines(3, "안녕") : lines(150, "hello")}</transcript>`);
  if (url.startsWith("https://api.anthropic.com/v1/messages")) {
    const body = JSON.parse(init.body);
    claudeCalls.push(body);
    const payload = JSON.parse(body.messages[0].content);
    if (claudeMode === "badkey") return Response.json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, { status: 401 });
    // First call answers every id but one, to exercise the "ask again" path.
    const items = payload.translate.filter((t, k) => !(claudeCalls.length === 1 && k === 0));
    const text = JSON.stringify({ cues: items.map((t) => ({ from: t.id, to: t.id, text: `자연스러운 ${t.text}`, ...(payload.fix_source ? { source: `${t.text.replace("elephants", "the elephants")}` } : {}) })) });
    return Response.json({ id: "msg_1", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text }],
      stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } });
  }
  throw new Error("unexpected " + url);
};

function makeEnv(extra = {}) {
  const store = new Map();
  return {
    ANTHROPIC_API_KEY: "sk-test", ALLOWED_ORIGINS: "https://co2maker-cyber.github.io", DAILY_LIMIT: "2",
    TRANSLATIONS: {
      store,
      async get(k, type) { const v = store.get(k); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
      async put(k, v) { store.set(k, v); },
    },
    LIMITER: { async limit() { return { success: true }; } },
    ...extra,
  };
}

async function call(env, path) {
  const waits = [];
  const res = await worker.fetch(new Request("https://w.dev" + path, { headers: { Origin: "https://co2maker-cyber.github.io" } }), env, { waitUntil: (p) => waits.push(p) });
  const text = await res.text();
  await Promise.all(waits);
  const events = (res.headers.get("content-type") || "").includes("ndjson") ? text.trim().split("\n").map((l) => JSON.parse(l)) : null;
  return { res, text, events };
}

test("translates naturally with Claude, streams progress, caches in KV", async () => {
  claudeCalls = []; claudeMode = "ok";
  const env = makeEnv();
  const { res, events } = await call(env, "/api/translate?v=longvideo01&target=ko");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://co2maker-cyber.github.io");
  const result = events.at(-1).result;
  assert.equal(events.at(-1).type, "result");
  assert.ok(events.some((e) => e.type === "progress" && e.done === Math.ceil(150 / BATCH)));
  assert.equal(result.engine, "claude");
  assert.equal(result.segments.length, 150);
  assert.ok(result.segments.every((s, i) => s.translation === `자연스러운 hello ${i}`), "every line translated, the skipped one re-asked");
  // 3 batches + 1 re-ask for the line skipped in the first reply.
  assert.equal(claudeCalls.length, Math.ceil(150 / BATCH) + 1);
  const first = JSON.parse(claudeCalls[0].messages[0].content);
  assert.equal(first.target_language, "Korean");
  assert.equal(first.video_title, "Test video");
  assert.equal(claudeCalls[0].model, "claude-opus-5-5");
  assert.equal(claudeCalls[0].output_config.format.type, "json_schema");
  const second = claudeCalls.map((c) => JSON.parse(c.messages[0].content)).find((p) => p.translate[0].id === BATCH);
  assert.equal(second.context_before.length, 6);
  assert.equal(second.context_before.at(-1).id, BATCH - 1);
  assert.ok(second.context_after.length > 0);

  // Second visitor: served from KV, no new Claude call, no limit used.
  claudeCalls = [];
  const again = await call(env, "/api/translate?v=longvideo01&target=ko");
  assert.equal(again.events[0].type, "result");
  assert.equal(claudeCalls.length, 0);
  assert.equal([...env.TRANSLATIONS.store.keys()].filter((k) => k.startsWith("day:")).length, 1);
});

test("fresh=1 throws the saved translation away and translates again", async () => {
  claudeCalls = []; claudeMode = "ok";
  const env = makeEnv({ DAILY_LIMIT: "5" });
  env.TRANSLATIONS.store.set("t5:claude-opus-5-5:longvideo01:ko", JSON.stringify({ video_id: "longvideo01", segments: [{ start: 0, duration: 1, text: "old", translation: "옛 번역" }] }));
  const cached = await call(env, "/api/translate?v=longvideo01&target=ko");
  assert.equal(cached.events[0].result.segments[0].translation, "옛 번역");
  assert.equal(claudeCalls.length, 0);
  const fresh = await call(env, "/api/translate?v=longvideo01&target=ko&fresh=1");
  assert.ok(claudeCalls.length > 0);
  assert.notEqual(fresh.events.at(-1).result.segments[0].translation, "옛 번역");
  assert.notEqual(JSON.parse(env.TRANSLATIONS.store.get("t5:claude-opus-5-5:longvideo01:ko")).segments[0].translation, "옛 번역", "saved copy replaced");
});

test("movie-style cues: lines of one sentence are joined, bad cues are re-asked, filler dropped", async () => {
  const segs = [
    { start: 0, duration: 2.5, text: "so what I was" },
    { start: 2, duration: 2, text: "trying to say is" },
    { start: 4, duration: 2, text: "this works" },
    { start: 6, duration: 0.4, text: "um" },
    { start: 7, duration: 2, text: "right?" },
  ];
  const replies = [
    // 0-2 joined; 3 filler; the cue for 4 overlaps 2 and is rejected.
    [{ from: 0, to: 2, text: "제 말은\n이게 된다는 거예요." }, { from: 3, to: 3, text: "" }, { from: 2, to: 4, text: "x" }],
    [{ from: 4, to: 4, text: "그렇죠?" }],
  ];
  const asked = [];
  const client = { beta: { messages: { create: async (req) => {
    asked.push(JSON.parse(req.messages[0].content));
    return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ cues: replies.shift() }) }] };
  } } } };
  const out = await translateWithClaude(client, segs, "ko", "en");
  assert.deepEqual(asked[1].translate.map((l) => l.id), [4], "only the uncovered line is asked again");
  assert.deepEqual(out.map((s) => [s.start, s.duration, s.translation]), [[0, 6, "제 말은\n이게 된다는 거예요."], [7, 2, "그렇죠?"]]);
  assert.equal(out[0].text, "so what I was trying to say is this works");
});

test("buildCues: no overlaps, short cues stay up about a second when there is room", () => {
  const segs = [{ start: 0, duration: 3, text: "a" }, { start: 2, duration: 0.4, text: "b" }, { start: 5, duration: 1, text: "c" }];
  const out = buildCues(segs, [{ from: 0, to: 0, text: "가" }, { from: 1, to: 1, text: "나" }, { from: 2, to: 2, text: "다" }]);
  assert.deepEqual(out.map((s) => [s.start, s.duration]), [[0, 2], [2, 1], [5, 1]]);
});

test("same language is shown as is, without Claude", async () => {
  claudeCalls = [];
  const { events } = await call(makeEnv(), "/api/translate?v=korean00001&target=ko");
  assert.equal(events.at(-1).result.engine, "none");
  assert.equal(claudeCalls.length, 0);
});

test("limits and missing key", async () => {
  const noKey = await call(makeEnv({ ANTHROPIC_API_KEY: "" }), "/api/translate?v=longvideo01&target=ko");
  assert.equal(noKey.res.status, 503);
  assert.equal(JSON.parse(noKey.text).code, "no_key");

  const env = makeEnv();
  env.TRANSLATIONS.store.set(`day:${new Date().toISOString().slice(0, 10)}`, "2");
  const daily = await call(env, "/api/translate?v=longvideo01&target=ja");
  assert.equal(daily.res.status, 429);
  assert.equal(JSON.parse(daily.text).code, "daily");

  const rate = await call(makeEnv({ LIMITER: { limit: async () => ({ success: false }) } }), "/api/translate?v=longvideo01&target=ko");
  assert.equal(JSON.parse(rate.text).code, "rate");

  assert.equal((await call(makeEnv(), "/api/translate?v=longvideo01&target=xx")).res.status, 400);
});

test("Claude errors come back as a stream error event", async () => {
  claudeMode = "badkey";
  const env = makeEnv();
  const { events } = await call(env, "/api/translate?v=longvideo01&target=ko");
  assert.equal(events.at(-1).type, "error");
  assert.match(events.at(-1).error, /API 키/);
  assert.equal(env.TRANSLATIONS.store.get(`day:${new Date().toISOString().slice(0, 10)}`), "0", "failure gives the quota back");
  claudeMode = "ok";
});

// ------------------------------------------------------------- /api/listen
import { encodeWav, bytesToBase64 } from "../../assets/listen.js";
const wavB64 = (sec) => bytesToBase64(encodeWav(new Float32Array(Math.round(sec * 16000))));

async function listenCall(env, body) {
  const res = await worker.fetch(new Request("https://w.dev/api/listen", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: "https://co2maker-cyber.github.io" }, body: JSON.stringify(body),
  }), env, { waitUntil() {} });
  return { res, data: await res.json() };
}

function aiEnv(extra = {}) {
  const runs = [];
  const env = makeEnv({
    AI: {
      async run(model, input) {
        runs.push({ model, input });
        return {
          transcription_info: { language: "en" },
          segments: [
            { start: 0.5, end: 2.0, text: " so here we are ", no_speech_prob: 0.1 },
            { start: 2.0, end: 3.0, text: "Thanks for watching!", no_speech_prob: 0.9 }, // music, made-up text
            { start: 3.0, end: 5.5, text: "in front of the elephants", no_speech_prob: 0.05 },
          ],
        };
      },
    },
    ...extra,
  });
  return { env, runs };
}

test("listen: Whisper words become timed lines, translated with Claude using earlier lines", async () => {
  claudeCalls = []; claudeMode = "ok";
  const { env, runs } = aiEnv();
  const { res, data } = await listenCall(env, { v: "dQw4w9WgXcQ", target: "ko", offset: 100, audio: wavB64(6), context: ["earlier line"] });
  assert.equal(res.status, 200);
  assert.equal(runs[0].model, "@cf/openai/whisper-large-v3-turbo");
  assert.equal(runs[0].input.vad_filter, true);
  assert.equal(runs[0].input.initial_prompt, "earlier line");
  assert.equal(data.language, "en");
  assert.equal(data.engine, "claude");
  // The original words come back as Claude corrected them from context.
  assert.deepEqual(data.segments.map((s) => [s.start, s.text]), [[100.5, "so here we are"], [103, "in front of the the elephants"]]);
  assert.equal(data.segments[0].translation, "자연스러운 so here we are");
  const payload = JSON.parse(claudeCalls[0].messages[0].content);
  assert.deepEqual(payload.context_before, [{ id: -1, text: "earlier line" }]);
  assert.equal(payload.fix_source, true, "speech lines: ask for the corrected wording");
  assert.ok(claudeCalls[0].output_config.format.schema.properties.cues.items.required.includes("source"));
  assert.equal(runs[0].input.beam_size, 5, "live listening stays quick");
  assert.equal(runs[0].input.initial_prompt, "earlier line");
  assert.equal(claudeCalls[0].output_config.effort, "low");
  assert.equal(env.TRANSLATIONS.store.get(`audio:${new Date().toISOString().slice(0, 10)}`), "6");
});

test("listen: without the AI key the site translates; checks input and limits", async () => {
  const { env } = aiEnv({ ANTHROPIC_API_KEY: "" });
  const ok = await listenCall(env, { target: "ko", offset: 0, audio: wavB64(3) });
  assert.equal(ok.data.engine, null);
  assert.equal(ok.data.segments[0].translation, "");

  assert.equal((await listenCall(env, { target: "ko", audio: bytesToBase64(new Uint8Array([1, 2, 3])) })).res.status, 400);
  assert.equal((await listenCall(env, { target: "ko", audio: wavB64(120) })).res.status, 413);
  assert.equal((await listenCall(env, { target: "xx", audio: wavB64(3) })).res.status, 400);

  env.TRANSLATIONS.store.set(`audio:${new Date().toISOString().slice(0, 10)}`, String(180 * 60));
  const daily = await listenCall(env, { target: "ko", audio: wavB64(3) });
  assert.equal(daily.res.status, 429);
  assert.equal(daily.data.code, "daily");

  const noAI = await listenCall(makeEnv(), { target: "ko", audio: wavB64(3) });
  assert.equal(noAI.data.code, "no_ai");
});

test("listen: whole files are translated more carefully than live listening", async () => {
  claudeCalls = []; claudeMode = "ok";
  const { env } = aiEnv();
  await listenCall(env, { v: "dQw4w9WgXcQ", target: "ko", offset: 0, audio: wavB64(6), quality: "file", lang: "en" });
  assert.equal(claudeCalls[0].output_config.effort, "medium");
});

test("listen: made-up credits are dropped; a whole file is heard again without the voice filter to fill gaps", async () => {
  claudeCalls = []; claudeMode = "ok";
  const runs = [];
  const env = makeEnv({
    AI: {
      async run(model, input) {
        runs.push(input.vad_filter);
        // The 60 s piece is heard in ~10 s parts; only the first part of each pass has these lines.
        if (runs.filter((v) => v === input.vad_filter).length > 1) return { transcription_info: { language: "ru" }, segments: [] };
        if (input.vad_filter) return { transcription_info: { language: "ru" }, segments: [
          { start: 10, end: 12, text: "Редактор субтитров А.Семкин", no_speech_prob: 0.1 },
          { start: 40, end: 42, text: "Верно", no_speech_prob: 0.2 },
        ] };
        return { transcription_info: { language: "ru" }, segments: [
          { start: 2, end: 7, text: "Прощай навеки, последняя любовь", no_speech_prob: 0.7 },
          { start: 8, end: 13, text: "Город уснул, и только мы с тобой", no_speech_prob: 0.75 },
          { start: 14, end: 19, text: "Субтитры сделал DimaTorzok", no_speech_prob: 0.5 },
        ] };
      },
    },
    FILE_ASR: "whisper", // files heard by Whisper (as when Nova-3 fails)
  });
  const { data } = await listenCall(env, { target: "ru", offset: 0, audio: wavB64(60), lang: "ru", quality: "file" });
  assert.ok(runs.length >= 10 && runs.indexOf(false) === runs.length / 2 && runs.every((v, i) => v === (i < runs.length / 2)), "heard twice, in parts");
  // Lyrics from the second listen fill the gaps; what the first heard stays; made-up credits go.
  assert.deepEqual(data.segments.map((s) => s.text), ["Прощай навеки, последняя любовь", "Город уснул, и только мы с тобой", "Верно"]);
  assert.equal(env.TRANSLATIONS.store.get(`audio:${new Date().toISOString().slice(0, 10)}`), "120", "both listens count toward the daily minutes");
});


test("captions fetched once are kept: translating works while YouTube turns the server away", async () => {
  claudeCalls = []; claudeMode = "ok";
  const env = makeEnv();
  youtubeBlocks = true;
  const blocked = await call(env, "/api/translate?v=blockedvid1&target=ko");
  assert.equal(blocked.events.at(-1).code, "captions");
  youtubeBlocks = false;
  const caps = await call(env, "/api/captions?v=blockedvid1");
  assert.equal(caps.res.status, 200);
  assert.ok(env.TRANSLATIONS.store.has("cap3:blockedvid1::"), "kept in KV");
  youtubeBlocks = true;
  const ok = await call(env, "/api/translate?v=blockedvid1&target=ko");
  assert.equal(ok.events.at(-1).type, "result");
  assert.equal(ok.events.at(-1).result.segments.length > 0, true);
  youtubeBlocks = false;
});

test("buildCues: a lone early line doesn't make the cue start long before the words", async () => {
  const { buildCues } = await import("../../worker/claude.js");
  const segs = [{ start: 0.4, duration: 2, text: "A" }, { start: 33.2, duration: 2.3, text: "город приходит" }, { start: 35.5, duration: 6, text: "вечер За окном" }];
  const [cue] = buildCues(segs, [{ from: 0, to: 2, text: "도시에 저녁이 찾아와" }]);
  assert.equal(cue.start, 33.2);
  assert.equal(Math.round((cue.start + cue.duration) * 10) / 10, 41.5);
});


test("listen: the title is a hint for recognition and translation", async () => {
  claudeCalls = []; claudeMode = "ok";
  const { env, runs } = aiEnv();
  await listenCall(env, { target: "ko", offset: 0, audio: wavB64(6), context: ["Город уснул"], title: "Прощай Навеки" });
  assert.equal(runs[0].input.initial_prompt, "Прощай Навеки. Город уснул");
  assert.equal(JSON.parse(claudeCalls[0].messages[0].content).video_title, "Прощай Навеки");
});

test("speech cues: lines are joined only when close together (≤0.3 s apart, ≤6 s in all)", async () => {
  const segs = [
    { start: 10.0, duration: 1.8, text: "Сказочный праздник лета" },
    { start: 12.0, duration: 2.4, text: "был прекрасен и чист," }, // 0.2 s after: may join
    { start: 15.2, duration: 1.3, text: "как ты, как ты." },        // 0.8 s after: may not
  ];
  const asked = [];
  const replies = [
    [{ from: 0, to: 1, text: "동화 같던 여름날의 축제는\n아름답고 순수했지", source: "Сказочный праздник лета был прекрасен и чист," },
     { from: 1, to: 2, text: "bad", source: "bad" }], // line 1 already taken: refused
    [{ from: 1, to: 2, text: "bad", source: "bad" }], // asked again for line 2: joins across 0.8 s, refused
    [{ from: 2, to: 2, text: "너처럼, 너처럼", source: "как ты, как ты." }],
  ];
  const client = { beta: { messages: { create: async (req) => {
    asked.push(JSON.parse(req.messages[0].content));
    return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ cues: replies.shift() }) }] };
  } } } };
  const out = await translateWithClaude(client, segs, "ko", "ru", { fixSource: true, maxCueLines: 3, maxGap: 0.3, maxSpan: 6 });
  assert.deepEqual(asked[0].translate[1], { id: 1, text: "был прекрасен и чист,", start: 12, end: 14.4 }, "lines carry their times");
  assert.equal(asked[2].max_lines_per_cue, 1, "last try: one cue per line");
  assert.deepEqual(out.map((c) => [c.start, c.translation]), [[10, "동화 같던 여름날의 축제는\n아름답고 순수했지"], [15.2, "너처럼, 너처럼"]]);
});

test("listen: a song stretch is heard once without the voice filter, the title as its only hint, sung lines kept", async () => {
  claudeCalls = []; claudeMode = "ok";
  const runs = [];
  const env = makeEnv({
    AI: {
      async run(model, input) {
        runs.push(input);
        return { transcription_info: { language: "ru" }, segments: [
          // Sung over music: unsure and "no speech" high, which the speech rule drops.
          { start: 1, end: 4, text: "Мы ждём перемен", no_speech_prob: 0.7, avg_logprob: -1.1 },
          { start: 5, end: 8, text: "earlier line", no_speech_prob: 0.5, avg_logprob: -0.5 }, // echo of the hint
          { start: 9, end: 11, text: "♪ ♪", no_speech_prob: 0.5, avg_logprob: -0.5 },
          { start: 12, end: 14, text: "Субтитры сделал DimaTorzok", no_speech_prob: 0.2, avg_logprob: -0.3 },
          { start: 15, end: 17, text: "шум", no_speech_prob: 0.95, avg_logprob: -1.6 },
        ] };
      },
    },
  });
  const { data } = await listenCall(env, { target: "ko", offset: 100, audio: wavB64(12), quality: "song", lang: "ru", title: "Асса", context: ["earlier line"] });
  assert.equal(runs.length, 1, "one pass");
  assert.equal(runs[0].vad_filter, false);
  assert.equal(runs[0].hallucination_silence_threshold, undefined, "music is not silence");
  assert.equal(runs[0].initial_prompt, "Асса");
  assert.equal(runs[0].beam_size, 8);
  assert.deepEqual(data.segments.map((s) => s.start), [101]);
  assert.equal(env.TRANSLATIONS.store.get(`audio:${new Date().toISOString().slice(0, 10)}`), "12", "counted once");
});

test("listen: a whole file is heard by Nova-3 and Whisper together; gaps filled from each other, Claude sees both wordings", async () => {
  claudeCalls = []; claudeMode = "ok";
  const runs = [];
  const nova = { results: { channels: [{ detected_language: "ru", alternatives: [{ words: [
    { word: "привет", punctuated_word: "Привет,", start: 1.0, end: 1.4, confidence: 0.98 },
    { word: "друг", punctuated_word: "друг.", start: 1.5, end: 1.9, confidence: 0.95 },
    { word: "как", punctuated_word: "Как", start: 4.0, end: 4.2, confidence: 0.9 },
    { word: "дела", punctuated_word: "дела?", start: 4.3, end: 4.7, confidence: 0.9 },
    { word: "ммм", start: 8.0, end: 8.3, confidence: 0.1 }, // noise taken for a word
  ] }] }] } };
  let novaFails = false;
  const env = makeEnv({
    AI: {
      async run(model, input) {
        runs.push({ model, input });
        if (model === "@cf/deepgram/nova-3") { if (novaFails) throw new Error("bad language"); return nova; }
        return { transcription_info: { language: "ru" }, segments: [
          { start: 1.0, end: 1.9, text: "Привет, друк.", no_speech_prob: 0.1 }, // same moment, worded differently
          { start: 6, end: 7, text: "только Whisper", no_speech_prob: 0.1 }, // Nova-3 missed this
        ] };
      },
    },
  });
  const { data } = await listenCall(env, { target: "ko", offset: 60, audio: wavB64(10), quality: "file", lang: "ru" });
  const nv = runs.filter((r) => r.model === "@cf/deepgram/nova-3");
  assert.equal(nv.length, 1);
  assert.equal(nv[0].input.language, "ru");
  assert.equal(nv[0].input.audio.contentType, "audio/wav");
  assert.ok(runs.some((r) => r.model === "@cf/openai/whisper-large-v3-turbo"));
  assert.equal(data.asr, "nova-3+whisper");
  assert.deepEqual(data.segments.map((s) => s.start), [61, 64, 66]);
  const lines = JSON.parse(claudeCalls[0].messages[0].content).translate;
  assert.equal(lines[0].heard_also, "Привет, друк.");
  assert.equal(lines[1].heard_also, undefined);
  assert.equal(env.TRANSLATIONS.store.get(`audio:${new Date().toISOString().slice(0, 10)}`), "30", "three listens");

  runs.length = 0; novaFails = true;
  const back = await listenCall(env, { target: "ko", offset: 0, audio: wavB64(10), quality: "file", lang: "ru" });
  assert.equal(back.data.asr, "whisper");

  // Live listening and Chinese stay on Whisper only.
  runs.length = 0; novaFails = false;
  await listenCall(env, { target: "ko", offset: 0, audio: wavB64(10), lang: "ru" });
  await listenCall(env, { target: "ko", offset: 0, audio: wavB64(10), lang: "zh", quality: "file" });
  assert.ok(runs.every((r) => r.model !== "@cf/deepgram/nova-3"));
});

test("listen: Whisper hears a whole file's piece in ~10 s parts cut at pauses; times are put back in place", async () => {
  claudeCalls = []; claudeMode = "ok";
  // 30 s: talk, with a pause at 9-9.5 s and 18-18.6 s.
  const x = new Float32Array(30 * 16000).map((_, i) => 0.3 * Math.sin(i / 3));
  for (const [a, b] of [[9, 9.5], [18, 18.6]]) x.fill(0, a * 16000, b * 16000);
  const seen = [];
  const env = makeEnv({
    FILE_ASR: "whisper",
    AI: {
      async run(model, input) {
        const sec = (atob(input.audio).length - 44) / 32000;
        if (input.vad_filter) seen.push(+sec.toFixed(2));
        return { transcription_info: { language: "ru" }, segments: input.vad_filter
          ? [{ start: 1, end: 2, text: `часть ${seen.length}`, no_speech_prob: 0.1, words: [{ word: " часть", start: 1, end: 1.5 }, { word: ` ${seen.length}`, start: 1.5, end: 2 }] }] : [] };
      },
    },
  });
  const { data } = await listenCall(env, { target: "ru", offset: 100, audio: bytesToBase64(encodeWav(x)), quality: "file", lang: "ru" });
  assert.equal(seen.length, 3);
  const cut1 = seen[0], cut2 = seen[0] + seen[1];
  assert.ok(cut1 >= 9 && cut1 <= 9.5 && cut2 >= 18 && cut2 <= 18.6, `cut inside the pauses: ${seen}`);
  // Each part's line (1 s into it) lands 1 s after where that part starts in the file.
  const want = [101, 101 + cut1, 101 + cut2];
  assert.equal(data.segments.length, 3);
  data.segments.forEach((s, k) => assert.ok(Math.abs(s.start - want[k]) < 0.05, `${s.start} vs ${want[k]}`));
});
