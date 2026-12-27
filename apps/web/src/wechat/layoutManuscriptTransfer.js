import { articleImages, changeArticleBlock } from '../utils/newsArticle';
import {
  escapeManuscriptBlockStarts, indexManuscriptPhotoReferences, manuscriptTopics, reviewManuscriptPhotos,
} from '../utils/manuscriptHandoff';
import { tablePlainText } from '../utils/newsPlainText';
import { indexArticlePhotoReferences } from '../utils/newsPhotoSelection';
import { getMediaKind, getPhotoId } from '../utils/photoMedia';
import { coverIdentity, sameCoverRendition } from './coverIdentity';
import { semanticLayoutExport, semanticUrl } from './layoutSemanticExport';
import { isPlaceholderImage, layoutPhotoCropRecovery } from './imagePlaceholders';

// Put standalone pasted tables through the same inline/link/photo checks as
// Word tables on the canvas. Mixed imported blocks keep their omission review.
function standaloneTable(block) {
  if (!/^\s*<table(?:\s|>)/i.test(block?.html)) return block;
  const template = document.createElement('template');
  template.innerHTML = block.html.trim();
  const table = template.content.firstChild;
  if (table?.tagName !== 'TABLE' || table.nextSibling || table.querySelector('table')) return block;
  for (const node of [...table.querySelectorAll('caption,thead,tbody,tfoot,tr,td,th'), table]) {
    const tag = node.localName;
    const spans = ['rowspan', 'colspan'].map(name => {
      const value = node.getAttribute(name);
      return /^\d+$/.test(value) ? ' ' + name + '="' + value + '"' : '';
    }).join('');
    node.replaceWith('<' + tag + spans + '>', ...node.childNodes, '</' + tag + '>');
  }
  return { ...block, html: template.innerHTML };
}

const photoLine = /^!\[[^\n]*\]\(PHOTO:\d+\)$/;
const photoGroup = /^<!-- mamage-image-group [^\n]* -->$/;
const pipeCells = line => line.trim().replace(/^\\\||\\\|$/g, '').split(/(?<!\\)\\\|/).map(s => s.trim());
const cellBreaks = text => text.replace(/&lt;br\s*\/?&gt;/gi, ' / ');

function wordTableText(source) {
  // Layout paragraphs contain escaped table syntax. Decode only the structural
  // tags, keeping cell contents as text, including the exporter's photo tokens.
  const template = document.createElement('template');
  template.innerHTML = source.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/&amp;lt;(\/?(?:table|caption|thead|tbody|tfoot|tr|td|th)|(?:td|th)(?: (?:rowspan|colspan)="\d+"){1,2})&amp;gt;/gi, '<$1>');
  const table = template.content.firstChild;
  if (table?.tagName !== 'TABLE' || table.nextSibling || !table.rows.length) return source;
  const images = [];
  let hasText = false;
  const text = tablePlainText(table, cell => {
    const pieces = cell.textContent.split('\n\n').filter(part => !photoGroup.test(part));
    return pieces.map((part, i) => {
      if (photoLine.test(part)) { images.push(part); return part; }
      if (part.trim()) hasText = true;
      return (i && !photoLine.test(pieces[i - 1]) ? '\n' : '') + cellBreaks(part);
    }).join('');
  });
  return hasText ? escapeManuscriptBlockStarts(text) : images.join('\n\n');
}

