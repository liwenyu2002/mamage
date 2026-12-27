import { renderArticleMarkdown } from './newsArticle';
import { sanitizeArticleBody } from './newsMarkdown';

const BLOCK_TAG = /^(?:P|DIV|SECTION|ARTICLE|BLOCKQUOTE|H[1-6]|PRE|FIGURE|FIGCAPTION)$/;

function listText(list) {
  const ordered = list.tagName === 'OL';
  let number = list.start;
  if (list.reversed && !list.hasAttribute('start')) {
    number = Array.from(list.children).filter(item => item.tagName === 'LI').length;
  }
  const items = [];
  for (const item of list.children) {
    if (item.tagName !== 'LI') continue;
    if (ordered && item.hasAttribute('value')) number = item.value;
    const body = childText(item).trim();
    if (body) {
      const prefix = ordered ? `${number}. ` : '• ';
      const lines = body.split('\n').map((line, index) => index && line ? ' '.repeat(prefix.length) + line : line);
      items.push(prefix + lines.join('\n'));
    }
    if (ordered) number += list.reversed ? -1 : 1;
  }
  return '\n' + items.join('\n') + '\n';
}

function childText(node) {
  return Array.from(node.childNodes, nodeText).join('');
}

export function tablePlainText(table, read = childText) {
  const cellText = cell => read(cell).split(/\r?\n/).map(line => line.trim()).filter(Boolean).join(' / ');
  // Walk cells, ignoring the renderer's indentation between tags. Keep one line
  // per row and mark occupied slots without repeating merged text or pictures.
  const lines = [];
  const spans = new Map();
  let hasText = false;
  for (const row of table.rows) {
    const index = row.sectionRowIndex;
    if (index === 0) spans.clear();
    const fields = [];
    for (const [column, end] of spans) {
      if (index < end) fields[column] = '↑';
      else spans.delete(column);
    }
    let column = 0;
    for (const cell of row.cells) {
      while (fields[column] !== undefined) column++;
      const text = cellText(cell);
      if (text) hasText = true;
      for (let offset = 0; offset < cell.colSpan; offset++, column++) {
        fields[column] = offset ? '←' : text;
        if (cell.rowSpan !== 1) spans.set(column, cell.rowSpan ? index + cell.rowSpan : Infinity);
      }
    }
    lines.push(fields.join(' ｜ '));
  }
  const caption = table.caption && cellText(table.caption);
  return [caption, hasText && lines.join('\n')].filter(Boolean).join('\n');
}

function nodeText(node) {
  if (node.nodeType === 3) return node.textContent;
  if (node.nodeType !== 1 || node.tagName === 'IMG') return '';
  const tag = node.tagName;
  if (tag === 'BR') return '\n';
  if (tag === 'OL' || tag === 'UL') return listText(node);
  if (tag === 'TABLE') return '\n\n' + tablePlainText(node) + '\n\n';
  const text = childText(node);
  if (tag === 'A') {
    const href = node.getAttribute('href')?.trim();
    const label = text.trim();
    if (!href || !label || href === label || href === `mailto:${label}`) return text;
    return text + ` (${href})`;
  }
  return BLOCK_TAG.test(tag) ? '\n\n' + text.trim() + '\n\n' : text;
}

export function newsPlainText(markdown) {
  const body = sanitizeArticleBody(renderArticleMarkdown(String(markdown || '')));
  return body ? childText(body).replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim() : '';
}
