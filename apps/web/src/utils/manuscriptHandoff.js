import { articleBodyMarkdown, articleImages, changeArticleBlock, resolveNewsPhotos } from './newsArticle';
import { getPhotoId } from './photoMedia';
import {
  indexArticlePhotoReferences, NEWS_PHOTO_LIMIT, newsPhotoUrls, normalizeNewsPhoto, withArticleDescriptions,
} from './newsPhotoSelection';
import { parseRecordId } from './recordId';
import { newsPlainText } from './newsPlainText';
import { topicNames } from './socialNote';

export function manuscriptTopics(draft) {
  // An explicit empty list overrides older metadata after the author removes all topics.
  const topics = Array.isArray(draft.hashtags) ? draft.hashtags : draft.extra?.hashtags;
  return Array.isArray(topics) ? topicNames(topics) : undefined;
}

export function manuscriptMaterialText(draft) {
  return [draft.title, draft.plain ? draft.text ?? draft.markdown
    : newsPlainText(articleBodyMarkdown(draft.markdown, draft.title))].filter(Boolean).join('\n\n');
}

export function manuscriptAvailability(draft) {
  const material = Boolean(manuscriptMaterialText(draft).trim());
  const gallery = Boolean(draft.photos?.length);
  const topics = draft.target === 'social' && Boolean(manuscriptTopics(draft)?.length);
  const inlineImages = draft.target === 'article' && !material && !gallery &&
    articleImages(draft.markdown).some(({ href }) => /^(?:https?:\/\/|\/[^/])/i.test(href || ''));
  return { material, edit: material || gallery || topics || inlineImages };
}

export function escapeManuscriptBlockStarts(text) {
  return text.replace(/^([ \t]*)([#+=-])/gm, '$1\\$2')
    .replace(/^([ \t]*\d+)([.)])(?=[ \t]|$)/gm, '$1\\$2');
}

export function plainTextToManuscriptMarkdown(text) {
  return escapeManuscriptBlockStarts(text.replace(/[\\`*_[\]<>~|!&]/g, '\\$&'))
    // Leading indent is text here, even when Markdown would open a code block.
    .replace(/^[ \t]+(?=\S)/gm, indent => indent.replace(/ /g, '&#32;').replace(/\t/g, '&#9;'));
}

function editablePhotoUrl(photo) {
  const url = photo.url.replace(/\(/g, '%28').replace(/\)/g, '%29');
  const marker = 'mamage-photo=' + photo.id;
  if (url.endsWith('#' + marker) || url.endsWith('&' + marker)) return url;
  return url + (url.includes('#') ? '&' : '#') + marker;
}

// Pass the manuscript and selection before either list is limited. An explicit delivery
// order, including [], takes precedence over attachment fallback for unplaced photos.
export function normalizeManuscriptHandoff({
  markdown = '', photos = [], selectedPhotos = [], deliveryPhotoIds,
  appendUnplaced = false, reportUnlinkedImages = false, limit = NEWS_PHOTO_LIMIT,
} = {}) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid photo limit');
  const captions = new Map(), descriptions = new Map();
  for (const photo of photos) {
    const id = getPhotoId(photo);
    if (!id) continue;
    if (!captions.has(id) && typeof photo.caption === 'string') captions.set(id, photo.caption);
    if (!descriptions.has(id) && typeof photo.altText === 'string') descriptions.set(id, photo.altText);
  }
  const candidates = [...photos, ...selectedPhotos].map(photo => normalizeNewsPhoto(photo)).filter(Boolean);
  const usable = [];
  const byId = new Map();
  for (const photo of withArticleDescriptions(candidates, photos)) {
    const url = newsPhotoUrls([photo]).get(String(photo.id));
    if (!url) continue;
    const record = { ...photo, url,
      ...(captions.has(photo.id) ? { caption: captions.get(photo.id) } : {}),
      ...(descriptions.has(photo.id) ? { altText: descriptions.get(photo.id) } : {}) };
    usable.push(record);
    if (!byId.has(record.id)) byId.set(record.id, record);
  }
  const idFor = indexArticlePhotoReferences(usable);
  const images = articleImages(markdown);
  const referenced = new Set();
  const missing = new Set();
  const placeholders = new Map();
  let unlinkedImages = 0;
  for (const { href: source, caption } of images) {
    const placeholder = /^PHOTO:(\d+)$/.exec(source ?? '')?.[1];
    const id = placeholder === undefined ? idFor(source) : parseRecordId(placeholder);
    if (id && byId.has(id)) {
      // Social posts use one instance per photo. Keep its first placement and
      // respect even a deliberately blank caption instead of restoring stale text.
      if (!referenced.has(id) && caption !== undefined) {
        const record = byId.get(id);
        record.caption = caption;
        record.manuscriptCaption = caption;
      }
      referenced.add(id);
      if (placeholder !== undefined) placeholders.set(placeholder, id);
    }
    else if (placeholder !== undefined) missing.add(placeholder);
    else if (reportUnlinkedImages) unlinkedImages++;
  }

  const delivered = Array.isArray(deliveryPhotoIds) ? deliveryPhotoIds.map(parseRecordId)
    : Array.from(byId.keys());
  const includeUnplaced = !images.length || (appendUnplaced && Array.isArray(deliveryPhotoIds));
  const ordered = new Set(referenced);
  if (includeUnplaced) {
    for (const id of delivered) {
      if (byId.has(id)) ordered.add(id);
      else if (id) missing.add(String(id));
    }
  }
  if (missing.size) return { ok: false, code: 'PHOTO_UNAVAILABLE', photoIds: [...missing],
    message: `有 ${missing.size} 张配图缺少可用地址，请重新选图后再转稿。` };
  if (ordered.size > limit) return { ok: false, code: 'PHOTO_LIMIT_EXCEEDED', count: ordered.size, limit,
    message: `这份稿件需要转入 ${ordered.size} 张照片，目标最多支持 ${limit} 张。请减少配图后再转稿。` };

  const transferred = [...ordered].map(id => byId.get(id));
  const appended = appendUnplaced ? transferred.filter(photo => !referenced.has(photo.id)) : [];
  const editableIds = new Set([...placeholders.values(), ...appended.map(photo => photo.id)]);
  // URLs keep the photos editable in the writer. The fragment distinguishes photos
  // with a shared backing URL without changing the image request.
  const resultPhotos = transferred.map(photo => editableIds.has(photo.id)
    ? { ...photo, src: editablePhotoUrl(photo) } : photo);
  const editable = new Map(resultPhotos.map(photo => [photo.id, photo]));
  const content = resolveNewsPhotos(markdown, [...placeholders].map(([reference, id]) => ({ id: reference, url: editable.get(id).src })));
  const blocks = appended.map(photo => changeArticleBlock({ type: 'image', href: editable.get(photo.id).src },
    String(photo.caption ?? '')).raw);
  const separator = !content || content.endsWith('\n\n') ? '' : content.endsWith('\n') ? '\n' : '\n\n';
  return {
    ok: true, markdown: blocks.length ? content + separator + blocks.join('\n\n') : content, photos: resultPhotos,
    ...(unlinkedImages > 0 && { unlinkedImages }),
  };
}
