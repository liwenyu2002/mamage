export function excerptRows(body) {
  const parts = body.split(/(\r?\n(?:[ \t\u3000]*\r?\n)+)/);
  const rows = [];
  for (let i = 0; i < parts.length; i += 2) {
    if (parts[i].trim()) rows.push({ index: rows.length, text: parts[i], before: parts[i - 1] });
  }
  return rows;
}

export function selectedExcerpt(body, rows, selected, preserveSpacing = true) {
  if (!selected.size) return '';
  if (preserveSpacing && selected.size === rows.length) return body;
  const parts = [];
  for (const { index, text, before } of rows) {
    if (!selected.has(index)) continue;
    // Keep authored separators only between consecutive source paragraphs.
    if (parts.length) parts.push(preserveSpacing && selected.has(index - 1) ? before : '\n\n');
    parts.push(preserveSpacing ? text : text.trim());
  }
  return parts.join('');
}

export function appendExcerpt(text, excerpt) {
  if (!text || !excerpt) return text || excerpt;
  const separator = /\n[ \t\u3000]*\r?\n$/.test(text) ? '' : /\n[ \t\u3000]*$/.test(text) ? '\n' : '\n\n';
  return text + separator + excerpt;
}
