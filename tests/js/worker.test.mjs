import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../worker/worker.js";
import { RETRY } from "../../worker/settings.js";
RETRY.delayMs = 1;

const XML = `<transcript><text start="0.5" dur="2">Hello &amp;amp; welcome</text></transcript>`;
let blockNext = 0; // how many upcoming watch-page requests YouTube refuses
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  if (url.startsWith("https://www.youtube.com/watch") && blockNext > 0) { blockNext--; return new Response("", { status: 429 }); }
  if (url.startsWith("https://www.youtube.com/watch")) return new Response(`"INNERTUBE_API_KEY": "K"`);
  if (url.includes("/youtubei/v1/player")) {
    if (JSON.parse(init.body).videoId === "nocaptions1") return Response.json({ playabilityStatus: { status: "OK" } });
    return Response.json({ playabilityStatus: { status: "OK" }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [
      { baseUrl: "https://yt/tt?lang=en", languageCode: "en", isTranslatable: true, name: { simpleText: "English" } },
    ] } } });
  }
  if (url.startsWith("https://yt/tt")) return url.includes("tlang=") ? new Response("", { status: 429 }) : new Response(XML);
  throw new Error("unexpected " + url);
};

const env = {
  ALLOWED_ORIGINS: "https://co2maker-cyber.github.io",
  ASSETS: { fetch: async (req) => new Response(`asset:${new URL(req.url).pathname}`) },
};
const get = (path, origin = "https://co2maker-cyber.github.io", method = "GET") =>
  worker.fetch(new Request("https://w.dev" + path, { method, headers: { Origin: origin } }), env, { waitUntil() {} });

test("relays captions with CORS for allowed sites", async () => {
  const r = await get("/api/captions?v=dQw4w9WgXcQ&tlang=ko");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), "https://co2maker-cyber.github.io");
  const d = await r.json();
  assert.equal(d.source_lang, "en");
  assert.equal(d.segments[0].text, "Hello & welcome");
  // YouTube refused its auto-translation: captions still come back, with the reason.
  assert.equal(d.translated_to, null);
  assert.match(d.translate_error, /차단/);
});

test("no CORS header for other sites", async () => {
  const r = await get("/api/health", "https://evil.example");
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), null);
});

test("validates input and passes YouTube errors through", async () => {
  assert.equal((await get("/api/captions?v=bad")).status, 400);
  assert.equal((await get("/api/captions?v=dQw4w9WgXcQ&lang=<x>")).status, 400);
  assert.equal((await get("/api/captions?v=dQw4w9WgXcQ", undefined, "POST")).status, 405);
  assert.equal((await get("/api/captions", undefined, "OPTIONS")).status, 204);
  const r = await get("/api/captions?v=nocaptions1");
  assert.equal(r.status, 404);
  assert.match((await r.json()).error, /자막/);
});

test("everything else is the site", async () => {
  assert.equal(await (await get("/assets/app.js")).text(), "asset:/assets/app.js");
});

test("retries when YouTube refuses a request, then gives up", async () => {
  blockNext = RETRY.tries - 1;
  assert.equal((await get("/api/captions?v=dQw4w9WgXcQ&lang=en")).status, 200);
  blockNext = RETRY.tries;
  const r = await get("/api/captions?v=dQw4w9WgXcQ&lang=ja");
  assert.equal(r.status, 429);
  assert.match((await r.json()).error, /차단/);
  blockNext = 0;
});

test("retries YouTube's bot check (login required) too", async () => {
  const orig = globalThis.fetch;
  let refused = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/youtubei/v1/player") && refused < 2) { refused++; return Response.json({ playabilityStatus: { status: "LOGIN_REQUIRED" } }); }
    return orig(url, init);
  };
  assert.equal((await get("/api/captions?v=dQw4w9WgXcQ&lang=de")).status, 200);
  assert.equal(refused, 2);
  globalThis.fetch = orig;
});
