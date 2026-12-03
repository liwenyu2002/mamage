const { fromMarkdown } = require('mdast-util-from-markdown');
const { markdownLines, appendArticleBlock } = require('./editor_shared/markdownLines.mjs');

const CREDIT = /^(?:文字|文案|撰稿|摄影|图片|供图|编辑|排版|校对|初审|复审|终审|审核|责编|来源)\s*[:：|｜]/;

function transformArticleImages(source, transform) {
  if (!source.includes('![')) return source;
  const tree = fromMarkdown(source), definitions = new Map(), images = [];
  function collect(node, parent, grandparent) {
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if (node.type === 'image' || node.type === 'imageReference') {
      images.push({ node, topLevel: parent?.type === 'paragraph' && grandparent === tree });
    }
    for (const child of node.children || []) collect(child, node, parent);
  }
  collect(tree);
  const parts = [];
  let cursor = 0;
  for (const { node, topLevel } of images) {
    const url = node.url || definitions.get(node.identifier);
    if (!url) continue;
    const { start, end } = node.position;
    if (start.offset < cursor) continue;
    const raw = source.slice(start.offset, end.offset);
    const edit = transform({ url, alt: node.alt || '', raw, start, end, topLevel });
    if (edit === undefined || edit === raw) continue;
    // A legacy standalone picture may include its immediately following caption line.
    const value = typeof edit === 'string' ? edit : edit.value;
    parts.push(source.slice(cursor, start.offset), value);
    cursor = typeof edit === 'string' ? end.offset : edit.endOffset;
  }
  return parts.length ? parts.join('') + source.slice(cursor) : source;
}

function imageMarkup(alt, url) {
  const label = alt.replace(/([\\[\]])/g, '\\$1').replace(/\r?\n/g, ' ');
  return `![${label}](${url})`;
}

function addMissingPhotos(source, missing, eol) {
  const lines = markdownLines(source);
  let firstCredit = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const { literal, line } = lines[i];
    if (!line.trim()) continue;
    if (literal || !CREDIT.test(line.trim())) break;
    firstCredit = i;
  }
  const body = firstCredit === lines.length ? source : lines.slice(0, firstCredit).map(entry => entry.line).join('\n');
  const added = appendArticleBlock(body, missing.join(eol + eol), eol);
  return firstCredit === lines.length ? added : added + eol + eol + lines.slice(firstCredit).map(entry => entry.line).join('\n');
}

// This runs on generation. A later manual edit may deliberately remove or repeat a selected photo.
function completeSelectedPhotos(markdown, selectedPhotos, photoText = new Map()) {
  const source = String(markdown), eol = source.includes('\r\n') ? '\r\n' : '\n';
  const selected = new Map(selectedPhotos.map(photo => [String(photo.id), photo]));
  const seen = new Set(), placeholders = [];
  function include(id, alt) {
    seen.add(id);
    const text = photoText.get(id);
    const caption = text?.caption || alt;
    const description = text?.alt || alt;
    placeholders.push({ id, url: null, alt: description, ...(text?.caption || description !== caption ? { caption } : {}),
      photographerId: selected.get(id).photographerId || null });
    return imageMarkup(caption, 'PHOTO:' + id);
  }
  let result = transformArticleImages(source, ({ url, alt, start, end, topLevel }) => {
    const id = /^PHOTO:([1-9]\d*)$/.exec(url)?.[1];
    if (!selected.has(id) || seen.has(id)) return '';
    const image = include(id, alt);
    if (!topLevel) return image;
    const before = start.column > 1 && source.slice(source.lastIndexOf('\n', start.offset - 1) + 1, start.offset).trim();
    const after = /^[^\S\r\n]*[^\s]/.test(source.slice(end.offset));
    return (before ? eol + eol : '') + image + (after ? eol + eol : '');
  });
  const missing = [...selected.keys()].filter(id => !seen.has(id));
  if (missing.length) {
    result = addMissingPhotos(result, missing.map(id => include(id, '')), eol);
  }
  return { markdown: result, placeholders, coverage: { selected: selected.size, included: placeholders.length, completed: missing.length } };
}

module.exports = { completeSelectedPhotos, transformArticleImages, imageMarkup };
