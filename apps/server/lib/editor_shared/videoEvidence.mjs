export function cleanText(value, max = 500) {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

export function quotedPhrases(brief) {
  return Array.from(cleanText(brief, 2000).matchAll(/[“「"]([^”」"\n]{2,120})[”」"]/gu), match => match[1].trim()).filter(Boolean);
}

export function getVideoTranscript(analysis) {
  const value = analysis?.transcript || analysis?.audio?.transcript;
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

export function hasCueRange(cue, duration, minimum = 0) {
  if (cue?.start == null || cue?.end == null) return false;
  const start = Number(cue.start), end = Number(cue.end);
  return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start
    && end - start >= minimum && end <= duration;
}

// Keep timecodes with their original words. Reserve space for both requested quotes and the rest of the interview.
export function compactTranscriptSegments(transcript, limit = 80, duration = Infinity, phrases = []) {
  const cues = [];
  for (const item of Array.isArray(transcript?.segments) ? transcript.segments : []) {
    if (!hasCueRange(item, duration)) continue;
    const start = Number(item.start), end = Number(item.end);
    const text = cleanText(item.text, 220);
    if (text) cues.push({ start, end, text });
  }
  if (cues.length <= limit) return cues;
  const chosen = new Set();
  for (const phrase of phrases) {
    const cue = cues.find(item => item.text.includes(phrase));
    if (cue) chosen.add(cue);
    if (chosen.size >= Math.ceil(limit / 2)) break;
  }
  const others = cues.filter(cue => !chosen.has(cue));
  const slots = limit - chosen.size;
  for (let i = 0; i < slots; i++) {
    chosen.add(others[Math.round(i / Math.max(1, slots - 1) * (others.length - 1))]);
  }
  return [...chosen].sort((a, b) => a.start - b.start);
}
