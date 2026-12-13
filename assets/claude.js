// Shared by the site (visitor's own API key) and the GitHub Actions translation
// job (repository secret), so both send Claude the same request and read the reply the same way.

export const MAX_LINES = 80;

export const SYSTEM_PROMPT = `You are a professional subtitle translator.
You receive numbered subtitle lines from a video transcript and translate each line into the target language.

- Translate every line in the "translate" list, keeping the same id. Output exactly one translation per id.
- Lines in "context" were translated earlier; use them only to keep meaning, names and tone consistent. Do not output them.
- Auto-generated captions often split sentences across lines and lack punctuation. Translate so that each line reads naturally on screen while staying aligned with what is said in that line's time window; do not move content between lines.
- Keep subtitles concise and natural, as a native speaker would write them. Keep proper nouns, brand names and code as appropriate for the target language.
- Sound tags like [Music] or [Applause] should be translated as tags, e.g. [음악].
- If a line is already in the target language, return it unchanged.`;

export const SCHEMA = {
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

export function claudeParams(model, payload) {
  return {
    model: model || "claude-opus-5-5",
    max_tokens: 32000,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: JSON.stringify(payload) }],
    output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
  };
}

// Returns [{id, text}] from a finished message, or throws a user-facing error.
export function readTranslations(msg) {
  if (msg.stop_reason === "refusal") throw new Error("Claude가 이 자막의 번역을 거절했습니다.");
  if (msg.stop_reason === "max_tokens") throw new Error("번역 응답이 너무 깁니다.");
  const text = msg.content.find((b) => b.type === "text")?.text || "{}";
  return (JSON.parse(text).translations || [])
    .filter((t) => Number.isInteger(t.id) && typeof t.text === "string")
    .map((t) => ({ id: t.id, text: t.text.trim() }));
}
