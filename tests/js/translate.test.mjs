import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCaptions } from "../../scripts/youtube.mjs";
import { translateVideo, save } from "../../scripts/translate.mjs";

const XML_EN = `<?xml version="1.0"?><transcript><text start="0.5" dur="2">Hello &amp;amp; welcome</text><text start="2.5" dur="1.5">it&amp;#39;s <b>fine</b></text></transcript>`;
const XML_KO = `<transcript><text start="0.5" dur="2">안녕하세요, 환영합니다</text><text start="2.5" dur="1.5">괜찮아요</text></transcript>`;
let calls = [];
let claudeBody = null;

function sse(text) {
  const ev = (t, d) => `event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`;
  const msg = { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } };
  return ev("message_start", { message: msg }) + ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
    + ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } }) + ev("content_block_stop", { index: 0 })
    + ev("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }) + ev("message_stop", {});
}

function mockFetch() {
  globalThis.fetch = async (url, init = {}) => {
    url = String(url); calls.push(url);
    if (url.startsWith("https://www.youtube.com/watch")) return new Response(`..."INNERTUBE_API_KEY": "KEY123"...`);
    if (url.includes("/youtubei/v1/player")) {
      const body = JSON.parse(init.body);
      if (body.videoId === "nocaptions1") return Response.json({ playabilityStatus: { status: "OK" } });
      if (body.videoId === "blocked0001") return Response.json({ playabilityStatus: { status: "LOGIN_REQUIRED" } });
      return Response.json({
        playabilityStatus: { status: "OK" },
        captions: { playerCaptionsTracklistRenderer: { captionTracks: [
          { baseUrl: "https://yt/tt?lang=en&kind=asr&fmt=srv3", languageCode: "en", kind: "asr", isTranslatable: true, name: { runs: [{ text: "English (auto)" }] } },
          { baseUrl: "https://yt/tt?lang=en&fmt=srv3", languageCode: "en", isTranslatable: true, name: { runs: [{ text: "English" }] } },
        ] } },
      });
    }
    if (url.startsWith("https://yt/tt")) return new Response(url.includes("tlang=ko") ? XML_KO : XML_EN);
    if (url.includes("/v1/messages")) {
      claudeBody = JSON.parse(init.body);
      const lines = JSON.parse(claudeBody.messages[0].content).translate;
      return new Response(sse(JSON.stringify({ translations: lines.map((l) => ({ id: l.id, text: `KO:${l.text}` })) })), { headers: { "content-type": "text/event-stream" } });
    }
    throw new Error("unexpected " + url);
  };
}

test("getCaptions parses captions and YouTube translation", async () => {
  mockFetch(); calls = [];
  const d = await getCaptions("dQw4w9WgXcQ", "", "ko");
  assert.equal(d.source_lang, "en");
  assert.equal(d.translated_to, "ko");
  assert.deepEqual(d.segments[0], { start: 0.5, duration: 2, text: "Hello & welcome", translation: "안녕하세요, 환영합니다" });
  assert.equal(d.segments[1].text, "it's fine");
  assert.ok(calls.includes("https://yt/tt?lang=en"), "manual track preferred, srv3 stripped");
});

test("getCaptions reports missing captions and blocks", async () => {
  mockFetch();
  await assert.rejects(getCaptions("nocaptions1", "", ""), /자막/);
  await assert.rejects(getCaptions("blocked0001", "", ""), /차단|로그인/);
});

test("translateVideo uses Claude with the repository key, else YouTube", async () => {
  mockFetch();
  const quiet = () => {};
  const r = await translateVideo("https://youtu.be/dQw4w9WgXcQ", "ko", "auto", { ANTHROPIC_API_KEY: "sk-test" }, quiet);
  assert.equal(r.engine, "claude");
  assert.equal(r.segments[0].translation, "KO:Hello & welcome");
  assert.equal(claudeBody.model, "claude-opus-5-5");

  const y = await translateVideo("dQw4w9WgXcQ", "ko", "auto", {}, quiet);
  assert.equal(y.engine, "youtube");
  assert.equal(y.segments[1].translation, "괜찮아요");

  await assert.rejects(translateVideo("dQw4w9WgXcQ", "ko", "claude", {}, quiet), /ANTHROPIC_API_KEY/);
  await assert.rejects(translateVideo("dQw4w9WgXcQ", "xx", "auto", {}, quiet), /언어/);
});

test("save writes the result and keeps one index entry per video and language", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ytt-"));
  const r = { video_id: "dQw4w9WgXcQ", target_lang: "ko", engine: "claude", segments: [{ text: "a" }] };
  await save(r, dir, "Title");
  await save({ ...r, target_lang: "ja" }, dir, "Title");
  await save(r, dir, "Title 2");
  const index = JSON.parse(await readFile(join(dir, "index.json"), "utf8"));
  assert.deepEqual(index.map((e) => [e.target_lang, e.title]), [["ko", "Title 2"], ["ja", "Title"]]);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "dQw4w9WgXcQ.ko.json"), "utf8")), r);
});
