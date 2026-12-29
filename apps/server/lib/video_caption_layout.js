const ASS_HEIGHT = 288;
const HORIZONTAL_INSET = 0.12;
const MAX_LINES = 6;
const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' });

function wrapForBurn(text, columns) {
  if (/<[^>]+>|\{\\/.test(text)) return null;
  const lines = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    let width = 0;
    for (const { segment } of segmenter.segment(paragraph)) {
      if (width === columns) {
        // FFmpeg treats a whitespace-only SRT line as the end of the cue.
        if (line.trim()) lines.push(line);
        if (lines.length >= MAX_LINES) return null;
        line = '';
        width = 0;
      }
      line += segment;
      width++;
    }
    if (line.trim()) lines.push(line);
    if (lines.length > MAX_LINES) return null;
  }
  return lines.join('\n');
}

function layoutHardCaptions(segments, canvas) {
  for (const fontSize of [17, 14, 12]) {
    // SRT's ASS reference height is 288. Budget slightly over an em per
    // grapheme to leave room for wide glyphs and the outline.
    const columns = Math.floor(ASS_HEIGHT * canvas.width / canvas.height *
      (1 - 2 * HORIZONTAL_INSET) / (fontSize * 1.18));
    if (columns < 1) continue;
    const wrapped = segments.map(segment => ({ ...segment, text: wrapForBurn(segment.text, columns) }));
    if (wrapped.every(segment => segment.text !== null)) return { segments: wrapped, fontSize };
  }
  return null;
}

module.exports = { layoutHardCaptions };
