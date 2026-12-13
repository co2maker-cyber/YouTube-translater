// Translation queue job, run by .github/workflows/translate.yml:
//   node scripts/translate.mjs <YouTube link> <target language> [auto|claude|youtube|google]
//
// Fetches the captions, translates them (Claude with the ANTHROPIC_API_KEY
// repository secret, or YouTube's/Google's free translation), and writes
//   data/<videoId>.<target>.json   the result the site loads
//   data/index.json                the list of translated videos shown on the site
// The workflow then commits data/ so GitHub Pages serves it.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { extractVideoId, LANGUAGES, translateWithClaude, translateWithGoogle } from "../assets/engine.js";
import { getCaptions } from "./youtube.mjs";

export async function translateVideo(input, target, engine = "auto", env = process.env, log = console.log) {
  const videoId = extractVideoId(input);
  if (!LANGUAGES[target]) throw new Error(`지원하지 않는 언어입니다: ${target}`);
  if (engine === "auto") engine = env.ANTHROPIC_API_KEY ? "claude" : "youtube";
  if (engine === "claude" && !env.ANTHROPIC_API_KEY) throw new Error("Claude 번역을 쓰려면 저장소 비밀값 ANTHROPIC_API_KEY를 넣으세요.");

  log(`자막 가져오는 중: ${videoId}`);
  const data = await getCaptions(videoId, "", engine === "youtube" ? target : "");
  const segments = data.segments;
  log(`자막 ${segments.length}줄 (${data.source_lang}), ${engine}로 ${target} 번역`);

  const progress = (d, t) => log(`  번역 ${d}/${t}`);
  if (engine === "claude") {
    await translateWithClaude(segments, target, data.source_lang, { apiKey: env.ANTHROPIC_API_KEY, model: env.CLAUDE_MODEL }, progress);
  } else if (engine === "google") {
    await translateWithGoogle(segments, target, progress);
  } else if (engine !== "youtube") {
    throw new Error(`알 수 없는 번역 방식입니다: ${engine}`);
  }
  return { video_id: videoId, source_lang: data.source_lang, target_lang: target, engine, segments };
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
