// Speech recognition with Deepgram Nova-3 on Workers AI, used for whole files:
// more accurate than Whisper turbo on film sound (music, effects) and it doesn't
// make up text over music. Its words (with times) become the same
// { start, end, text, words } segments Whisper gives, so the rest is unchanged.

export const NOVA_MODEL = "@cf/deepgram/nova-3";
// Languages Workers AI's Nova-3 refuses (checked 2026-12-17: "zh", "zh-CN"); Whisper hears these.
export const NOVA_MISSING = new Set(["zh"]);

// Words further apart than this (seconds) start a new segment.
const SEGMENT_GAP = 1.0;
// A stretch heard this unsurely is noise taken for words.
const MIN_CONFIDENCE = 0.35;

export function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Runs Nova-3 on a 16 kHz WAV (bytes). lang: "ru", "zh"… or "" to let it detect.
// Workers AI takes the audio only as a stream (bytes or a buffer are refused).
export async function recognizeNova(ai, bytes, lang = "") {
  let res = await ai.run(NOVA_MODEL, {
    audio: { body: new Response(bytes).body, contentType: "audio/wav" },
    ...(lang ? { language: lang } : { detect_language: true }),
    punctuate: true,
    smart_format: true,
  });
  if (res && typeof res.json === "function") res = await res.json();
  return res;
}

// Nova-3's answer → { language, segments: [{ start, end, text, words, confidence }] }.
export function novaSegments(res) {
  const channel = res?.results?.channels?.[0] || {};
  const words = (channel.alternatives?.[0]?.words || [])
    .map((w) => ({ word: String(w.punctuated_word || w.word || "").trim(), start: Number(w.start), end: Number(w.end), confidence: Number(w.confidence ?? 1) }))
    .filter((w) => w.word && Number.isFinite(w.start) && Number.isFinite(w.end));
  const segments = [];
  let cur = [];
  const close = () => {
    if (!cur.length) return;
    const confidence = cur.reduce((n, w) => n + w.confidence, 0) / cur.length;
    const cjk = /[　-鿿]/.test(cur[0].word);
    if (confidence >= MIN_CONFIDENCE) {
      segments.push({ start: cur[0].start, end: cur[cur.length - 1].end, text: cur.map((w) => w.word).join(cjk ? "" : " "), words: cur, confidence });
    }
    cur = [];
  };
  for (const w of words) {
    if (cur.length && w.start - cur[cur.length - 1].end >= SEGMENT_GAP) close();
    cur.push(w);
  }
  close();
  return { language: channel.detected_language || null, segments };
}
