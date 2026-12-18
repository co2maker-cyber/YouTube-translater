// Natural, spoken-style subtitle translation with Claude (runs in the Worker,
// with the site owner's ANTHROPIC_API_KEY secret).
//
// Lines go in batches. Each batch carries a few lines before and after it as
// read-only context, so sentences split across caption lines and across batch
// boundaries are translated as whole thoughts. A JSON schema makes every line
// come back exactly once, under its own id, so timing stays aligned.

import Anthropic from "@anthropic-ai/sdk";
import { LANGUAGES } from "../assets/engine.js";

export const BATCH = 60;
const CONTEXT_BEFORE = 6;
const CONTEXT_AFTER = 4;
const CONCURRENCY = 6; // batches translated at once (a long video takes rounds of these)

export const SYSTEM_PROMPT = `You are a professional film subtitler. You turn a video's caption lines into finished subtitles in the target language that read like the subtitles of a released movie, not like machine translation.

You get numbered caption lines from one video. Every id in "translate" must end up in exactly one subtitle cue.

Cues (timing):
- Auto-generated captions cut sentences in random places. Read "context_before", "translate" and "context_after" together to understand each full sentence first.
- Make each cue one natural unit of speech, like a movie subtitle: a short sentence or a clear phrase. Join consecutive caption lines into one cue with "from" and "to" (inclusive ids) when they are pieces of the same short sentence. Use from = to for a line that stands on its own.
- A cue covers at most 4 caption lines (or "max_lines_per_cue" when the request gives it) and at most about 4 seconds of speech: a longer cue shows words long before they are said or sung. Split a long sentence into several cues at natural pause points instead of making one huge cue.
- Cues must be in order, cover every id in "translate" exactly once, never overlap, and never include ids from "context_before" or "context_after" (those are for understanding only).
- Each cue's text must say what is said during its own lines, no more and no less, so it is on screen exactly while those words are heard. Do not move words or meaning into a neighbouring cue.
- Every cue must read as a complete, natural phrase on its own. Never end a cue on a dangling word that only makes sense with the next cue (e.g. "촛불을 켜면 내 앞엔" / "너의 사진이"). If the target language's word order can't be split where the lines split, join those lines into one cue instead, or rephrase each part so it stands on its own.
- Songs: one sung line (one phrase of the melody) is one cue.

How it should read:
- Write what a native speaker would actually say in this scene. Match the tone: casual stays casual, a lecture stays clear, jokes stay funny, slang becomes natural slang. Never translate word for word; rephrase freely while keeping the meaning.
- Subtitles are read in a second or two: keep them tight. Cut filler (um, uh, like, you know, I mean), stutters, false starts and repeated words. Condense wordy phrasing to its core meaning.
- At most 2 lines per cue, each at most about 18 Korean characters (about 40 Latin characters). If a cue is longer than one line, break it into 2 balanced lines with "\\n" at a natural phrase boundary.
- Two different speakers in one cue: put each on its own line starting with "- ".
- Keep names, brands and code as people would write them in the target language.
- Sound tags like [Music] or [Applause] become tags in the target language, e.g. [음악], [박수]. Song lyrics read naturally as lyrics.
- If a line is already in the target language, keep its meaning and just tidy it into subtitle form.
- A cue whose source is only filler or noise may have empty text; it will be dropped.

Korean subtitles in particular:
- Follow Korean film subtitle style: no period at the end of a sentence; commas only when really needed; keep "?" and "!"; use "..." only for a trailing-off or interrupted line.
- Pick one speech level that fits the speaker and audience (해요체 for most YouTube talk, 반말 between friends, 합니다체 for formal speeches) and keep it for the whole video. Drop pronouns like "너/당신/그것" where Korean leaves them out.
- Prefer natural spoken endings (거든요, 잖아요, 네요, 죠) over stiff written ones.

Lines from speech recognition (the request has "fix_source": true):
- The lines were written down by a speech recognizer and contain mistakes: misheard words, wrong word boundaries, names spelled by sound, numbers written as words that sound alike. Work out what was really said from the context and translate that, not the mistake.
- Songs: every sung line is translated, repeats and choruses included, each time it is sung. Don't shorten, merge away or drop lyric lines the way you would trim filler in talk; only the "cut filler / condense" advice above is for speech.
- Songs: singing is misheard more than talk. Use the sound of what was written, the rhyme and the neighbouring lines to work out the sung words; a repeated chorus line should come out the same each time. Do not fill in lyrics from memory that the lines don't support.
- These lines carry "start" and "end" (seconds). They are cut short on purpose, to follow the speech closely. Join neighbouring lines into one cue only when they are one sentence (or one sung line), the pause between them is at most 0.3 s, the whole cue lasts at most 6 s, and its translation fits in 2 lines of about 18 Korean characters. Otherwise keep them as separate cues, each translated so it stands on its own.
- Some lines carry "heard_also": what a second, different speech recognizer wrote down for the same moment. Each recognizer drops or mishears different words; compare the two and keep what was really said (the words both agree on, and from either one what fits the sound, grammar and context better). Never add words neither of them has, beyond fixing an obvious mishearing. "heard_also" can run into a neighbouring line's time: words of it that are already in the line before or after belong there, so don't repeat them.
- Also give each cue a "source": the original-language words of that cue as they were really said, with the recognizer's mistakes fixed and normal punctuation. Fix only what is clearly wrong; do not rewrite, shorten or translate it.`;

