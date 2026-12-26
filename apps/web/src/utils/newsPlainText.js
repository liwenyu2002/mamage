import { parseNewsMarkdown, sanitizeArticleBody } from './newsMarkdown';

const BLOCK_TAG = /^(?:P|DIV|SECTION|ARTICLE|BLOCKQUOTE|H[1-6]|PRE|FIGURE|FIGCAPTION|TABLE)$/;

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

function nodeText(node) {
  if (node.nodeType === 3) return node.textContent;
  if (node.nodeType !== 1 || node.tagName === 'IMG') return '';
  const tag = node.tagName;
  if (tag === 'BR') return '\n';
  if (tag === 'OL' || tag === 'UL') return listText(node);
  const text = childText(node);
  if (tag === 'A') {
    const href = node.getAttribute('href')?.trim();
    const label = text.trim();
    if (!href || !label || href === label || href === `mailto:${label}`) return text;
    return text + ` (${href})`;
  }
  if (tag === 'TD' || tag === 'TH') return text + '\t';
  if (tag === 'TR') return text + '\n';
  return BLOCK_TAG.test(tag) ? '\n\n' + text.trim() + '\n\n' : text;
}

export function newsPlainText(markdown) {
  const body = sanitizeArticleBody(parseNewsMarkdown(markdown));
  return body ? childText(body).replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim() : '';
}
