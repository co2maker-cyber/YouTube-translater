import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../worker/worker.js";

const ORIGIN = "https://co2maker-cyber.github.io";
const ENV = { ANTHROPIC_API_KEY: "sk-ant-site", ALLOWED_ORIGINS: ORIGIN, CLAUDE_MODEL: "claude-opus-5-5" };

let sent = [];
function sse(text, stop = "end_turn") {
  const ev = (t, d) => `event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`;
  const msg = { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } };
  return ev("message_start", { message: msg }) + ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
    + ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } }) + ev("content_block_stop", { index: 0 })
    + ev("message_delta", { delta: { stop_reason: stop }, usage: { output_tokens: 3 } }) + ev("message_stop", {});
}
let reply = () => new Response(sse(JSON.stringify({ translations: [{ id: 3, text: " 안녕 " }, { id: 99, text: "extra" }] })), { headers: { "content-type": "text/event-stream" } });
globalThis.fetch = async (url, init) => {
  assert.match(String(url), /\/v1\/messages/);
  sent.push({ body: JSON.parse(init.body), headers: new Headers(init.headers) });
  return reply();
};

const post = (body, { origin = ORIGIN, env = ENV, ip = "1.2.3.4" } = {}) =>
  worker.fetch(new Request("https://w.dev/translate", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "CF-Connecting-IP": ip }, body: JSON.stringify(body),
  }), env);
const PAYLOAD = { source_language: "English", target_language: "Korean", context: [], translate: [{ id: 3, text: "hi" }] };

test("translates with the site key and only returns requested ids", async () => {
  sent = [];
  const r = await post(PAYLOAD);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.deepEqual(await r.json(), { translations: [{ id: 3, text: "안녕" }] });
  const h = sent[0].headers;
  assert.ok(h.get("x-api-key") === "sk-ant-site" || h.get("authorization") === "Bearer sk-ant-site");
  assert.equal(sent[0].body.model, "claude-opus-5-5");
  assert.equal(sent[0].body.fallbacks, "default");
  assert.deepEqual(JSON.parse(sent[0].body.messages[0].content).translate, [{ id: 3, text: "hi" }]);
});

test("health says whether the site key is set", async () => {
  const h = async (env) => (await worker.fetch(new Request("https://w.dev/health"), env)).json();
  assert.equal((await h(ENV)).claude, true);
  assert.equal((await h({})).claude, false);
});

test("refuses without key, other sites, bad input, and over the rate limit", async () => {
  sent = [];
  assert.equal((await post(PAYLOAD, { env: { ALLOWED_ORIGINS: ORIGIN } })).status, 503);
  assert.equal((await post(PAYLOAD, { origin: "https://evil.example" })).status, 403);
  assert.equal((await post(PAYLOAD, { origin: "" })).status, 403);
  const many = Array.from({ length: 81 }, (_, i) => ({ id: i, text: "x" }));
  assert.equal((await post({ ...PAYLOAD, translate: many })).status, 400);
  assert.equal((await post({ ...PAYLOAD, translate: [{ id: 1, text: "x".repeat(1001) }] })).status, 400);
  assert.equal((await post({ ...PAYLOAD, translate: [] })).status, 400);
  assert.equal(sent.length, 0);

  const seen = [];
  const limiter = { limit: async ({ key }) => { seen.push(key); return { success: seen.length <= 1 }; } };
  const env = { ...ENV, TRANSLATE_LIMITER: limiter };
  assert.equal((await post(PAYLOAD, { env })).status, 200);
  const r = await post(PAYLOAD, { env });
  assert.equal(r.status, 429);
  assert.match((await r.json()).error, /너무 많습니다/);
  assert.deepEqual(seen, ["1.2.3.4", "1.2.3.4"]);
});

test("hides upstream auth errors and reports refusals", async () => {
  reply = () => Response.json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, { status: 401 });
  let r = await post(PAYLOAD);
  assert.equal(r.status, 502);
  assert.doesNotMatch((await r.json()).error, /x-api-key/);
  reply = () => new Response(sse("", "refusal"), { headers: { "content-type": "text/event-stream" } });
  r = await post(PAYLOAD);
  assert.match((await r.json()).error, /거절/);
});
