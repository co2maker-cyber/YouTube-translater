import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../worker/worker.js";

const store = new Map();
globalThis.caches = { default: { match: async (r) => store.get(r.url)?.clone(), put: async (r, res) => store.set(r.url, res) } };

const XML_EN = `<?xml version="1.0"?><transcript><text start="0.5" dur="2">Hello &amp;amp; welcome</text><text start="2.5" dur="1.5">it&amp;#39;s <b>fine</b></text></transcript>`;
const XML_KO = `<transcript><text start="0.5" dur="2">안녕하세요, 환영합니다</text><text start="2.5" dur="1.5">괜찮아요</text></transcript>`;
let calls = [];
globalThis.fetch = async (url, init = {}) => {
  url = String(url); calls.push(url);
  if (url.startsWith("https://www.youtube.com/watch")) return new Response(`..."INNERTUBE_API_KEY": "KEY123"...`);
  if (url.includes("/youtubei/v1/player")) {
    const body = JSON.parse(init.body);
    if (body.videoId === "nocaptions1") return Response.json({ playabilityStatus: { status: "OK" } });
    return Response.json({
      playabilityStatus: { status: "OK" },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: [
        { baseUrl: "https://yt/tt?lang=en&kind=asr&fmt=srv3", languageCode: "en", kind: "asr", isTranslatable: true, name: { runs: [{ text: "English (auto)" }] } },
        { baseUrl: "https://yt/tt?lang=en&fmt=srv3", languageCode: "en", isTranslatable: true, name: { runs: [{ text: "English" }] } },
      ] } },
    });
  }
  if (url.startsWith("https://yt/tt")) return new Response(url.includes("tlang=ko") ? XML_KO : XML_EN);
  throw new Error("unexpected " + url);
};

const call = (path, origin = "https://example.github.io") =>
  worker.fetch(new Request("https://w.dev" + path, { headers: { Origin: origin } }), {});

test("returns parsed captions with YouTube translation and CORS", async () => {
  calls = [];
  const r = await call("/captions?v=dQw4w9WgXcQ&tlang=ko");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), "*");
  const d = await r.json();
  assert.equal(d.source_lang, "en");
  assert.equal(d.translated_to, "ko");
  assert.deepEqual(d.segments[0], { start: 0.5, duration: 2, text: "Hello & welcome", translation: "안녕하세요, 환영합니다" });
  assert.equal(d.segments[1].text, "it's fine");
  assert.ok(calls.some((u) => u === "https://yt/tt?lang=en"), "manual track preferred, srv3 stripped");
  assert.equal(d.tracks.length, 2);
  assert.ok(!("baseUrl" in d.tracks[0]));
});

test("serves repeated requests from cache", async () => {
  calls = [];
  const r = await call("/captions?v=dQw4w9WgXcQ&tlang=ko");
  assert.equal(r.status, 200);
  assert.equal(calls.length, 0);
});

test("validates input and reports missing captions", async () => {
  assert.equal((await call("/captions?v=bad")).status, 400);
  assert.equal((await call("/captions?v=dQw4w9WgXcQ&tlang=<x>")).status, 400);
  assert.equal((await call("/nope")).status, 404);
  const r = await call("/captions?v=nocaptions1");
  assert.equal(r.status, 404);
  assert.match((await r.json()).error, /자막/);
  const opt = await worker.fetch(new Request("https://w.dev/captions", { method: "OPTIONS" }), {});
  assert.equal(opt.status, 204);
});

test("ALLOWED_ORIGINS restricts CORS", async () => {
  const env = { ALLOWED_ORIGINS: "https://a.github.io" };
  const ok = await worker.fetch(new Request("https://w.dev/health", { headers: { Origin: "https://a.github.io" } }), env);
  assert.equal(ok.headers.get("Access-Control-Allow-Origin"), "https://a.github.io");
  const no = await worker.fetch(new Request("https://w.dev/health", { headers: { Origin: "https://evil.com" } }), env);
  assert.notEqual(no.headers.get("Access-Control-Allow-Origin"), "https://evil.com");
});