function layoutTableText(markdown) {
  const text = markdown.replace(/^&lt;table&gt;[\s\S]*?&lt;\/table&gt;$/gm, wordTableText);
  if (!text.includes('\\|')) return text;
  const blocks = text.split('\n\n');
  const result = [];
  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i].split('\n');
    if (!lines[0].includes('\\|')) { result.push(blocks[i]); continue; }
    // An image card can interrupt the header or a data row. Only consume
    // these blocks once a matching Markdown separator row confirms the table.
    let end = i;
    while (lines.length === 1 || lines.at(-1).split('\\|').length < lines[1].split('\\|').length) {
      const nextPhoto = end + (photoGroup.test(blocks[end + 1]) ? 2 : 1);
      if (!photoLine.test(blocks[nextPhoto])) break;
      end = nextPhoto;
      lines[lines.length - 1] += blocks[end];
      if (blocks[end + 1] && !photoLine.test(blocks[end + 1]) && !photoGroup.test(blocks[end + 1])) {
        const [rest, ...next] = blocks[++end].split('\n');
        lines[lines.length - 1] += rest;
        lines.push(...next);
      }
    }
    const rule = lines[1]?.includes('\\|') && pipeCells(lines[1]);
    if (!rule || pipeCells(lines[0]).length !== rule.length || !rule.every(cell => /^:?-+:?$/.test(cell))) {
      result.push(blocks[i]);
      continue;
    }
    i = end;
    lines.splice(1, 1);
    const rows = lines.map(line => {
      const cells = pipeCells(line);
      // A literal pipe and a delimiter can look identical after layout. Keep
      // the whole line in that case instead of inventing a column or losing text.
      return cellBreaks(cells.length > rule.length ? line : cells.join(' ｜ '));
    });
    result.push(escapeManuscriptBlockStarts(rows.join('\n')));
  }
  return result.join('\n\n');
}

function prepareLayout({ doc, sourceDocument }) {
  const unavailable = message => ({ markdownText: '', photos: [], message });
  const sourcePhotos = Array.isArray(sourceDocument?.photos) ? sourceDocument.photos : [];
  const idFor = indexManuscriptPhotoReferences(sourcePhotos);
  const metadata = new Map(), originals = new Set();
  for (const photo of sourcePhotos) {
    const id = getPhotoId(photo);
    if (!metadata.has(id)) metadata.set(id, { entries: [], next: 0 });
    metadata.get(id).entries.push({ photo, idFor: indexManuscriptPhotoReferences([photo]) });
  }
  const photos = [];
  let blocked = '';
  // A headline on the actual canvas stays as a section of the transferred article.
  const blocks = doc.map(block => block?.headingLevel === 1 && block.type !== 'imageCard' ? { ...block, headingLevel: 2 } : block);
  const { markdown, omissions } = semanticLayoutExport(blocks.map(standaloneTable), (block, { index, imported, skip }) => {
    const url = semanticUrl(block.src, true);
    const linkedId = idFor(url);
    const id = getPhotoId(block) || linkedId;
    if (linkedId && linkedId !== id) {
      blocked ||= `第 ${index + 1} 块的图库编号和图片地址不一致，请重新核对配图。`;
      return '';
    }
    const recovery = layoutPhotoCropRecovery(block);
    if (recovery) {
      blocked ||= `第 ${index + 1} 块的排版裁切效果无法随稿带走。${recovery}`;
      return '';
    }
    if (isPlaceholderImage(url) || !id || !url || getMediaKind(url) === 'video') {
      if (imported) skip('无法核对图库记录的配图');
      else blocked ||= `第 ${index + 1} 块的图片无法随稿带走，请换成可用的图库照片。`;
      return '';
    }
    // A replaced canvas photo can keep its ID. Do not inherit a stale original
    // URL or description from a different rendition in the source document.
    const group = metadata.get(id);
    const matches = group?.entries.filter(entry => entry.idFor(url) === id) || [];
    for (const match of matches) originals.add(match.photo);
    const original = matches.length ? (matches[group.next++] ?? matches[0]).photo : undefined;
    const photo = { ...original, id, url, src: url,
      thumbUrl: url, caption: String(block.caption ?? ''),
      ...(typeof block.altText === 'string' ? { altText: block.altText } : {}) };
    photos.push(photo);
    return changeArticleBlock({ ...block, type: 'image', href: `PHOTO:${id}` }, photo.caption).raw;
  });
  if (blocked) return unavailable(blocked);
  const markdownText = layoutTableText(markdown);
  if (!markdownText) return { ...unavailable('排版稿还没有可转出的正文或配图。'), omissions };
  const images = articleImages(markdownText);
  if (images.length !== photos.length || images.some((image, index) => image.href !== `PHOTO:${photos[index].id}`)) {
    return unavailable('排版含无法完整带走的图片，请检查图块后再转稿。');
  }
  const photoReview = reviewManuscriptPhotos(photos, originals);
  if (photoReview?.code === 'PHOTO_VERSION_CONFLICT') {
    return { ...unavailable(photoReview.message), code: photoReview.code, photoReview };
  }
  // The current social transfer guard only needs to stop lossy merges.
  return { markdownText, photos, omissions, repeatedPhotos: photoReview?.code === 'PHOTO_TEXT_CONFLICT',
    ...(photoReview && { photoReview }) };
}

