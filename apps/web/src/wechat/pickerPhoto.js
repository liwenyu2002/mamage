import { resolveAssetUrl } from '../services/request';
import { getMediaKind, getPhotoId } from '../utils/photoMedia';
import { withGalleryPhotoId } from '../utils/galleryOriginals';
import { replaceRawPhotoSrc } from './docModel';

export function pickerPhoto(raw, album) {
  if (!raw || getMediaKind(raw) === 'video') return null;
  const id = raw.id ?? raw.photoId;
  const original = raw.url || raw.fullUrl || raw.originalUrl || raw.original;
  const thumbUrl = resolveAssetUrl(raw.thumbUrl || raw.thumbSrc || raw.thumb_url || raw.fullThumbUrl || raw.thumb || original);
  const url = resolveAssetUrl(original) || thumbUrl;
  if (id == null || id === '' || !url) return null;
  return { id: String(id), url, fullUrl: url, thumbUrl: thumbUrl || url, aiScore: raw.aiScore ?? null,
    ...(raw.selectionKey ? { selectionKey: raw.selectionKey } : {}),
    ...(typeof raw.altText === 'string' ? { altText: raw.altText } : {}),
    descriptionSource: raw.descriptionSource || null,
    description: raw.description ?? raw.caption ?? '', title: raw.title || '',
    projectId: String(raw.projectId ?? album?.id ?? ''), projectTitle: raw.projectName || raw.projectTitle || album?.name || '' };
}

export function photoCardSource(item) {
  return { src: item.fullUrl || item.url || item.thumbUrl, photoId: getPhotoId(item) || undefined,
    altText: typeof item.altText === 'string' ? item.altText : undefined, originalImageSrc: undefined };
}

export function photoCardContent(item) {
  return { ...photoCardSource(item), caption: item.description ?? item.caption ?? '' };
}

// Imported HTML has no separate photoId field. Retain the picker's verified
// placement so both clipboard and mobile preview can renew its URL.
export function replacePickedRawPhoto(html, index, source) {
  return replaceRawPhotoSrc(html, index, withGalleryPhotoId(source.src, source.photoId), source);
}
