import { resolveAssetUrl } from '../services/request';
import { getMediaKind } from '../utils/photoMedia';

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

export function photoCardContent(item) {
  return { src: item.fullUrl || item.url || item.thumbUrl, caption: String(item.description || '').slice(0, 40),
    ...(typeof item.altText === 'string' ? { altText: item.altText } : {}) };
}
