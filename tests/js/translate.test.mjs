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
function mockFetch() {
  globalThis.fetch = async (url, init = {}) => {
    url = String(url); calls.push(url);
    if (url.startsWith("https://www.youtube.com/watch")) return new Response(`..."INNERTUBE_API_KEY": "KEY123"...`);
    if (url.includes("/youtubei/v1/player")) {
      const body = JSON.parse(init.body);
      if (body.videoId === "nocaptions1") return Response.json({ playabilityStatus: { status: "OK" } });
      if (body.videoId === "blocked0001") return Response.json({ playabilityStatus: { status: "LOGIN_REQUIRED" } });
      if (body.videoId === "notransl001") return Response.json({
        playabilityStatus: { status: "OK" },
        captions: { playerCaptionsTracklistRenderer: { captionTracks: [
          { baseUrl: "https://yt/tt?lang=ja", languageCode: "ja", isTranslatable: false, name: { simpleText: "Japanese" } },
        ] } },
      });
      return Response.json({
        playabilityStatus: { status: "OK" },
        captions: { playerCaptionsTracklistRenderer: { captionTracks: [
          { baseUrl: "https://yt/tt?lang=en&kind=asr&fmt=srv3", languageCode: "en", kind: "asr", isTranslatable: true, name: { runs: [{ text: "English (auto)" }] } },
          { baseUrl: "https://yt/tt?lang=en&fmt=srv3", languageCode: "en", isTranslatable: true, name: { runs: [{ text: "English" }] } },
        ] } },
      });
    }
    if (url.startsWith("https://yt/tt")) {
      if (url.includes("tlang=ja")) return new Response("", { status: 429 }); // YouTube rate-limits auto-translation
      return new Response(url.includes("tlang=ko") ? XML_KO : XML_EN);
    }
    if (url.startsWith("https://translate.googleapis.com/")) {
      const p = new URL(url).searchParams;
      return Response.json([[[`G(${p.get("sl")}):${p.get("q")}`, ""]], null, p.get("sl")]);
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

test("translateVideo detects the language and picks YouTube, then Google", async () => {
  mockFetch();
  const quiet = () => {};
  const y = await translateVideo("https://youtu.be/dQw4w9WgXcQ", "ko", "auto", quiet);
  assert.equal(y.source_lang, "en");
  assert.equal(y.engine, "youtube");
  assert.equal(y.segments[1].translation, "괜찮아요");

  const g = await translateVideo("dQw4w9WgXcQ", "ko", "google", quiet);
  assert.equal(g.engine, "google");
  assert.equal(g.segments[0].translation, "G(en):Hello & welcome");

  // YouTube can't translate this track: auto falls back to Google with the detected language.
  const f = await translateVideo("notransl001", "ko", "auto", quiet);
  assert.equal(f.source_lang, "ja");
  assert.equal(f.engine, "google");
  assert.match(f.segments[0].translation, /^G\(ja\):/);
  await assert.rejects(translateVideo("notransl001", "ko", "youtube", quiet), /자동 번역/);

  // YouTube answers 429 to its auto-translation only: auto keeps the captions and uses Google.
  const rl = await translateVideo("dQw4w9WgXcQ", "ja", "auto", quiet);
  assert.equal(rl.engine, "google");
  assert.match(rl.segments[0].translation, /^G\(en\):Hello/);
  await assert.rejects(translateVideo("dQw4w9WgXcQ", "ja", "youtube", quiet), /자동번역을 가져오지 못했습니다/);

  // Same language: shown as is.
  const same = await translateVideo("dQw4w9WgXcQ", "en", "auto", quiet);
  assert.equal(same.engine, "none");
  assert.equal(same.segments[0].translation, "Hello & welcome");

  await assert.rejects(translateVideo("dQw4w9WgXcQ", "xx", "auto", quiet), /언어/);
  await assert.rejects(translateVideo("dQw4w9WgXcQ", "ko", "claude", quiet), /번역 방식/);
});

test("save writes the result and keeps one index entry per video and language", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ytt-"));
  const r = { video_id: "dQw4w9WgXcQ", target_lang: "ko", engine: "google", segments: [{ text: "a" }] };
  await save(r, dir, "Title");
  await save({ ...r, target_lang: "ja" }, dir, "Title");
  await save(r, dir, "Title 2");
  const index = JSON.parse(await readFile(join(dir, "index.json"), "utf8"));
  assert.deepEqual(index.map((e) => [e.target_lang, e.title]), [["ko", "Title 2"], ["ja", "Title"]]);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "dQw4w9WgXcQ.ko.json"), "utf8")), r);
});

test("auto-generated captions are cut again at the speaker's pauses (srv3 word timings)", async () => {
  const { parseSrv3Words, regroupWords } = await import("../../scripts/youtube.mjs");
  const xml = `<timedtext format="3"><body><w t="0" id="1"/>
<p t="399" d="32761" w="1"><s ac="0">A</s></p>
<p t="33160" d="8600" w="1"><s ac="0">город</s><s t="700"> приходит</s><s t="1400"> вечер</s><s t="2300"> За</s><s t="2700"> окном</s><s t="3300"> уже</s></p>
<p t="35470" d="10" w="1" a="1">
</p>
<p t="36800" d="6000" w="1"><s>третий</s><s t="600"> день</s><s t="1200"> ноябрь</s><s t="4800"> я</s><s t="5400"> зажигаю</s></p>
<p t="50000" d="3000"><s>我们</s><s t="400">今天</s><s t="800">去</s></p></body></timedtext>`;
  const lines = regroupWords(parseSrv3Words(xml));
  assert.deepEqual(lines.map((l) => [l.start, l.text]), [
    [0.399, "A"],
    [33.16, "город приходит вечер"], // over 4 s: cut at the longest gap (a breath)
    [35.46, "За окном уже третий день ноябрь"], // across two YouTube lines
    [41.6, "я зажигаю"], // after a 3.6 s pause
    [50, "我们今天去"],
  ]);
  assert.ok(lines.every((l) => l.duration > 0 && l.duration <= 4.5));
});