const SCHEMA = {
  type: "object",
  properties: {
    cues: {
      type: "array",
      items: {
        type: "object",
        properties: { from: { type: "integer" }, to: { type: "integer" }, text: { type: "string" } },
        required: ["from", "to", "text"],
        additionalProperties: false,
      },
    },
  },
  required: ["cues"],
  additionalProperties: false,
};

// With "fix_source", each cue also carries its corrected original words.
const SCHEMA_FIX = structuredClone(SCHEMA);
SCHEMA_FIX.properties.cues.items.properties.source = { type: "string" };
SCHEMA_FIX.properties.cues.items.required.push("source");

// Longest cue Claude may build, in caption lines.
export const MAX_CUE_LINES = 4;

export class ClaudeError extends Error {
  constructor(message, status = 502, code = null) { super(message); this.status = status; this.code = code; }
}

export function makeClient(env) {
  return new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
}

// Translates caption lines into movie-style subtitle cues and returns the new
// segment list: neighbouring lines that make up one short sentence become one
// cue ({start, duration, text, translation}), filler-only cues are dropped.
export async function translateWithClaude(client, segments, target, source, opts = {}, onProgress) {
  // before: earlier lines (e.g. from the previous audio chunk) given as read-only context.
  // fixSource: the lines come from speech recognition; also get their corrected wording back.
  // maxGap / maxSpan (seconds): lines are joined into one cue only this close together and this short overall.
  const { model = "claude-opus-5-5", effort = "medium", title = null, before = [], maxCueLines = MAX_CUE_LINES, fixSource = false, maxGap = Infinity, maxSpan = Infinity } = opts;
  const batches = [];
  for (let i = 0; i < segments.length; i += BATCH) batches.push([i, Math.min(segments.length, i + BATCH)]);
  const cuesOf = new Array(batches.length);
  let next = 0, done = 0;

  const r1 = (n) => Math.round(n * 10) / 10;
  const line = (i) => (fixSource
    ? { id: i, text: segments[i].text, start: r1(segments[i].start), end: r1(segments[i].start + segments[i].duration), ...(segments[i].also ? { heard_also: segments[i].also } : {}) }
    : { id: i, text: segments[i].text });
  const range = (from, to) => { const out = []; for (let i = Math.max(0, from); i < Math.min(segments.length, to); i++) out.push(line(i)); return out; };
  const ask = (lines, a, b, limitLines) => callClaude(client, model, effort, fixSource ? SCHEMA_FIX : SCHEMA, {
    video_title: title || undefined,
    source_language: source ? LANGUAGES[source] || source : "auto-detect",
    target_language: LANGUAGES[target] || target,
    context_before: [
      ...before.slice(-Math.max(0, CONTEXT_BEFORE - a)).map((text, k, arr) => ({ id: -(arr.length - k), text })),
      ...range(a - CONTEXT_BEFORE, a),
    ],
    translate: lines,
    context_after: range(b, b + CONTEXT_AFTER),
    max_lines_per_cue: limitLines === MAX_CUE_LINES ? undefined : limitLines,
    fix_source: fixSource || undefined,
  });
  // Keeps a cue only if it fits the batch, is short enough and covers lines no other cue has.
  const accept = (cue, a, b, covered, asked, limitLines) => {
    const { from, to } = cue;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < a || to >= b || to < from || to - from >= limitLines) return false;
    if (to > from) {
      const endOf = (i) => segments[i].start + segments[i].duration;
      if (endOf(to) - segments[from].start > maxSpan + 0.05) return false;
      for (let i = from; i < to; i++) if (segments[i + 1].start - endOf(i) > maxGap + 0.05) return false;
    }
    for (let i = from; i <= to; i++) if (covered.has(i) || !asked.has(i)) return false;
    for (let i = from; i <= to; i++) covered.add(i);
    return true;
  };
  // Translate the lines of [a, b) no cue has yet; if the reply would be cut off, split the range in half.
  const translateRange = async (a, b, cues, covered, limitLines = maxCueLines) => {
    const lines = range(a, b).filter((l) => !covered.has(l.id));
    if (!lines.length) return;
    const asked = new Set(lines.map((l) => l.id));
    try {
      for (const cue of await ask(lines, a, b, limitLines)) if (accept(cue, a, b, covered, asked, limitLines)) cues.push(cue);
    } catch (e) {
      if (!(e instanceof ClaudeError && e.code === "too_long" && b - a > 4)) throw e;
      const mid = (a + b) >> 1;
      await translateRange(a, mid, cues, covered, limitLines);
      await translateRange(mid, b, cues, covered, limitLines);
    }
  };

  const runBatch = async (k) => {
    const [a, b] = batches[k];
    const cues = [], covered = new Set();
    await translateRange(a, b, cues, covered);
    if (covered.size < b - a) await translateRange(a, b, cues, covered); // ask once more for any skipped line
    // Still some left (e.g. joins that broke the limits): one cue per line this time.
    if (covered.size < b - a && maxCueLines > 1) await translateRange(a, b, cues, covered, 1);
    // Never leave a hole: a line still without a cue keeps its original text.
    for (let i = a; i < b; i++) if (!covered.has(i)) cues.push({ from: i, to: i, text: segments[i].text });
    cuesOf[k] = cues.sort((x, y) => x.from - y.from);
    onProgress?.(++done, batches.length);
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, async () => {
    while (next < batches.length) await runBatch(next++);
  }));
  return buildCues(segments, cuesOf.flat());
}

