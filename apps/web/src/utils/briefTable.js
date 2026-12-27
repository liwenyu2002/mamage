export const BRIEF_COLUMNS = ['事项', '进展与结果', '下一步'];
export const BRIEF_GRID_LIMIT = 600;

// Spreadsheet clipboard text, including a single column. Let native inputs
// handle plain text. Reject multiline cells before changing any rows.
export function pasteBriefCells(text, rows, i, j, { firstDraft = false } = {}) {
  if (!/[\t\r\n]/.test(text)) return null;
  const width = rows[0].length;
  const data = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').map(line => line.split('\t'));
  if (firstDraft && !i && !j && data.length > 1 && data[0].length === width &&
    data[0].every((cell, c) => cell.trim() === BRIEF_COLUMNS[c])) data.shift();
  // An opening quote with no closing quote before a separator may span cells.
  // Excel doubles embedded quotes. Keep ordinary quoted text verbatim.
  const openQuote = cell => /^ *"(?:[^"]|"")*$/.test(cell);
  if ((i + data.length + Number(firstDraft)) * width > BRIEF_GRID_LIMIT ||
      data.some(row => row.length !== data[0].length || row.length + j > width || row.some(openQuote))) {
    return { error: `请核对起始列和粘贴范围。每格限单行，每表最多 ${BRIEF_GRID_LIMIT} 格。` };
  }
  if (firstDraft && data.some((line, r) => line.some((_, c) => rows[i + r]?.[j + c]?.trim()))) {
    return { error: '目标区域已有内容，请添加一行后再粘贴。' };
  }
  const next = rows.map(row => [...row]);
  data.forEach((line, r) => {
    const row = next[i + r] ||= Array(width).fill('');
    line.forEach((value, c) => { row[j + c] = value; });
  });
  return { rows: next };
}

// GFM splits pipes before parsing inline markup. Escape the other delimiters
// as entities, including the triggers for bare links and email addresses.
function writeBriefCell(value) {
  // Protect the outer spaces from the table parser's cell padding trim.
  return String(value ?? '').replace(/[\r\n]+/g, ' ')
    .replace(/^[ \u00a0\u3000]|[ \u00a0\u3000]$|[&<>\\[\]*_`~@]|:(?=\/\/)/g, ch => `&#${ch.charCodeAt(0)};`)
    .replace(/(www)\./gi, '$1&#46;')
    .replace(/\|/g, '\\|');
}

// Decode only our escapes, once, so literal text such as &#42; survives edits.
export function readBriefCell(cell) {
  return cell.replace(/\\\|/g, '|')
    .replace(/&#(32|38|42|46|58|60|62|64|91|92|93|95|96|126|160|12288);/g, (_, code) => String.fromCharCode(code));
}

// Header first, followed by body rows. Keep this usable without loading the editor.
export function briefTableMarkdown(rows, original) {
  if (!rows.length || !rows[0].length) return '';
  const line = cells => '| ' + cells.join(' | ') + ' |';
  const lines = rows.map((row, i) => line(row.map((cell, j) => {
    if (original && original.rows[i]?.[j] === cell && cell != null) return original.raw[i][j];
    return writeBriefCell(cell);
  })));
  lines.splice(1, 0, line(rows[0].map((_, j) => original?.rules[j] || '---')));
  return lines.join('\n');
}
