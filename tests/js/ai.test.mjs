import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../worker/worker.js";
import { RETRY } from "../../worker/settings.js";
import { BATCH } from "../../worker/claude.js";
RETRY.delayMs = 1;

// 150 caption lines in English for "longvideo01", Korean captions for "korean00001".
const lines = (n, word) => [...Array(n)].map((_, i) => `<text start="${i * 2}" dur="2">${word} ${i}</text>`).join("");
let claudeCalls = [], claudeMode = "ok";
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  if (url.startsWith("https://www.youtube.com/oembed")) return Response.json({ title: "Test video" });
  if (url.startsWith("https://www.youtube.com/watch")) return new Response(`"INNERTUBE_API_KEY": "K"`);
  if (url.includes("/youtubei/v1/player")) {
    const id = JSON.parse(init.body).videoId;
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
    const text = JSON.stringify({ translations: items.map((t) => ({ id: t.id, text: `자연스러운 ${t.text}` })) });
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
