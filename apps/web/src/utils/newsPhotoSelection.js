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

// One gallery ID can occur in both the selection and the manuscript with different URLs.
// Reuse the reference checks for aliases, escaped paths and renewed gallery signatures.
function recordsBySource(photos) {
  const groups = new Map();
  const references = new Map();
  for (const photo of photos || []) {
    const id = getPhotoId(photo);
    if (!id) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(photo);
  }
  return (id, href) => {
    const group = groups.get(id) || [];
    if (!href) return group;
    return group.filter(photo => {
      if (!references.has(photo)) references.set(photo, indexArticlePhotoReferences([photo]));
      return references.get(photo)(href) === id;
    });
  };
}

export function indexArticlePhotoRecords(photos, idFor = indexArticlePhotoReferences(photos), urls) {
  const records = recordsBySource(photos);
  return href => {
    const id = idFor(href);
    if (!id) return [];
    const group = records(id);
    if (group.length < 2) return group;
    // Resolve PHOTO placeholders exactly as the preview does. Old drafts may only have an ID.
    if (/^PHOTO:\d+$/.test(href)) {
      urls ??= newsPhotoUrls(photos);
      return records(id, urls.get(href.slice(6)));
    }
    return records(id, href);
  };
}

export function indexArticlePhotoSuppliers(photos) {
  const records = indexArticlePhotoRecords(photos);
  const nameOf = photo => {
    const name = Object.hasOwn(photo, 'photographerName') ? photo.photographerName : photo.photographer_name;
    return typeof name === 'string' ? name.trim() : '';
  };
  return href => {
    // Current selections precede historical placements. A missing name may reflect revoked access.
    const [current, ...older] = records(href);
    const name = current && nameOf(current);
    if (!name) return '';
    for (const photo of older) {
      const other = nameOf(photo);
      if (other && other !== name) return '';
    }
    return name;
  };
}

// Source photos and placed photos are separate lists. Prefer the current
// gallery record while keeping photos placed by an imported manuscript.
export function articlePhotoSet(selected = [], placed = []) {
  const photos = new Map();
  for (const list of [selected, placed]) {
    for (const photo of Array.isArray(list) ? list : []) {
      const id = getPhotoId(photo);
      if (id && !photos.has(id)) photos.set(id, photo);
    }
  }
  return withArticleDescriptions([...photos.values()], placed);
}

export function withArticleDescriptions(selected = [], generated = []) {
  const descriptions = recordsBySource((Array.isArray(generated) ? generated : []).filter(photo =>
    typeof photo?.alt === 'string' && typeof photo.caption === 'string' && photo.alt.trim() && photo.alt !== photo.caption));
  return (Array.isArray(selected) ? selected : []).map(photo => {
    const id = getPhotoId(photo);
    if (!id || photo.altText != null) return photo;
    const candidates = descriptions(id);
    if (!candidates.length) return photo;
    const source = photoUrlCandidates(photo).find(Boolean);
    const match = candidates.length === 1 && !photoUrlCandidates(candidates[0]).some(Boolean)
      ? candidates[0] : descriptions(id, source).at(-1);
    return match ? { ...photo, altText: match.alt.trim() } : photo;
  });
}

export function indexArticleDescriptions(photos = [], idFor, urls) {
  const records = indexArticlePhotoRecords(photos, idFor, urls);
  return href => records(href).find(photo => typeof photo.altText === 'string')?.altText;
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
