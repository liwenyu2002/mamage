import { request } from './request';
import { NEWS_PHOTO_LIMIT, newsPhotoId, normalizeNewsPhoto } from '../utils/newsPhotoSelection';

export async function loadRecoveryPhotos(selectedIds, signal, headers) {
  const ids = Array.isArray(selectedIds) ? selectedIds.slice(0, NEWS_PHOTO_LIMIT).map(newsPhotoId).filter(Boolean) : [];
  if (!ids.length) return [];
  try {
    const result = await request('/api/photos', { method: 'GET', data: { ids: [...new Set(ids)].join(',') }, signal, headers });
    const photos = (Array.isArray(result?.list) ? result.list : []).map(row => normalizeNewsPhoto(row)).filter(Boolean);
    const byId = new Map(photos.map(photo => [photo.id, photo]));
    return ids.flatMap(id => {
      const photo = byId.get(id);
      if (!photo) return [];
      const { url, thumbUrl, description, tags, projectId, projectTitle, photographerId, photographerName,
        captureTime, createdAt, updatedAt, timelineSectionId, timelineSectionTime } = photo;
      return [{ id, url, thumbUrl, description, tags, projectId, projectTitle, photographerId, photographerName,
        captureTime, createdAt, updatedAt, timelineSectionId, timelineSectionTime }];
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return [];
  }
}
