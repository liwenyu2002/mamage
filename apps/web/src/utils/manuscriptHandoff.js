import { articleBodyMarkdown, articleImages, changeArticleBlock, resolveNewsPhotos } from './newsArticle';
import { getPhotoId } from './photoMedia';
import {
  indexArticlePhotoReferences, NEWS_PHOTO_LIMIT, newsPhotoUrls, normalizeNewsPhoto, withArticleDescriptions,
} from './newsPhotoSelection';
import { parseRecordId } from './recordId';
import { newsPlainText } from './newsPlainText';
import { topicNames } from './socialNote';
import { getToken, tabWorkspaceHeaders } from '../services/sessionToken';

// Use the writer's saved value, never a second read that could already belong
// to another tab. It includes the local revision, even for a text-only edit.
// Older drafts without a revision can be compared the same way. This check
// lives only on the in-memory handoff, not in a draft or navigation history.
export function manuscriptSourceCheck({ key, raw }, userId, workspaceId) {
  const token = getToken();
  const binding = tabWorkspaceHeaders(token);
  const localOnly = !token;
  return (targetUserId, targetWorkspaceId) => {
    // Standalone editors can start without an app session. An authenticated
    // handoff must never fall back to that mode after logout or a tab rebind.
    const sameOwner = parseRecordId(userId) && userId === targetUserId &&
      (workspaceId === null || parseRecordId(workspaceId)) && workspaceId === targetWorkspaceId;
    const active = getToken();
    const sameSession = localOnly ? !active : binding && binding === tabWorkspaceHeaders(active) &&
      binding['x-mamage-unit-id'] === String(workspaceId ?? 'legacy');
    if (!sameOwner || !sameSession) {
      return '账号或工作空间已变化，请重新打开来源稿件。';
    }
    try {
      const current = localStorage.getItem(key);
      if (current === null) return '来源稿件已移除，请取消后重新选择。';
      if (current !== raw) return '来源稿件已更新，未导入。请取消后从来源编辑台重新转稿。';
    } catch {
      return '暂时无法核对来源稿件，请重试。';
    }
  };
}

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
  const photoReview = incomingPhotoReview(draft);
  const canMerge = !photoReview || photoReview.code === 'PHOTO_REPEATED';
  return { material, edit: canMerge && (material || gallery || topics || inlineImages),
    ...(photoReview && { photoReview }) };
}

