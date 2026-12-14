// Cuts long speech-recognition segments into subtitle-sized pieces.
//
// Whisper sometimes returns one segment for 20+ seconds of talk (songs and fast,
// pause-free dialogue especially). As a subtitle that is a wall of text on screen
// and is out of step with what is being said. Using the word timings Whisper
// gives, a segment is cut after sentence ends, after commas once it is long
// enough, and in any case before it passes MAX_SEC or MAX_CHARS. Without word
// timings, it is cut at sentence ends and the time is shared by length.

export const MAX_SEC = 6;
export const MAX_CHARS = 84; // Latin letters; CJK characters count double

const SENTENCE_END = /[.!?…。！？]["'»”)]*$/;
const PAUSE = /[,;:，、；：]["'»”)]*$/;
const width = (s) => [...s].reduce((n, c) => n + (/[　-鿿가-힯＀-￯]/.test(c) ? 2 : 1), 0);

// seg: { start, end, text, words?: [{ word, start, end }] } in seconds (Whisper's own times).
// Returns [{ start, end, text }].
export function splitSegment(seg) {
  const text = String(seg.text || "").trim();
  const dur = seg.end - seg.start;
  if (dur <= MAX_SEC && width(text) <= MAX_CHARS) return [{ start: seg.start, end: seg.end, text }];
  const words = (seg.words || []).filter((w) => String(w.word || "").trim() && Number.isFinite(w.start) && Number.isFinite(w.end));
  return words.length >= 2 ? byWords(words) : byText(seg.start, seg.end, text);
}

function byWords(words) {
  // Whisper's words usually carry their own leading space; languages without spaces don't.
  const spaced = words.some((w) => /^\s/.test(w.word));
  const join = (ws) => (spaced ? ws.map((w) => w.word).join("") : ws.map((w) => w.word.trim()).join(/[　-鿿]/.test(ws[0].word) ? "" : " ")).trim();
  const out = [];
  let cur = [];
  const cut = () => { if (cur.length) out.push({ start: cur[0].start, end: cur[cur.length - 1].end, text: join(cur) }); cur = []; };
  for (let i = 0; i < words.length; i++) {
    const w = words[i], next = words[i + 1];
    // Would this word make the piece too long? Then end the piece before it.
    if (cur.length && (w.end - cur[0].start > MAX_SEC || width(join([...cur, w])) > MAX_CHARS)) cut();
    cur.push(w);
    const d = w.end - cur[0].start, t = w.word.trim();
    const gap = next ? next.start - w.end : 0;
    if ((SENTENCE_END.test(t) && d >= 1) || (PAUSE.test(t) && d >= 3) || gap >= 0.8) cut();
  }
  cut();
  return out;
}

function byText(start, end, text) {
  // Sentences first; a sentence still too long is cut at commas, then at spaces.
  let parts = text.match(/[^.!?…。！？]+[.!?…。！？]*["'»”)]*\s*/g) || [text];
  parts = parts.flatMap((p) => (width(p) <= MAX_CHARS ? [p] : p.match(/[^,;，、]+[,;，、]?\s*/g) || [p]));
  parts = parts.flatMap((p) => {
    if (width(p) <= MAX_CHARS) return [p];
    const out = [];
    let line = "";
    for (const word of p.split(/(\s+)/)) {
      if (line.trim() && width(line + word) > MAX_CHARS) { out.push(line); line = word.trimStart(); } else line += word;
    }
    if (line.trim()) out.push(line);
    return out;
  });
  parts = parts.map((p) => p.trim()).filter(Boolean);
  // Join tiny pieces back so a lone "Yes." doesn't flash by.
  const merged = [];
  for (const p of parts) {
    const last = merged[merged.length - 1];
    if (last && width(last) < 20 && width(last + " " + p) <= MAX_CHARS) merged[merged.length - 1] = `${last} ${p}`;
    else merged.push(p);
  }
  const total = merged.reduce((n, p) => n + width(p), 0) || 1;
  const out = [];
  let t = start;
  for (const p of merged) {
    const d = (end - start) * width(p) / total;
    out.push({ start: t, end: t + d, text: p });
    t += d;
  }
  return out;
}
