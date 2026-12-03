import { getMediaKind, getPhotoRecordId, isImageUrl, parsePhotoId } from './photoMedia';
import { tierTags } from '../../../server/lib/editor_shared/photoQuality.mjs';

export function isAlbumReviewImage(photo) {
  if (!photo || getMediaKind(photo) === 'video') return false;
  // The gallery's media-kind fallback also labels unrecognized formats as images.
  const type = String(photo.type || '').trim().toLowerCase();
  if (type) return ['normal', 'cover', 'photo', 'image'].includes(type);
  const mime = photo.mimeType || photo.mime_type || photo.contentType || photo.content_type;
  return /^image\//i.test(mime || '') || isImageUrl(photo.originalFilename || photo.original_filename)
    || isImageUrl(photo.url || photo.originalSrc || photo.originalUrl || photo.imageUrl
      || photo.fullUrl || photo.cosUrl || photo.src || photo.fileUrl || photo.publicDownloadUrl);
}

export function albumRecommendationScope(indexes, photos, info, isPending) {
  const candidates = [], seen = new Set();
  let pending = 0;
  for (const index of indexes) {
    const photo = photos[index];
    const id = getPhotoRecordId(photo);
    if (!parsePhotoId(id) || !photo.albumReviewImage || seen.has(id)) continue;
    seen.add(id);
    const metadata = info.get(id);
    if (metadata?.aiLabel === 'rejected' || tierTags.rejected.some(tag => metadata?.tags?.includes(tag))) continue;
    if (metadata?.aiLabel === 'recommended') candidates.push(index);
    else if (isPending(photo)) pending += 1;
  }
  return { indexes: candidates, pending };
}
