import { getMediaKind } from '../../../server/lib/editor_shared/mediaKind.mjs';
export { getMediaKind, isImageUrl, countMediaItems, mediaFileExtension, albumDownloadBase, mediaDownloadName, videoFileSource } from '../../../server/lib/editor_shared/mediaKind.mjs';
import { parseRecordId as parsePhotoId } from './recordId';
export { parsePhotoId };

export function getOriginalFilename(item) {
  const value = item?.originalFilename || item?.original_filename || item?.fileName;
  return typeof value === 'string' ? value.trim() : '';
}

export function getMediaThumbnail(item, kind = getMediaKind(item)) {
  const candidate = item?.thumbUrl || item?.thumbSrc || '';
  if (kind === 'video') return candidate && candidate !== item.url && getMediaKind(candidate) !== 'video' ? candidate : null;
  return candidate || item?.url || null;
}

export { mergePage as mergePhotoPage } from './mergePage';

export function getPhotoRecordId(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.uploadPlaceholder) return null;
  const raw = item.id || item.photoId || item.photo_id || item.imageId || item.image_id || null;
  if (raw === null || raw === undefined) return null;
  const sid = String(raw).trim();
  return sid || null;
}

export function getPhotoId(item) {
  return parsePhotoId(item?.id) ?? parsePhotoId(item?.photoId ?? item?.photo_id);
}

export function formatMediaSummary(counts, empty = '0 项媒体') {
  return [counts?.photos && `${counts.photos} 张照片`, counts?.videos && `${counts.videos} 个视频`]
    .filter(Boolean).join(' · ') || empty;
}
