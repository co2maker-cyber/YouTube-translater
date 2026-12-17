// Speech recognition with Deepgram Nova-3 on Workers AI, used for whole files:
// more accurate than Whisper turbo on film sound (music, effects) and it doesn't
// make up text over music. Its words (with times) become the same
// { start, end, text, words } segments Whisper gives, so the rest is unchanged.

export const NOVA_MODEL = "@cf/deepgram/nova-3";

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
// How Workers AI wants the audio handed over isn't documented; the ways tried
// are listed in `tried` (for checking from outside), the first that hears words wins.
export async function recognizeNova(ai, bytes, lang = "") {
  // The language setting is tried in a few spellings: "multi" is Nova-3's many-language mode.
  const ways = [
    ["lang", lang ? { language: lang } : { detect_language: true }],
    ["multi", { language: "multi" }],
    ["region", lang === "zh" ? { language: "zh-CN" } : lang ? { language: `${lang}-${lang.toUpperCase()}` } : null],
    ["en", { language: "en" }],
  ].filter(([, o]) => o);
  const tried = [];
  let last = null;
  for (const [name, opts] of ways) {
    try {
      let res = await ai.run(NOVA_MODEL, { audio: { body: new Response(bytes).body, contentType: "audio/wav" }, ...opts, punctuate: true, smart_format: true });
      if (res && typeof res.json === "function") res = await res.json();
      const alt = res?.results?.channels?.[0]?.alternatives?.[0];
      const n = alt?.words?.length || 0;
      tried.push(`${name}:${n}${n ? `(${String(alt.transcript || "").slice(0, 60)})` : `(${JSON.stringify(alt?.languages_hinted ?? null)}${JSON.stringify(res?.results?.channels?.[0]?.detected_language ?? "")})`}`);
      last = res;
      if (n && name !== "en") return Object.assign(res, { tried });
    } catch (e) {
      tried.push(`${name}:${String(e?.message || e).slice(0, 80)}`);
    }
  }
  if (last?.results?.channels?.[0]) last.results.channels[0].alternatives = []; // English guesses of other speech are not used
  return Object.assign(last || {}, { tried });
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
