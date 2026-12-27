import { marked } from 'marked';
import { escapeHtml } from './escapeHtml';
import { articleCredits } from './newsArticleReview';
import { imageLabel, markdownLines, reviewRole, parseNewsMarkdown } from './newsMarkdown';
import { indexArticlePhotoSuppliers, newsPhotoUrls } from './newsPhotoSelection';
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

function imageDestination(raw = '', href, keepReference = false) {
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
      if (destination.startsWith('(') || (keepReference && destination.startsWith('[') && destination !== '[]')) return destination;
      break;
    }
  }
  return '(' + href.replace(/\(/g, '%28').replace(/\)/g, '%29') + ')';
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
      replace: raw => '![]' + imageDestination(raw, block.href, true) };
  });
}

// Marked consumes a short Chinese footnote as a URL definition. Emit its
// literal line as a separate block so adjacent reference definitions still work.
function plainFootnote(source, tokens) {
  if (tokens !== this.lexer.tokens || !/^ {0,3}\[\^/.test(source)) return;
  const note = this.lexer.tokenizer.def(source);
  if (!note || note.title != null || !/\p{Script=Han}/u.test(note.href)) return;
  const line = note.raw.trimEnd();
  if (line.includes('\n') || /[<>/\\.:?#@]/.test(line.slice(line.indexOf(']:') + 2))) return;
  if (!note.raw.endsWith('\n\n') && this.lexer.tokenizer.code(source.slice(note.raw.length))) return;
  return { type: 'html', raw: note.raw, text: '<p>' + escapeHtml(line) + '</p>\n' };
}

export function renderArticleMarkdown(markdown) {
  return parseNewsMarkdown(markdown, markdown.includes('[^') ? { extensions: { block: [plainFootnote] } } : undefined);
}

export function renderDraftArticle(markdown) {
  return renderArticleMarkdown(normalizeReviewCredits(markdown));
}

export function groupDraftImages(document, draft) {
  // Match the rendered <p> elements here, even when the editor can split their pictures.
  const blocks = withDraftImageGroups(articleBlocks(draft, { splitImages: false }).filter(block => block.type !== 'space'));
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

// Inspect bylines without rewriting the manuscript. Ignore tag attributes and
// keep the same exclusions for examples, quotes and headings as in Markdown.
function creditLines(token) {
  const raw = token.raw ?? token.text;
  if (!raw.includes('<')) return raw;
  const parts = [];
  let excluded = 0;
  function visit(part) {
    if (part.type === 'image' || part.type === 'codespan') return;
    if (part.tokens) return part.tokens.forEach(visit);
    if (part.type !== 'html') {
      if (!excluded) parts.push(part.raw);
      return;
    }
    const tag = /^<(\/?)([a-z][\w-]*)\b/i.exec(part.raw);
    if (!tag) return;
    const name = tag[2].toLowerCase();
    if (/^(?:blockquote|pre|code|script|style|template|figcaption|h[1-6])$/.test(name)) {
      excluded = Math.max(0, excluded + (tag[1] ? -1 : 1));
    }
    if (!excluded && /^(?:br|p|div|section|article|footer|li|hr)$/.test(name)) parts.push('\n');
  }
  (token.tokens || marked.Lexer.lexInline(raw)).forEach(visit);
  return parts.join('').replace(/&(?:nbsp|#160|#xa0);/gi, ' ');
}

function compactPhotoSource(source) {
  if (/(?:表示|发言|介绍|指出|回应|认为|说|称)$/.test(source)) return false;
  return source.split('、').every(part => /^\p{Script=Han}{1,4}$/u.test(part.trim())) ||
    /^\p{Script=Han}{1,16}(?:中心|学院|团委|办公室|编辑部|记者团|协会|工作室|资料室)$/u.test(source);
}

function tableHasPhotoCredit(table, hasCredit) {
  const plain = cell => creditLines(cell).replace(/[*_]/g, '').trim();
  const nameColumns = table.header.map(cell => /^(?:署名|姓名|人员|姓名或单位|供图人|摄影师)$/.test(plain(cell)));
  // A bare role next to a progress cell (e.g. 供图 | 已完成) is not a byline.
  return [table.header, ...table.rows].some(row => row.some((cell, i) => {
    const line = creditLines(cell);
    if (hasCredit(line)) return true;
    if (!nameColumns[i + 1] || !row[i + 1] || !/^(?:供\s*图|摄\s*影|图源|图片来源)[：:]?$/.test(plain(cell))) return false;
    const name = plain(row[i + 1]);
    return !/^(?:待定|待确认|待补|待补充|暂无|无|已完成|未完成)$/.test(name) && compactPhotoSource(name);
  }));
}

export function newsPhotoSupplyLine(markdown, photos) {
  const hasCredit = text => text.split('\n').some(raw => {
    const line = raw.trim();
    if (line.startsWith('![')) return false;
    if (articleCredits(line).some(part => part.photo)) return true;
    // A final stop is common in Word bylines. Only suppress the automatic line
    // for a compact credit, never turn a reported sentence into an editable range.
    const withoutStop = line.replace(/。([*_]{0,2})$/, '$1');
    if (withoutStop === line) return false;
    return articleCredits(withoutStop).some(({ photo, value }) => {
      if (!photo) return false;
      const credit = value.replace(/[*_]/g, '').replace(/\\\|/g, '|');
      const label = /^(?:-\s+)?(?:供\s*图|摄\s*影|文[／/]图|图[／/]文|\p{Script=Han}+)(?:\s*[：:｜|/／]\s*|\s+)/u.exec(credit);
      if (!label) return false;
      return compactPhotoSource(credit.slice(label[0].length));
    });
  });
  const authored = marked.lexer(String(markdown || '')).some(token => {
    if (token.type === 'table') return tableHasPhotoCredit(token, hasCredit);
    if (token.type === 'paragraph' || token.type === 'html') return hasCredit(creditLines(token));
    return token.type === 'list' && token.items.some(item =>
      item.tokens.some(child => child.type === 'text' && hasCredit(creditLines(child))));
  });
  if (authored) return '';
  const supplierFor = indexArticlePhotoSuppliers(photos);
  const names = new Set();
  for (const href of articleImageSources(markdown)) {
    const name = supplierFor(href);
    if (name) names.add(name);
  }
  return names.size ? `供图：${[...names].join('、')}` : '';
}

// Split only a leading document heading. A section later in a pasted
// interview, quoted speech or fenced sample is part of the manuscript.
export function splitArticleHeading(markdown) {
  const source = String(markdown || '');
  if (!/^[ \t]*(?:#(?:[ \t]|$)|=+[ \t]*$)/m.test(source)) return null;
  let first = true;
  let title;
  const body = editArticleSource(source, block => {
    if (!first || block.type === 'space') return null;
    first = false;
    if (block.type !== 'heading' || block.depth !== 1) return null;
    title = block.text.trim();
    return { offset: 0, length: block.raw.length };
  });
  return body === source ? null : { title, markdownText: body.replace(/^(?:\r?\n)+/, '') };
}

export function articleBodyMarkdown(markdown, title) {
  const split = splitArticleHeading(markdown);
  return split?.title === String(title || '').trim() ? split.markdownText : String(markdown || '');
}

// Marked keeps single line breaks inside a paragraph. Only promote a run of
// direct images, never a link, inline example or image mixed with prose.
function splitImageParagraph(token) {
  if (token.type !== 'paragraph' || token.tokens.length < 2) return token;
  const parts = [];
  let count = 0, offset = 0;
  for (const part of token.tokens) {
    if (part.type === 'image') {
      count++;
      parts.push({ type: 'paragraph', raw: part.raw, tokens: [part] });
    } else if (part.type === 'br' || (part.type === 'text' && !part.raw.trim())) {
      parts.push({ type: 'space', raw: part.raw });
    } else return token;
    offset += part.raw.length;
  }
  if (count < 2) return token;
  // The block lexer can consume a final newline outside the inline tokens.
  if (offset < token.raw.length) parts.push({ type: 'space', raw: token.raw.slice(offset) });
  return parts;
}

// Marked normally consumes definitions without emitting a block. Only the editor
// needs their source. Nested definitions already live in the list/quote's raw text.
function editorDefinition(source, tokens) {
  if (tokens !== this.lexer.tokens || ['paragraph', 'text'].includes(tokens.at(-1)?.type)) return;
  const definition = this.lexer.tokenizer.def(source);
  if (!definition) return;
  tokens.links[definition.tag] ??= definition;
  // Marked treats a short footnote as a link definition followed by indented code.
  if (definition.tag.startsWith('^')) {
    if (!definition.raw.endsWith('\n\n')) {
      const continuation = this.lexer.tokenizer.code(source.slice(definition.raw.length))?.raw;
      if (continuation) {
        definition.raw += continuation;
        definition.continuationLength = continuation.length;
      }
    }
    const note = definition.raw.slice(definition.raw.indexOf(']:') + 2);
    if (note.includes('[')) definition.tokens = this.lexer.inline(note);
  }
  return definition;
}

function referenceUses(tokens) {
  const uses = [];
  const { reflink, nolink } = marked.Lexer.rules.inline.gfm;
  marked.walkTokens(tokens, token => {
    if ((token.type !== 'image' && token.type !== 'link') || !token.raw.endsWith(']')) return;
    const match = reflink.exec(token.raw) || nolink.exec(token.raw);
    if (match?.[0] !== token.raw) return;
    const label = match[2] || match[1];
    uses.push({ label, tag: label.toLowerCase().replace(/\s+/g, ' '), image: token.type === 'image' });
  });
  return uses;
}

// Resolve only the edited block against the original definitions. Code and
// escaped examples must never keep an otherwise unused photo URL alive.
export function editedBlockReferences(raw, definitions) {
  const lexer = new marked.Lexer({ gfm: true });
  for (const definition of definitions) lexer.tokens.links[definition.tag] ??= definition;
  return referenceUses(lexer.lex(raw));
}

export function articleBlocks(markdown, { splitImages = true, keepDefinitions = false } = {}) {
  const source = String(markdown || '');
  const capture = keepDefinitions && source.includes(']:');
  const parsed = marked.lexer(source, { gfm: true, extensions: capture ? { block: [editorDefinition] } : undefined });
  const tokens = splitImages && source.includes('![') ? parsed.flatMap(splitImageParagraph) : parsed;
  const blocks = [];
  for (let index = 0; index < tokens.length; index++) {
    let token = tokens[index], prefix = '', metadata = null;
    if (token.type === 'def') {
      const { tokens: note, ...definition } = token;
      blocks.push({ ...definition, id: index, references: note && referenceUses(note) });
      continue;
    }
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
    const references = capture && token.raw.includes('[') ? referenceUses([token]) : null;
    blocks.push({ id: index, raw: prefix + token.raw, type: image ? 'image' : token.type,
      ...(references?.length ? { references } : {}),
      text: image ? imageLabel(image) : token.type === 'heading' ? token.text : token.raw.trimEnd(),
      depth: token.depth, href: image?.href, ...(image ? { imageRaw: image.raw } : {}), ...metadata, tail: token.raw.match(/\s*$/)?.[0] || '' });
  }
  return blocks;
}

export function changeArticleBlock(block, text, original) {
  const tail = block.tail ?? '';
  if (block.type === 'image') {
    const imageRaw = original?.href === block.href ? original?.imageRaw : undefined;
    const reference = imageRaw && original.references?.[0];
    // A changed caption needs an explicit label even for ![label] and ![label][].
    const destination = reference ? `[${reference.label}]` : imageDestination(imageRaw, block.href);
    const image = reference && original.text === text ? imageRaw
      : `![${text.replace(/[\\[\]]/g, '\\$&').replace(/\n/g, ' ')}]${destination}`;
    return { ...block, text, raw: imageGroupMarker(block) + image + tail, ...(reference ? { references: original.references } : {}) };
  }
  const raw = block.type === 'heading' ? `${'#'.repeat(block.depth)} ${text}${tail}` : `${text}${tail}`;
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
