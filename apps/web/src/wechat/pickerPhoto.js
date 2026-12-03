import { resolveAssetUrl } from '../services/request';
import { getMediaKind, getPhotoId } from '../utils/photoMedia';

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
    description: raw.description || raw.title || raw.projectTitle || '',
    projectId: String(raw.projectId ?? album?.id ?? ''), projectTitle: raw.projectName || raw.projectTitle || album?.name || '' };
}

export function photoCardSource(item) {
  return { src: item.fullUrl || item.url || item.thumbUrl, photoId: getPhotoId(item) || undefined,
    altText: typeof item.altText === 'string' ? item.altText : undefined, originalImageSrc: undefined };
}

export function photoCardContent(item) {
  return { ...photoCardSource(item), caption: String(item.description || '').slice(0, 40) };
}
