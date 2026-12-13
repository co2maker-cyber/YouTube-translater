// Translation queue job, run by .github/workflows/translate.yml:
//   node scripts/translate.mjs <YouTube link> <target language> [auto|youtube|google]
//
// Fetches the captions (their language is detected from the caption track),
// translates them with YouTube's own translation or Google Translate, and writes
//   data/<videoId>.<target>.json   the result the site loads
//   data/index.json                the list of translated videos shown on the site
// The workflow then commits data/ so GitHub Pages serves it.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { extractVideoId, LANGUAGES, translateWithGoogle } from "../assets/engine.js";
import { getCaptions } from "./youtube.mjs";

const base = (code) => (code || "").split("-")[0].toLowerCase();

// engine: "auto" tries YouTube's translation and falls back to Google;
// "youtube" or "google" uses only that one.
export async function translateVideo(input, target, engine = "auto", log = console.log) {
  const videoId = extractVideoId(input);
  if (!LANGUAGES[target]) throw new Error(`지원하지 않는 언어입니다: ${target}`);
  if (!["auto", "youtube", "google"].includes(engine)) throw new Error(`알 수 없는 번역 방식입니다: ${engine}`);

  log(`자막 가져오는 중: ${videoId}`);
  let data;
  if (engine !== "google") {
    try {
      data = await getCaptions(videoId, "", target);
    } catch (e) {
      // Only a track YouTube can't translate is worth retrying with Google.
      if (engine === "youtube" || !/자동 번역을 지원하지/.test(e.message)) throw e;
      log("YouTube 자동번역을 쓸 수 없어 Google 번역으로 바꿉니다.");
    }
  }
  data = data || (await getCaptions(videoId, "", ""));
  const source = data.source_lang;
  const segments = data.segments;
  log(`자막 ${segments.length}줄, 원문 언어: ${source} (자막에서 인식)`);

  let used;
  if (base(source) === base(target)) {
    // Already in the target language: show the captions as they are.
    for (const s of segments) s.translation = s.text;
    used = "none";
  } else if (data.translated_to && segments.some((s) => s.translation)) {
    used = "youtube";
  } else {
    if (engine === "youtube") throw new Error("YouTube 자동번역 결과가 비어 있습니다. 번역 방식을 auto나 google로 바꿔 보세요.");
    log(`Google 번역으로 ${target} 번역`);
    await translateWithGoogle(segments, target, (d, t) => log(`  번역 ${d}/${t}`), base(source) || "auto");
    used = "google";
  }
  return { video_id: videoId, source_lang: source, target_lang: target, engine: used, segments };
}

async function videoTitle(videoId) {
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=https://www.youtube.com/watch?v=${videoId}`);
    return r.ok ? (await r.json()).title : null;
  } catch { return null; }
}

export async function save(result, dir = "data", title = null) {
  await mkdir(dir, { recursive: true });
  const file = `${result.video_id}.${result.target_lang}.json`;
  await writeFile(join(dir, file), JSON.stringify(result) + "\n");
  const indexPath = join(dir, "index.json");
  let index = [];
  try { index = JSON.parse(await readFile(indexPath, "utf8")); } catch { /* first video */ }
  index = index.filter((e) => !(e.video_id === result.video_id && e.target_lang === result.target_lang));
  index.unshift({
    video_id: result.video_id, target_lang: result.target_lang, engine: result.engine,
    title, lines: result.segments.length, updated: new Date().toISOString(),
  });
  await writeFile(indexPath, JSON.stringify(index, null, 1) + "\n");
  return file;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [input, target = "ko", engine = "auto"] = process.argv.slice(2);
  try {
    const result = await translateVideo(input, target, engine);
    const file = await save(result, "data", await videoTitle(result.video_id));
    console.log(`저장했습니다: data/${file}`);
  } catch (e) {
    console.error(`::error::${e.message || e}`);
    process.exit(1);
  }
}
