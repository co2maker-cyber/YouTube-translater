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
const CONCURRENCY = 4;

export const SYSTEM_PROMPT = `You translate video subtitles so they sound like a real person talking, not like machine translation.

You get numbered caption lines from one video. Translate every line in "translate" into the target language.

How it should read:
- Write the way a native speaker would actually say it out loud in this situation. Match the speaker's tone: casual stays casual, a lecture stays clear and polite, jokes stay funny, slang becomes natural slang.
- Never translate word for word. Rephrase freely so it sounds natural, as long as the meaning is kept.
- For Korean, pick one consistent speech level that fits the speaker and the audience (e.g. 해요체 for most YouTube talk, 반말 between friends, 합니다체 for formal speeches) and keep it for the whole video. Drop pronouns like "너/당신/그것" when Korean would leave them out.
- Keep it short enough to read on screen. Drop filler sounds (um, uh, like, you know) unless they matter.

Timing:
- Auto-generated captions cut sentences in the middle and have no punctuation. Read "context_before", "translate" and "context_after" together to understand each full sentence first.
- Each output line must still match what is said during that line's time. You may move a word or two to a neighbouring line so the target language's word order flows, but never move content more than one line away and never leave a line empty unless its source is only filler.
- Lines in "context_before" and "context_after" are for understanding only. Do not output them.

Other rules:
- Output exactly one translation for every id in "translate", using the same id.
- Keep names, brands and code as people would write them in the target language.
- Sound tags like [Music] or [Applause] become tags in the target language, e.g. [음악], [박수].
- Song lyrics: translate them so they read naturally as lyrics.
- If a line is already in the target language, return it unchanged.`;

const SCHEMA = {
  type: "object",
  properties: {
    translations: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "integer" }, text: { type: "string" } },
        required: ["id", "text"],
        additionalProperties: false,
      },
    },
  },
  required: ["translations"],
  additionalProperties: false,
};

export class ClaudeError extends Error {
  constructor(message, status = 502, code = null) { super(message); this.status = status; this.code = code; }
}

export function makeClient(env) {
  return new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
}

// Fills segments[i].translation in place.
export async function translateWithClaude(client, segments, target, source, opts = {}, onProgress) {
  // before: earlier lines (e.g. from the previous audio chunk) given as read-only context.
  const { model = "claude-opus-5-5", effort = "medium", title = null, before = [] } = opts;
  const batches = [];
  for (let i = 0; i < segments.length; i += BATCH) batches.push([i, Math.min(segments.length, i + BATCH)]);
  let next = 0, done = 0;

  const line = (i) => ({ id: i, text: segments[i].text });
  const range = (from, to) => { const out = []; for (let i = Math.max(0, from); i < Math.min(segments.length, to); i++) out.push(line(i)); return out; };
  const ask = (lines, a, b) => callClaude(client, model, effort, {
    video_title: title || undefined,
    source_language: source ? LANGUAGES[source] || source : "auto-detect",
    target_language: LANGUAGES[target] || target,
    context_before: [
      ...before.slice(-Math.max(0, CONTEXT_BEFORE - a)).map((text, k, arr) => ({ id: -(arr.length - k), text })),
      ...range(a - CONTEXT_BEFORE, a),
    ],
    translate: lines,
    context_after: range(b, b + CONTEXT_AFTER),
  });
  // Translate lines [a, b); if the reply would be cut off, split the range in half.
  const translateRange = async (a, b, result) => {
    const lines = range(a, b).filter((l) => !result.has(l.id));
    if (!lines.length) return;
    try {
      for (const [id, text] of await ask(lines, a, b)) if (id >= a && id < b) result.set(id, text);
    } catch (e) {
      if (!(e instanceof ClaudeError && e.code === "too_long" && b - a > 4)) throw e;
      const mid = (a + b) >> 1;
      await translateRange(a, mid, result);
      await translateRange(mid, b, result);
    }
  };

  const runBatch = async ([a, b]) => {
    const result = new Map();
    await translateRange(a, b, result);
    if (result.size < b - a) await translateRange(a, b, result); // ask once more for any skipped line
    // Never leave a hole: keep the original line if one id is still missing.
    for (let i = a; i < b; i++) segments[i].translation = result.get(i) || segments[i].text;
    onProgress?.(++done, batches.length);
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, async () => {
    while (next < batches.length) await runBatch(batches[next++]);
  }));
}

async function callClaude(client, model, effort, payload) {
  let message;
  try {
    // Non-streaming on purpose: the Workers free plan allows ~10 ms of CPU per
    // request, and parsing thousands of stream events could exceed it.
    message = await client.beta.messages.create({
      model,
      max_tokens: 16000,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: JSON.stringify(payload) }],
      output_config: { effort, format: { type: "json_schema", schema: SCHEMA } },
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
  return new Map((data.translations || []).map((t) => [t.id, String(t.text).trim()]));
}
