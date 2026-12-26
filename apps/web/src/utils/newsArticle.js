import { marked } from 'marked';
import { imageLabel, markdownLines, reviewRole, parseNewsMarkdown } from './newsMarkdown';
import { indexArticlePhotoReferences, newsPhotoId, newsPhotoUrls } from './newsPhotoSelection';
import { parseImageGroupMarker, imageGroupMarker, withDraftImageGroups } from './newsImageGroups';

export function articleTitle(markdown) {
  const source = String(markdown || '');
  if (!/^[ \t]*(?:#(?:[ \t]|$)|=+[ \t]*$)/m.test(source)) return undefined;
  return marked.lexer(source).find(token => token.type === 'heading' && token.depth === 1)?.text.trim();
}

export function hasReviewCredits(text) {
  const roles = markdownLines(text).map(reviewRole);
  return roles.includes('初审') && roles.includes('终审');
}

export function normalizeReviewCredits(markdown) {
  const source = String(markdown || '');
  if (!source.includes('初审') || !source.includes('终审')) return source;
  const lines = markdownLines(source), next = [];
  for (let i = 0; i < lines.length; i++) {
    const { line } = lines[i];
    if (reviewRole(lines[i]) === '初审') {
      let last = i + 1;
      while (last < lines.length && !lines[last].line.trim()) last++;
      if (last < lines.length && reviewRole(lines[last]) === '终审') {
        next.push(line.trimEnd() + (line.endsWith('\r') ? '  \r' : '  '), lines[last].line);
        i = last;
        continue;
      }
    }
    next.push(line);
  }
  return next.join('\n');
}

export function withoutImageGroupMarkers(markdown) {
  const source = String(markdown || '');
  if (!source.includes('<!--')) return source;
  return editArticleSource(source, block => {
    if (block.type !== 'image' || !block.galleryId) return null;
    return { offset: 0, length: block.raw.indexOf(block.imageRaw) };
  });
}

function imageWithoutCaption(raw, href) {
  let depth = 1;
  // The lexer has already identified an image. Keep its destination spelling and optional title.
  for (let i = 2; i < raw.length; i++) {
    if (raw[i] === '\\') i++;
    else if (raw[i] === '`' && depth === 1) {
      const end = raw.indexOf('`', i + 1);
      if (end < 0) break;
      i = end;
    }
    else if (raw[i] === '[') depth++;
    else if (raw[i] === ']' && --depth === 0) {
      const destination = raw.slice(i + 1);
      if (destination.startsWith('(')) return '![]' + destination;
      break;
    }
  }
  return changeArticleBlock({ type: 'image', href }, '').raw;
}

function editArticleSource(markdown, edit) {
  const original = String(markdown || '');
  const source = original.replace(/\r\n?/g, '\n');
  const crlf = Array.from(original.matchAll(/\r\n/g), (match, i) => match.index - i);
  let endings = 0;
  const originalOffset = offset => {
    while (crlf[endings] < offset) endings++;
    return offset + endings;
  };
  const sections = [];
  let cursor = 0, copied = 0;
  // Splice the original source because the lexer can omit link definitions between blocks.
  for (const block of articleBlocks(source)) {
    const start = source.indexOf(block.raw, cursor);
    if (start < 0) return original;
    cursor = start + block.raw.length;
    const change = edit(block);
    if (!change) continue;
    if (change.offset < 0 || change.length < 0) return original;
    const from = originalOffset(start + change.offset);
    const to = originalOffset(start + change.offset + change.length);
    const replacement = change.replace ? change.replace(original.slice(from, to)) : '';
    sections.push(original.slice(copied, from), replacement);
    copied = to;
  }
  return sections.length ? sections.concat(original.slice(copied)).join('') : original;
}

export function withoutImageCaptions(markdown) {
  const source = String(markdown || '');
  if (!source.includes('![')) return source;
  return editArticleSource(source, block => {
    if (block.type !== 'image' || !block.text.trim()) return null;
    return { offset: block.raw.indexOf(block.imageRaw), length: block.imageRaw.length,
      replace: raw => imageWithoutCaption(raw, block.href) };
  });
}

export function renderDraftArticle(markdown) {
  const draft = normalizeReviewCredits(markdown);
  return parseNewsMarkdown(draft);
}

export function groupDraftImages(document, draft) {
  const blocks = withDraftImageGroups(articleBlocks(draft).filter(block => block.type !== 'space'));
  const candidates = [...document.body.children].filter(node => node.tagName === 'P' && node.children.length === 1 && node.firstElementChild.tagName === 'IMG' && !node.textContent.trim());
  const images = blocks.filter(block => block.type === 'image');
  // Leave unusual/raw HTML alone instead of guessing which image belongs to which block.
  if (candidates.length !== images.length || images.some((block, i) => candidates[i].firstElementChild.getAttribute('src') !== block.href)) return;
  const elements = new Map(images.map((block, i) => [block, candidates[i]]));
  for (let start = 0; start < blocks.length; start++) {
    const first = blocks[start];
    if (first.type !== 'image' || !first.galleryId) continue;
    let end = start + 1;
    while (end < blocks.length && blocks[end].type === 'image' && blocks[end].galleryId === first.galleryId) end++;
    if (end - start < 2) continue;
    const group = document.createElement('section'); group.className = 'news-draft-image-group';
    const columns = Math.min(first.galleryColumns, end - start);
    group.setAttribute('data-gallery-columns', String(columns));
    elements.get(first).before(group);
    for (let i = start; i < end; i++) {
      const element = elements.get(blocks[i]), cell = document.createElement('section');
      cell.append(element.firstElementChild); group.append(cell); element.remove();
    }
    start = end - 1;
  }
}

export function articleImages(markdown) {
  const images = [];
  marked.walkTokens(marked.lexer(String(markdown || '')), token => {
    if (token.type === 'image') images.push({ href: token.href, caption: imageLabel(token) });
    if (token.type === 'html' && /<img\b/i.test(token.raw) && typeof DOMParser !== 'undefined') {
      const doc = new DOMParser().parseFromString(token.raw, 'text/html');
      // HTML alt text is an accessibility description, not necessarily a publishable caption.
      doc.querySelectorAll('img').forEach(image => images.push({ href: image.getAttribute('src') }));
    }
  });
  return images;
}

export function articleImageSources(markdown) {
  return articleImages(markdown).map(image => image.href);
}

// Marked identifies images inside lists, quotes and tables but does not expose source offsets.
// Mark candidate destinations in a throwaway copy, then splice only real images into the original.
export function resolveNewsPhotos(markdown, photos) {
  const source = String(markdown || '');
  if (!source.includes('PHOTO:')) return source;
  const urls = newsPhotoUrls(photos);
  if (!urls.size) return source;
  let prefix = 'photo-position:';
  while (source.includes(prefix)) prefix += '-';
  const candidates = new Map();
  const markedSource = source.replace(/(\]\(\s*<?)(PHOTO:([\w-]+))(?=>?[\s)])/g, (raw, open, href, id, offset) => {
    if (!urls.has(id)) return raw;
    const marker = prefix + offset;
    candidates.set(marker, { start: offset + open.length, href, url: urls.get(id) });
    return open + marker;
  });
  if (!candidates.size) return source;
  const used = new Set(articleImageSources(markedSource));
  const parts = [];
  let cursor = 0;
  for (const [marker, { start, href, url }] of candidates) {
    if (!used.has(marker)) continue;
    parts.push(source.slice(cursor, start), url.replace(/\(/g, '%28').replace(/\)/g, '%29'));
    cursor = start + href.length;
  }
  return parts.length ? parts.join('') + source.slice(cursor) : source;
}

export function newsPhotoSupplyLine(markdown, photos) {
  const byline = /^\s*(?:[*_]{1,2})?(?:摄影|供图|图片来源)(?:[*_]{1,2})?\s*[：:｜|]/m;
  if (marked.lexer(String(markdown || '')).some(token => token.type === 'paragraph' && byline.test(token.raw))) return '';
  const resolveId = indexArticlePhotoReferences(photos);
  const suppliers = new Map();
  for (const photo of photos) {
    const id = newsPhotoId(photo?.id);
    const name = String(photo?.photographerName || photo?.photographer_name || '').trim();
    if (id && name) suppliers.set(id, name);
  }
  const names = new Set();
  const add = href => {
    const name = suppliers.get(resolveId(href));
    if (name) names.add(name);
  };
  for (const href of articleImageSources(markdown)) add(href);
  return names.size ? `供图：${[...names].join('、')}` : '';
}

export function articleBodyMarkdown(markdown, title) {
  const source = String(markdown || '');
  let first = true;
  const body = editArticleSource(source, block => {
    if (!first || block.type === 'space') return null;
    first = false;
    return block.type === 'heading' && block.depth === 1 && block.text.trim() === String(title || '').trim()
      ? { offset: 0, length: block.raw.length } : null;
  });
  return body === source ? source : body.replace(/^(?:\r?\n)+/, '');
}

export function articleBlocks(markdown) {
  const tokens = marked.lexer(String(markdown || ''), { gfm: true });
  const blocks = [];
  for (let index = 0; index < tokens.length; index++) {
    let token = tokens[index], prefix = '', metadata = null;
    const candidate = token.type === 'html' ? parseImageGroupMarker(token.raw) : null;
    if (candidate) {
      let next = index + 1;
      while (tokens[next]?.type === 'space') next++;
      if (tokens[next]?.type === 'paragraph' && tokens[next].tokens?.length === 1 && tokens[next].tokens[0].type === 'image') {
        prefix = tokens.slice(index, next).map(item => item.raw).join('');
        metadata = candidate; index = next; token = tokens[index];
      }
    }
    const image = token.type === 'paragraph' && token.tokens?.length === 1 && token.tokens[0].type === 'image' ? token.tokens[0] : null;
    blocks.push({ id: index, raw: prefix + token.raw, type: image ? 'image' : token.type,
      text: image ? imageLabel(image) : token.type === 'heading' ? token.text : token.raw.trimEnd(),
      depth: token.depth, href: image?.href, ...(image ? { imageRaw: image.raw } : {}), ...metadata, tail: token.raw.match(/\s*$/)?.[0] || '' });
  }
  return blocks;
}

export function changeArticleBlock(block, text) {
  const tail = block.tail ?? '';
  const raw = block.type === 'heading' ? `${'#'.repeat(block.depth)} ${text}${tail}`
    : block.type === 'image' ? `${imageGroupMarker(block)}![${text.replace(/[\\[\]]/g, '\\$&').replace(/\n/g, ' ')}](${block.href.replace(/\(/g, '%28').replace(/\)/g, '%29')})${tail}`
      : `${text}${tail}`;
  return { ...block, text, raw };
}

export function contentSignature(article) {
  // 归一化换行/尾随空白，避免编辑器 blur 或草稿回写产生的等义差异把内容稿判成“已修改”。
  const title = String(article?.title || '').trim();
  const markdown = String(article?.markdown || '').replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').replace(/[ \t]+$/gm, '').replace(/\s+$/, '');
  const descriptions = (article?.photos || []).filter(photo => typeof photo.altText === 'string').map(photo => [String(photo.id), photo.altText])
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(descriptions.length ? [title, markdown, descriptions] : [title, markdown]);
}
