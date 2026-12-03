import { getMediaKind } from '../../../server/lib/editor_shared/mediaKind.mjs';
export { getMediaKind, isImageUrl } from '../../../server/lib/editor_shared/mediaKind.mjs';
import { parseRecordId as parsePhotoId } from './recordId';
export { parsePhotoId };

export function mediaFileExtension(url, fallback = '') {
  try {
    const path = new URL(url, 'http://media.local').pathname;
    return path.match(/\.[a-z0-9]{2,8}$/i)?.[0].toLowerCase() || fallback;
  } catch { return fallback; }
}

export function getMediaThumbnail(item, kind = getMediaKind(item)) {
  const candidate = item?.thumbUrl || item?.thumbSrc || '';
  if (kind === 'video') return candidate && candidate !== item.url && getMediaKind(candidate) !== 'video' ? candidate : null;
  return candidate || item?.url || null;
}

export { mergePage as mergePhotoPage } from './mergePage';

export function getPhotoId(item) {
  return parsePhotoId(item?.id) ?? parsePhotoId(item?.photoId ?? item?.photo_id);
}