// Some callers choose the destination after normalization and forward just
// the resolved Markdown and gallery. Check those placements before accepting.
function incomingPhotoReview(draft) {
  if (draft.target !== 'social') return;
  if (draft.photoReview || draft.plain || !draft.photos?.length) return draft.photoReview;
  const images = articleImages(draft.markdown);
  if (images.length < 2) return;
  const idFor = indexManuscriptPhotoReferences(draft.photos);
  const placements = [];
  for (const [index, { href, caption }] of images.entries()) {
    const id = idFor(href);
    if (id) placements.push({ id, url: href, caption, position: index + 1 });
  }
  return reviewManuscriptPhotos(placements, draft.photos);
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

// An editor marker is only valid on the corresponding known photo URL.
export function indexManuscriptPhotoReferences(photos) {
  const references = [...photos];
  for (const photo of photos) {
    const id = getPhotoId(photo);
    if (!id || typeof photo.url !== 'string' || !photo.url) continue;
    const url = editablePhotoUrl({ id, url: photo.url });
    if (url !== photo.url && url !== photo.src) references.push({ id, url });
  }
  return indexArticlePhotoReferences(references);
}

// Only our own editor marker and Markdown's parenthesis escaping are aliases.
// Other fragments and query parameters can select a different rendition.
function photoVersion(id, url) {
  const encoded = url.replace(/\(/g, '%28').replace(/\)/g, '%29');
  const hash = encoded.indexOf('#');
  if (hash < 0) return encoded;
  const rest = encoded.slice(hash + 1).split('&').filter(part => part !== 'mamage-photo=' + id).join('&');
  return encoded.slice(0, hash) + (rest ? '#' + rest : '');
}

// Rechecking a social selection returns gallery data without the manuscript's
// own captions. Reattach only authored text from the same local rendition.
export function restoreManuscriptCaptions(photos, materials = []) {
  const byId = new Map();
  for (const item of materials) {
    const id = getPhotoId(item);
    byId.set(id, byId.has(id) ? null : item);
  }
  return photos.map(photo => {
    const id = getPhotoId(photo);
    const saved = byId.get(id);
    if (!id || typeof photo.caption === 'string' || typeof saved?.manuscriptCaption !== 'string') return photo;
    if (!photo.url || !saved.url || photoVersion(id, photo.url) !== photoVersion(id, saved.url) ||
        photoVersion(id, photo.fullUrl || photo.url) !== photoVersion(id, saved.fullUrl || saved.url)) return photo;
    const caption = photo.manuscriptCaption ?? saved.manuscriptCaption;
    return { ...photo, caption, manuscriptCaption: caption,
      ...(photo.altText == null && typeof saved.altText === 'string' && { altText: saved.altText }) };
  });
}

const versionConflict = position => ({ code: 'PHOTO_VERSION_CONFLICT',
  message: `第 ${position} 处配图对应同一图库照片的不同版本，请核对原片后再转稿。` });

// Count actual placements only. Rich manuscripts keep individual captions in
// Markdown, but even they store just one original and alt text per gallery ID.
export function reviewManuscriptPhotos(placements, candidates = placements) {
  const first = new Map();
  let count = 0, captions, descriptions;
  for (const [index, photo] of placements.entries()) {
    const { id, url, caption, altText } = photo;
    const previous = first.get(id);
    if (!previous) {
      first.set(id, { photo, position: photo.position ?? index + 1 });
      continue;
    }
    count++;
    previous.repeated = true;
    if (photo.ambiguous || previous.photo.ambiguous || !url || !previous.photo.url ||
        photoVersion(id, url) !== photoVersion(id, previous.photo.url)) {
      return versionConflict(previous.position);
    }
    const pair = [previous.position, photo.position ?? index + 1];
    if ((previous.photo.caption ?? '') !== (caption ?? '')) captions ??= pair;
    if ((previous.photo.altText ?? '') !== (altText ?? '')) descriptions ??= pair;
  }
  if (!count) return undefined;
  // Identical previews can point to different originals. Only compare records
  // eligible to supply an actual repeated image, never unrelated selections.
  for (const candidate of candidates) {
    const id = getPhotoId(candidate);
    const group = first.get(id);
    if (!group?.repeated) continue;
    for (const key of ['url', 'fullUrl']) {
      if (typeof candidate[key] !== 'string' || !candidate[key]) continue;
      const version = photoVersion(id, candidate[key]);
      if (group[key] && group[key] !== version) return versionConflict(group.position);
      group[key] = version;
    }
  }
  if (descriptions) return { code: 'PHOTO_TEXT_CONFLICT', field: 'altText', count,
    message: `第 ${descriptions.join('、')} 处是同一张照片，图片说明不同。每张照片只能带一份说明，请在副本中把不同的文字移入正文后再转稿。` };
  if (captions) return { code: 'PHOTO_TEXT_CONFLICT', field: 'caption', count,
    message: `第 ${captions.join('、')} 处是同一张照片，图题不同。微博和小红书每张图只能出现一次，请在副本中把不同的图题移入正文后再转稿。` };
  return { code: 'PHOTO_REPEATED', count,
    message: `有 ${count} 处重复配图。转微博或小红书时按首次出现的顺序每张只带一次，保留图题和各段正文。` };
}

// Pass the manuscript and selection before either list is limited. An explicit delivery
// order, including [], takes precedence over attachment fallback for unplaced photos.
export function normalizeManuscriptHandoff({
  markdown = '', photos = [], selectedPhotos = [], deliveryPhotoIds, target,
  appendUnplaced = false, reportUnlinkedImages = false, limit = NEWS_PHOTO_LIMIT,
} = {}) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid photo limit');
  const metadata = new Map();
  for (const photo of photos) {
    const id = getPhotoId(photo);
    if (!id) continue;
    if (!metadata.has(id)) metadata.set(id, { entries: [], next: 0, defaults: {} });
    const { entries, defaults } = metadata.get(id);
    entries.push(photo);
    if (typeof photo.caption === 'string') defaults.caption ??= photo.caption;
    if (typeof photo.altText === 'string') defaults.altText ??= photo.altText;
  }
  const primary = photos.map(photo => normalizeNewsPhoto(photo)).filter(Boolean);
  const candidates = primary.concat(selectedPhotos.map(photo => normalizeNewsPhoto(photo)).filter(Boolean));
  const usable = [], eligible = [];
  const byId = new Map(), primaryIds = new Set();
  for (const [index, photo] of withArticleDescriptions(candidates, photos).entries()) {
    const url = newsPhotoUrls([photo]).get(String(photo.id));
    if (!url) continue;
    const record = { ...photo, url, ...metadata.get(photo.id)?.defaults };
    usable.push(record);
    // A selected thumbnail is a lookup alias, not another placement in the draft.
    if (index < primary.length) primaryIds.add(record.id);
    else if (primaryIds.has(record.id)) continue;
    eligible.push(record);
    if (!byId.has(record.id)) byId.set(record.id, record);
  }
  const idFor = indexManuscriptPhotoReferences(usable);
  const images = articleImages(markdown);
  const placements = [];
  const referenced = new Set();
  const missing = new Set();
  const placeholders = new Map();
  let unlinkedImages = 0;
  for (const [index, { href: source, caption }] of images.entries()) {
    const placeholder = /^PHOTO:(\d+)$/.exec(source ?? '')?.[1];
    const id = placeholder === undefined ? idFor(source) : parseRecordId(placeholder);
    if (id && byId.has(id)) {
      const record = byId.get(id);
      const detail = metadata.get(id);
      const placement = detail ? detail.entries[detail.next++] ?? detail.entries[0] : record;
      const url = placeholder === undefined ? source : record.url;
      const ambiguous = url !== record.url && indexManuscriptPhotoReferences([record])(url) !== id;
      if (url === editablePhotoUrl(record)) record.src = url;
      placements.push({ id, position: index + 1, url, caption: caption ?? placement.caption,
        altText: placement.altText, ambiguous });
      // Social posts use one instance per photo. Keep its first placement and
      // respect even a deliberately blank caption instead of restoring stale text.
      if (!referenced.has(id) && caption !== undefined) {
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
  const photoReview = reviewManuscriptPhotos(placements, eligible);
  if (photoReview?.code === 'PHOTO_VERSION_CONFLICT' ||
      (photoReview?.code === 'PHOTO_TEXT_CONFLICT' && (target === 'social' || photoReview.field === 'altText'))) {
    return { ok: false, code: photoReview.code, message: photoReview.message, photoReview };
  }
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
    ...(photoReview && { photoReview }),
    ...(unlinkedImages > 0 && { unlinkedImages }),
  };
}
