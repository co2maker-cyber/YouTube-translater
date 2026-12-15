// When each subtitle is on screen.
//
// Each subtitle comes up `lead` seconds before its words are said, so it can be
// read in time, but never while the one before is still being said: then it comes
// up right after. The one before goes away when the next comes up (no stacking).
// Sound-made subtitles (from: "audio") end 0.3 s after the voice (set in
// listen.js), so their voice ends 0.3 s before their end.

export function timeForDisplay(result, lead) {
  const segs = [...result.segments].sort((a, b) => a.start - b.start).map((s) => ({ ...s, end: s.start + Math.max(s.duration, 0.3), spoken: s.start }));
  const linger = result.from === "audio" ? 0.3 : 0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i], prev = segs[i - 1];
    if (!prev) { s.start = Math.max(0, s.spoken - lead); continue; }
    // Not before the previous words are over (and not right on top of the previous subtitle's start).
    const prevSaid = result.from === "audio" ? prev.end - linger : prev.spoken + 0.3;
    s.start = Math.min(s.spoken, Math.max(s.spoken - lead, prevSaid, prev.spoken + 0.3));
  }
  // Clip each cue at the next one's start so they never stack.
  for (let i = 0; i < segs.length - 1; i++) if (segs[i].end > segs[i + 1].start) segs[i].end = segs[i + 1].start;
  return segs;
}

// Subtitle text as shown: the translation may come split in two lines ("\n");
// with oneLine the parts are put side by side and only wrap where the screen is too narrow.
export function shownText(text, oneLine) {
  const t = String(text || "");
  return oneLine ? t.replace(/\s*\n\s*/g, " ").trim() : t;
}
