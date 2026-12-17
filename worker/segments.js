// Cuts long speech-recognition segments into subtitle-sized pieces.
//
// Whisper sometimes returns one segment for 20+ seconds of talk (songs and fast,
// pause-free dialogue especially). As a subtitle that is a wall of text on screen
// and is out of step with what is being said. Using the word timings Whisper
// gives, a segment is cut after sentence ends, after commas once it is long
// enough, and in any case before it passes MAX_SEC or MAX_CHARS. Without word
// timings, it is cut at sentence ends and the time is shared by length.

// One subtitle stays short enough to match what is being said or sung right then:
// a long one shows words long before they're heard (a song's next line, especially).
export const MAX_SEC = 4;
export const MAX_CHARS = 48; // Latin letters; CJK characters count double

const SENTENCE_END = /[.!?…。！？]["'»”)]*$/;
const PAUSE = /[,;:，、；：]["'»”)]*$/;
const width = (s) => [...s].reduce((n, c) => n + (/[　-鿿가-힯＀-￯]/.test(c) ? 2 : 1), 0);

// seg: { start, end, text, words?: [{ word, start, end }] } in seconds (Whisper's own times).
// Returns [{ start, end, text }].
export function splitSegment(seg) {
  const text = String(seg.text || "").trim();
  const words = (seg.words || []).filter((w) => String(w.word || "").trim() && Number.isFinite(w.start) && Number.isFinite(w.end));
  // Whisper's segment times often start early and end late: the words' own times are closer.
  const start = words.length ? words[0].start : seg.start, end = words.length ? words[words.length - 1].end : seg.end;
  const dur = end - start;
  if (dur <= MAX_SEC && width(text) <= MAX_CHARS) return [{ start, end: Math.max(end, start + 0.3), text }];
  return words.length >= 2 ? byWords(words) : byText(seg.start, seg.end, text);
}

function byWords(words) {
  // Whisper's words usually carry their own leading space; languages without spaces don't.
  const spaced = words.some((w) => /^\s/.test(w.word));
  const join = (ws) => (spaced ? ws.map((w) => w.word).join("") : ws.map((w) => w.word.trim()).join(/[　-鿿]/.test(ws[0].word) ? "" : " ")).trim();
  const out = [];
  let cur = [];
  const cut = () => { if (cur.length) out.push({ start: cur[0].start, end: cur[cur.length - 1].end, text: join(cur) }); cur = []; };
  // Too long with the next word: cut at the best place so far, a comma or sentence
  // end, else the longest gap between words, else just before that word.
  const cutBest = () => {
    let at = -1;
    for (let j = cur.length - 2; j >= 0 && at < 0; j--) if (SENTENCE_END.test(cur[j].word.trim()) || PAUSE.test(cur[j].word.trim())) at = j;
    if (at < 0) {
      let best = 0.15;
      for (let j = 0; j < cur.length - 1; j++) { const g = cur[j + 1].start - cur[j].end; if (g > best) { best = g; at = j; } }
    }
    if (at < 0) return cut();
    const rest = cur.slice(at + 1);
    cur = cur.slice(0, at + 1);
    cut();
    cur = rest;
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i], next = words[i + 1];
    while (cur.length && (w.end - cur[0].start > MAX_SEC || width(join([...cur, w])) > MAX_CHARS)) cutBest();
    cur.push(w);
    const d = w.end - cur[0].start, t = w.word.trim();
    const gap = next ? next.start - w.end : 0;
    if ((SENTENCE_END.test(t) && d >= 0.8) || (PAUSE.test(t) && d >= 1.5) || gap >= 0.5) cut();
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

// Lines Whisper makes up over music or silence: credits and sign-offs that were
// common in the subtitles it learned from. They are never what was said.
const MADE_UP = [
  /субтитр/i, /продолжение следует/i, /DimaTorzok/i, /amara\.org/i,
  /subtitles? (by|made|created|edited)/i, /thanks? (you )?for watching/i, /please subscribe/i,
  /sous-titr/i, /untertitel/i, /napisy/i, /字幕(由|制作|製作|提供)/, /ご視聴ありがとうございました/,
  /시청해\s*주셔서\s*감사합니다/, /구독과\s*좋아요/, /MBC\s*뉴스/,
  /请不吝/, /点赞/, /订阅/, /打赏/, /明镜与点点/, /字幕志愿者/, /感谢观看/,
];
// The same word five times in a row (or, without spaces, the same few characters six times)
// is a Whisper loop ("转发 转发 转发 转发"), not something said.
export function isLoop(text) {
  const t = String(text || "");
  const words = t.split(/[\s,，、。.!?！？;；:：]+/).filter(Boolean);
  for (let i = 0, run = 1; i < words.length; i++) {
    run = i && words[i].toLowerCase() === words[i - 1].toLowerCase() ? run + 1 : 1;
    if (run >= 5) return true;
  }
  return /(.{1,4}?)\1{5,}/u.test(t.replace(/[\s,，、。]/g, ""));
}
export const isMadeUp = (text) => MADE_UP.some((re) => re.test(String(text || ""))) || isLoop(text);

// Rough amount of words heard (CJK: two characters ≈ one word).
export function wordsIn(segments) {
  return segments.reduce((n, s) => {
    const t = String(s.text || "");
    const cjk = (t.match(/[　-鿿가-힯]/g) || []).length;
    return n + t.replace(/[　-鿿가-힯]/g, " ").split(/\s+/).filter(Boolean).length + cjk / 2;
  }, 0);
}

// Whether a Whisper segment is something that was said. Whisper's own rule for
// silence: "no speech" likely AND the words themselves unsure. A high "no speech"
// alone isn't enough (singing over music scores high there). Text repeated over
// and over (high compression ratio) is a known Whisper loop.
export function isHeard(s) {
  if (!String(s.text || "").trim() || isMadeUp(s.text)) return false;
  // A real loop repeats a lot, or repeats and is unsure; a song's chorus repeats too, but clearly sung.
  if (s.compression_ratio > 3.2 || (s.compression_ratio > 2.4 && s.avg_logprob < -0.8)) return false;
  const noSpeech = s.no_speech_prob ?? 0;
  if (Number.isFinite(s.avg_logprob)) return !(noSpeech > 0.6 && s.avg_logprob < -1);
  return !(noSpeech > 0.8);
}

// Looser test for a stretch re-heard as a song (singing under music scores low
// on Whisper's confidence and high on "no speech"). Still drops made-up credits,
// real loops, lines that only repeat the hint (Whisper echoing its prompt over
// music) and what Whisper is both sure is not speech and unsure of the words.
export function isSung(s, hint = "") {
  const text = String(s.text || "").trim();
  if (!text || isMadeUp(text)) return false;
  if (/^[\s♪♫.,!?…-]*$/.test(text)) return false;
  if (hint && text.length >= 8 && hint.includes(text)) return false;
  if (s.compression_ratio > 3.2) return false;
  const noSpeech = s.no_speech_prob ?? 0;
  if (Number.isFinite(s.avg_logprob)) return !(noSpeech > 0.85 && s.avg_logprob < -1.3) && s.avg_logprob > -2;
  return !(noSpeech > 0.9);
}

// Combines two recognitions of the same piece: one with the voice filter (main),
// one without (extra). Where they overlap, the one that heard more words wins
// (the filter often catches only part of a sung line); where only one heard
// anything, that one is kept. Pieces are { start, end, text }.
export function fillGaps(main, extra) {
  const all = [...main.map((x) => ({ ...x, k: 0 })), ...extra.map((x) => ({ ...x, k: 1 }))].sort((a, b) => a.start - b.start);
  // Group pieces whose times overlap (across both lists) into clusters.
  const clusters = [];
  for (const x of all) {
    const c = clusters[clusters.length - 1];
    if (c && x.start < c.end - 0.15) { c.items.push(x); c.end = Math.max(c.end, x.end); }
    else clusters.push({ end: x.end, items: [x] });
  }
  const out = [];
  for (const { items } of clusters) {
    const a = items.filter((x) => x.k === 0), b = items.filter((x) => x.k === 1);
    const pick = !a.length ? b : !b.length ? a : wordsIn(b) > wordsIn(a) * 1.2 ? b : a;
    // A chain of overlaps can make one long cluster: the other list's lines are
    // kept too unless the winner already has their words around that time (the
    // same moment heard twice), so a line only one recognizer caught is not lost.
    const tokens = (t) => String(t || "").toLowerCase().replace(/ё/g, "е").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const rest = (pick === a ? b : a).filter((y) => {
      const near = new Set(pick.filter((x) => x.start < y.end + 1 && y.start < x.end + 1).flatMap((x) => tokens(x.text)));
      const own = tokens(y.text);
      return own.length && own.filter((w) => near.has(w)).length < 0.5 * own.length;
    });
    out.push(...[...pick, ...rest].sort((p, q) => p.start - q.start).map(({ k, ...x }) => x));
  }
  return out;
}

// Two recognitions of the same piece by different recognizers (a: the main one).
// Where one heard nothing the other's lines are used; where both heard something
// the one with clearly more words wins (missed words are the usual failure), and
// each kept line carries the other's words for that moment as `also`, so the
// wording can be checked against both. Pieces are { start, end, text }.
export function mergeHearings(a, b) {
  const kept = fillGaps(a.map((x) => ({ ...x, src: 0 })), b.map((x) => ({ ...x, src: 1 })));
  const words = (list) => list.map((x) => String(x.text || "").trim()).filter(Boolean).join(" ");
  return kept.map(({ src, ...x }) => {
    const other = (src === 0 ? b : a).filter((y) => y.start < x.end - 0.1 && x.start < y.end - 0.1);
    const also = words(other);
    return also && also !== String(x.text || "").trim() ? { ...x, also } : x;
  });
}