// TransferManuscript reads these fields when a destination is chosen. Keep conversion out of typing.
export function layoutManuscriptSource(layout) {
  let prepared;
  const read = () => prepared ??= prepareLayout(layout);
  return {
    title: layout.title,
    hashtags: manuscriptTopics(layout.sourceDocument || {}),
    get markdownText() { return read().markdownText; },
    get photos() { return read().photos; },
    read,
  };
}

const coverMarker = 'mamage-photo';

export function layoutCoverUrl(url, photoId) {
  if (!photoId) return url;
  const [address, fragment] = url.split('#', 2);
  const hash = new URLSearchParams(fragment);
  hash.set(coverMarker, String(photoId));
  return `${address}#${hash}`;
}

export function layoutCoverChoices(layout) {
  const known = [
    ...(Array.isArray(layout.sourceDocument?.photos) ? layout.sourceDocument.photos : []),
    ...layout.doc.filter(block => block?.type === 'imageCard')
      .map(block => ({ id: getPhotoId(block), url: block.src })),
  ];
  const idFor = indexArticlePhotoReferences(known);
  return [
    { key: 'coverBig', label: '大图封面' },
    { key: 'coverSmall', label: '小图封面' },
  ].flatMap(({ key, label }) => {
    const url = String(layout.meta?.[key] || '').trim();
    if (!url) return [];
    const safe = /^(?:https?:\/\/|\/[^/])[^\s]+$/i.test(url) && !isPlaceholderImage(url);
    const cropped = /^data:image\/(?:jpeg|png|webp|gif);base64,/i.test(url);
    const { id, conflict } = coverIdentity(url, layout.meta[`${key}PhotoId`]);
    return [{ key, label, url, cropped, conflict,
      id: conflict ? null : safe ? id || idFor(url) : cropped ? id : null }];
  });
}

export function matchesLayoutCover(choice, photo, origin, originalUrl) {
  if (!choice.id || getPhotoId(photo) !== choice.id) return false;
  if (choice.cropped) return true;
  if (new URL(choice.url, origin).origin !== origin) return false;
  return [photo.url, photo.thumbUrl, originalUrl].some(url => sameCoverRendition(choice.url, url, origin));
}

export function includeLayoutCover(article, photo, { originalUrl, origin } = {}) {
  const id = getPhotoId(photo);
  const existing = article.photos.find(item => getPhotoId(item) === id);
  if (existing && ![photo.url, originalUrl].some(url => sameCoverRendition(existing.url, url, origin))) {
    const message = '封面和正文用了同一图库照片的不同版本，请核对原片后再转稿。';
    const code = 'PHOTO_VERSION_CONFLICT';
    return { ...article, ok: false, code, message, photoReview: { code, message } };
  }
  const url = layoutCoverUrl(originalUrl || photo.url, id);
  const cover = { ...photo, ...(existing && { caption: existing.caption, altText: existing.altText }),
    url, src: url, fullUrl: url, thumbUrl: url };
  // This ordering marker is not an authored blank caption.
  const image = changeArticleBlock({ type: 'image', href: url }, String(existing?.caption ?? '')).raw;
  return {
    ...article,
    // The social editor derives the initial order from Markdown references.
    markdown: [image, article.markdown].filter(Boolean).join('\n\n'),
    photos: [cover, ...article.photos.filter(item => getPhotoId(item) !== id)],
  };
}
