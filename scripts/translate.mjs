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
import { translateVideoWith } from "../assets/engine.js";
import { getCaptions } from "./youtube.mjs";

// The YouTube -> Google translation steps live in assets/engine.js so the site
// (via the Cloudflare Worker) and this job translate the same way.
export function translateVideo(input, target, engine = "auto", log = console.log) {
  return translateVideoWith(getCaptions, input, target, engine, log);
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
