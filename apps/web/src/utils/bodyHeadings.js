import { marked } from 'marked';

// A standalone title owns H1. Shift the whole outline together, leaving
// fenced code and already subordinate outlines alone.
export function demoteBodyHeadings(markdown) {
  if (!/^[ \t]*(?:#(?:[ \t]|$)|=+[ \t]*$)/m.test(markdown)) return markdown;
  // Match the lexer's line endings before locating blocks in clipboard text.
  const source = markdown.replace(/\r\n?/g, '\n');
  const tokens = marked.lexer(source);
  if (!tokens.some(token => token.type === 'heading' && token.depth === 1)) return markdown;

  const chunks = [];
  let cursor = 0;
  let copied = 0;
  for (const token of tokens) {
    const start = source.indexOf(token.raw, cursor);
    if (start < 0) continue;
    cursor = start + token.raw.length;
    if (token.type !== 'heading' || token.depth === 6) continue;
    const prefix = '#'.repeat(token.depth + 1);
    const atx = /^( {0,3})#{1,6}(?=[ \t\n]|$)/;
    const value = atx.test(token.raw) ? token.raw.replace(atx, '$1' + prefix)
      : prefix + ' ' + token.text.replace(/\n/g, ' ') + /\n*$/.exec(token.raw)[0];
    chunks.push(source.slice(copied, start), value);
    copied = cursor;
  }
  chunks.push(source.slice(copied));
  return chunks.join('');
}