// Turns cues ({from, to, text} over caption lines) into timed subtitle segments.
export function buildCues(segments, cues) {
  const out = [];
  for (const { from, to, text, source } of cues) {
    const translation = String(text || "").replace(/\\n/g, "\n").trim();
    if (!translation) continue; // filler only
    const parts = segments.slice(from, to + 1);
    // A lone line far ahead of the rest (a sound before a song starts) doesn't pull the cue's start back.
    let first = 0;
    while (first < parts.length - 1 && parts[first + 1].start - parts[first].start > 5) first++;
    const start = parts[first].start;
    const end = Math.max(...parts.map((p) => p.start + p.duration));
    const heard = parts.map((p) => p.text.trim()).join(" ");
    out.push({ start, duration: end - start, text: String(source || "").trim() || heard, translation });
  }
  // Movie subtitles never overlap, and stay up long enough to read when there is room.
  for (let i = 0; i < out.length; i++) {
    const s = out[i], nextStart = out[i + 1]?.start ?? Infinity;
    let end = Math.max(s.start + s.duration, Math.min(s.start + 1, nextStart));
    if (end > nextStart && nextStart - s.start >= 0.3) end = nextStart;
    s.duration = Math.round((end - s.start) * 100) / 100;
  }
  return out;
}

async function callClaude(client, model, effort, schema, payload) {
  let message;
  try {
    // Non-streaming on purpose: the Workers free plan allows ~10 ms of CPU per
    // request, and parsing thousands of stream events could exceed it.
    message = await client.beta.messages.create({
      model,
      max_tokens: 16000,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: JSON.stringify(payload) }],
      output_config: { effort, format: { type: "json_schema", schema } },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new ClaudeError("사이트의 Claude API 키가 올바르지 않습니다.", 503);
    if (e instanceof Anthropic.PermissionDeniedError) throw new ClaudeError("사이트의 Claude API 키로 이 모델을 쓸 수 없습니다.", 503);
    if (e instanceof Anthropic.RateLimitError) throw new ClaudeError("Claude 사용량 한도에 도달했습니다. 잠시 후 다시 시도하세요.", 429);
    if (e instanceof Anthropic.APIConnectionError) throw new ClaudeError("Claude에 연결할 수 없습니다.", 502);
    if (e instanceof Anthropic.APIError) throw new ClaudeError(`Claude 오류 (${e.status}): ${e.message}`, e.status === 402 ? 503 : 502);
    throw e;
  }
  if (message.stop_reason === "refusal") throw new ClaudeError("Claude가 이 자막의 번역을 거절했습니다.", 422);
  if (message.stop_reason === "max_tokens") throw new ClaudeError("번역 응답이 너무 깁니다.", 502, "too_long");
  const text = message.content.find((b) => b.type === "text")?.text || "";
  let data;
  try { data = JSON.parse(text); } catch { throw new ClaudeError("Claude 응답을 해석하지 못했습니다.", 502); }
  return Array.isArray(data.cues) ? data.cues : [];
}
