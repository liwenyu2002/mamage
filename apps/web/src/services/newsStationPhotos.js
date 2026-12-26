import { request } from './request';
import { readStationItems } from './stationItems';
import { getStationScopeKey } from './transferStore';
import { assertCurrentSession, getToken, tabWorkspaceHeaders } from './sessionToken';
import { getPhotoId } from '../utils/photoMedia';
import { normalizeNewsPhoto } from '../utils/newsPhotoSelection';
import { workspaceHeaders } from '../utils/workspaceHeaders.mjs';

// Keep the picker's page size and the legacy GET contract aligned.
export const STATION_PHOTO_BATCH_SIZE = 30;

async function readBatches(ids, limit, readBatch, check) {
  const rows = [];
  for (let start = 0; start < ids.length; start += limit) {
    check();
    const batch = await readBatch(ids.slice(start, start + limit));
    check();
    if (!Array.isArray(batch)) throw new Error('暂时无法核对中转站照片，请重试');
    rows.push(...batch);
  }
  return rows;
}

export async function readableStationPhotos(photos, { workspaceId, signal, requireScopedProjection = false } = {}) {
  const ids = [...new Set(photos.map(getPhotoId).filter(Boolean))];
  const headers = workspaceHeaders(workspaceId);
  const token = getToken(), binding = tabWorkspaceHeaders(token);
  const stationScope = getStationScopeKey();
  const check = () => {
    if (signal?.aborted) throw signal.reason ?? new DOMException('请求已取消', 'AbortError');
    assertCurrentSession(token);
    if (binding !== tabWorkspaceHeaders(token) || stationScope !== getStationScopeKey() ||
        (binding && binding['x-mamage-unit-id'] !== headers['x-mamage-unit-id'])) {
      throw new DOMException('中转站所属工作空间已切换', 'AbortError');
    }
  };
  check();
  if (!ids.length) return [];

  const options = { signal, headers, cache: 'no-store', timeoutMs: 12000 };
  let rows;
  try {
    // The shared reader uses short-lived station links. The editor asks for
    // ordinary media URLs because selected photos can remain in an open draft.
    rows = !requireScopedProjection && token && stationScope && binding && (!signal || typeof signal.throwIfAborted === 'function')
      ? await readStationItems(ids, signal)
      : await readBatches(ids, 200, async photoIds => (await request('/api/photos/station-items', {
        ...options, method: 'POST', data: requireScopedProjection ? { photoIds, projection: 'editor' } : { photoIds },
      }))?.items, check);
  } catch (error) {
    check();
    if (![404, 405].includes(error?.status)) throw error;
    rows = await readBatches(ids, STATION_PHOTO_BATCH_SIZE, async photoIds => {
      const response = await request('/api/photos', {
        ...options, data: { ids: photoIds.join(','), projection: 'station' },
      });
      if (response?.projection === 'station') return response.list;
      if (requireScopedProjection) throw new Error('当前服务暂无法核对照片权限');
      // Older servers ignore projection and can return private recovery fields.
      // Keep browsing compatible, without promoting those fields into a draft.
      return response?.list?.map(({ id, url, thumbUrl, type, mediaType }) => ({ id, url, thumbUrl, type, mediaType }));
    }, check);
  }
  check();

  // Historical station records supply IDs only. A missing or cleared field in
  // today's authorization response must stay missing or cleared.
  const readable = new Map(rows.map(row => normalizeNewsPhoto(row)).filter(Boolean).map(photo => [photo.id, photo]));
  return ids.flatMap(id => {
    const photo = readable.get(id);
    return photo ? [{ ...photo, fullUrl: photo.url, thumbSrc: photo.thumbUrl }] : [];
  });
}
