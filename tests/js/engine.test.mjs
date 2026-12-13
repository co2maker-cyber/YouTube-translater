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

test("vendored Claude SDK sends the expected request", async () => {
  const { default: Anthropic } = await import("../../assets/vendor/anthropic-sdk.js");
  for (const k of ["AuthenticationError", "RateLimitError", "APIConnectionError", "APIError"]) assert.equal(typeof Anthropic[k], "function");
  let body, headers;
  const fetch = async (url, init) => {
    body = JSON.parse(init.body); headers = new Headers(init.headers);
    const ev = (t, d) => `event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`;
    const msg = { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } };
    const sse = ev("message_start", { message: msg }) + ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
      + ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: '{"translations":[]}' } }) + ev("content_block_stop", { index: 0 })
      + ev("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }) + ev("message_stop", {});
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  };
  const client = new Anthropic({ apiKey: "sk-test", dangerouslyAllowBrowser: true, fetch });
  const msg = await client.beta.messages.stream({
    model: "claude-opus-5-5", max_tokens: 10, messages: [{ role: "user", content: "x" }],
    output_config: { effort: "low" }, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
  }).finalMessage();
  assert.equal(msg.content[0].text, '{"translations":[]}');
  assert.equal(body.fallbacks, "default");
  assert.equal(body.stream, true);
  assert.match(headers.get("anthropic-beta"), /server-side-fallback-2026-07-01/);
  assert.equal(headers.get("anthropic-dangerous-direct-browser-access"), "true");
});
