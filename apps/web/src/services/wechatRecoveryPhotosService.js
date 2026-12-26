import { request } from './request';
import { assertCurrentSession, getToken, sessionHeaders } from './sessionToken';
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

// A cached draft supplies IDs and expected ownership only. Returned media and
// descriptions always come from the current workspace's authorization response.
export function recoveryPhotoReferences(photos = []) {
  const refs = new Map();
  for (const photo of Array.isArray(photos) ? photos : []) {
    const id = newsPhotoId(photo?.id ?? photo?.photoId);
    if (!id || refs.has(id)) continue;
    const hasProject = Object.hasOwn(photo, 'projectId') || Object.hasOwn(photo, 'project_id');
    refs.set(id, { id, ...(hasProject && { projectId: newsPhotoId(photo.projectId ?? photo.project_id) }) });
    if (refs.size === NEWS_PHOTO_LIMIT) break;
  }
  return [...refs.values()];
}

export async function recheckDraftPhotos(references, signal, headers) {
  const photoIds = references.map(photo => photo.id);
  if (!photoIds.length) return { photos: [], moved: [], unavailable: [] };
  const token = getToken();
  const options = { signal, headers: sessionHeaders(token, headers), cache: 'no-store', timeoutMs: 6000 };
  let rows;
  try {
    rows = (await request('/api/photos/station-items', {
      ...options, method: 'POST', data: { photoIds, projection: 'editor' },
    }))?.items;
  } catch (error) {
    assertCurrentSession(token);
    if (signal?.aborted || ![404, 405].includes(error.status)) throw error;
    const legacy = await request('/api/photos', { ...options, data: { ids: photoIds.join(','), projection: 'station' } });
    if (legacy?.projection === 'station') rows = legacy.list;
  }
  assertCurrentSession(token);
  if (signal?.aborted) throw signal.reason ?? new DOMException('请求已取消', 'AbortError');
  if (!Array.isArray(rows)) throw new Error('暂时无法核对原片，请重试');
  const byId = new Map(rows.map(row => [newsPhotoId(row?.id), row]));
  const photos = [], moved = [], unavailable = [];
  for (const reference of references) {
    const row = byId.get(reference.id);
    const photo = normalizeNewsPhoto(row);
    if (!photo) { unavailable.push(reference.id); continue; }
    const projectId = newsPhotoId(row.projectId);
    if (!Object.hasOwn(row, 'projectId') || (row.projectId != null && !projectId)) {
      throw new Error('照片归属暂未返回，请重试');
    }
    if (Object.hasOwn(reference, 'projectId') && reference.projectId !== projectId) {
      moved.push({ id: reference.id, projectId });
    } else photos.push({ ...photo, projectId });
  }
  return { photos, moved, unavailable };
}
