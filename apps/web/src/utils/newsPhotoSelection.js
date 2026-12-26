import { getMediaKind, getPhotoId, parsePhotoId } from './photoMedia';
import { galleryOriginalId, galleryRenditionKey } from './galleryOriginals.js';

export { parsePhotoId as newsPhotoId };
export const NEWS_PHOTO_LIMIT = 30;

function photoUrlCandidates(photo) {
  return [photo.url, photo.fullUrl, photo.thumbUrl, photo.thumbSrc, photo.thumb, photo.src];
}

export function newsPhotoUrls(photos) {
  const byId = new Map();
  for (const photo of photos || []) {
    if (photo?.id == null) continue;
    const url = photoUrlCandidates(photo)
      .find(value => typeof value === 'string' && /^(https?:\/\/|\/[^/])/.test(value));
    if (url) byId.set(String(photo.id), url);
  }
  return byId;
}

// Use only versions present in the article's gallery records. A fragment alone cannot link a photo.
export function indexArticleGallerySources(photos) {
  const byRendition = new Map();
  for (const photo of Array.isArray(photos) ? photos : []) {
    const id = getPhotoId(photo);
    if (!id) continue;
    for (const url of photoUrlCandidates(photo)) {
      const key = galleryRenditionKey(url);
      if (!key) continue;
      if (!byRendition.has(key)) byRendition.set(key, new Map());
      const matches = byRendition.get(key);
      if (!matches.has(id)) matches.set(id, { id, url });
    }
  }
  return href => {
    const matches = byRendition.get(galleryRenditionKey(href));
    const declaredId = galleryOriginalId(href);
    if (declaredId) return matches?.get(declaredId);
    return matches?.size === 1 ? matches.values().next().value : undefined;
  };
}

// Map a draft image only when the ID is selected or the URL belongs to exactly one selected photo.
export function indexArticlePhotoReferences(photos) {
  const ids = new Set();
  const urls = new Map();
  const gallerySource = indexArticleGallerySources(photos);
  for (const photo of Array.isArray(photos) ? photos : []) {
    const id = getPhotoId(photo);
    if (!id) continue;
    ids.add(id);
    for (const url of photoUrlCandidates(photo)) {
      if (typeof url !== 'string' || !url) continue;
      for (const href of [url, url.replace(/\(/g, '%28').replace(/\)/g, '%29')]) {
        urls.set(href, urls.has(href) && urls.get(href) !== id ? null : id);
      }
    }
  }
  return href => {
    const current = gallerySource(href);
    if (current) return current.id;
    if (galleryOriginalId(href)) return null;
    const id = /^PHOTO:\d+$/.test(href || '') ? parsePhotoId(href.slice(6)) : urls.get(href);
    return ids.has(id) ? id : null;
  };
}

// Article captions remain editable in Markdown. A separate description follows only its own source image.
export function withArticleDescriptions(selected = [], generated = []) {
  const descriptions = new Map((Array.isArray(generated) ? generated : []).filter(photo => getPhotoId(photo) && typeof photo?.alt === 'string' && typeof photo.caption === 'string'
    && photo.alt.trim() && photo.alt !== photo.caption).map(photo => [getPhotoId(photo), photo.alt.trim()]));
  return (Array.isArray(selected) ? selected : []).map(photo => {
    const text = descriptions.get(getPhotoId(photo));
    return text && photo.altText == null ? { ...photo, altText: text } : photo;
  });
}

export function indexArticleDescriptions(photos = [], idFor = indexArticlePhotoReferences(photos)) {
  const text = new Map();
  for (const photo of photos || []) {
    const id = getPhotoId(photo);
    if (id && !text.has(id) && typeof photo.altText === 'string') text.set(id, photo.altText);
  }
  return href => text.get(idFor(href));
}

export function normalizeNewsPhoto(photo, album = {}) {
  if (!photo || getMediaKind(photo) === 'video') return null;
  const id = getPhotoId(photo);
  const url = photo.url || photo.fullUrl || photo.thumbUrl || photo.thumbSrc || photo.thumb;
  if (!id || !url) return null;
  return { ...photo, id, url, thumbUrl: photo.thumbUrl || photo.thumbSrc || photo.thumb || url,
    description: photo.description || photo.caption || '',
    projectId: photo.projectId || photo.project_id || album.id || null,
    projectTitle: photo.projectTitle || album.projectName || album.name || album.title || '',
    eventDate: photo.eventDate || album.eventDate || null };
}

export function mergeNewsPhotos(photos, additions = []) {
  const seen = new Set();
  return [...photos, ...additions].map(photo => normalizeNewsPhoto(photo)).filter(photo => {
    if (!photo || seen.has(photo.id)) return false;
    seen.add(photo.id);
    return true;
  }).slice(0, NEWS_PHOTO_LIMIT);
}

export function newsAlbumDefaults(photos) {
  const ids = new Set(photos.map(photo => photo.projectId).filter(Boolean).map(String));
  if (ids.size !== 1 || photos.some(photo => !photo.projectId)) return {};
  return { eventName: photos.find(photo => photo.projectTitle)?.projectTitle || '',
    eventDate: photos.find(photo => photo.eventDate)?.eventDate || null };
}
