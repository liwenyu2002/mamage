import { getMediaKind, getMediaThumbnail } from '../utils/photoMedia';
import { request, resolveAssetUrl, rewriteMediaUrlsDeep } from './request';
import { assertCurrentSession, getToken } from './sessionToken';
import { readPhotoSearchStream } from './photoSearchStream';
import { watchVisualSearch } from './visualSearchPolling';

export async function getPhotoById(photoId, options = {}) {
  if (photoId === undefined || photoId === null || String(photoId).trim() === '') {
    throw new Error('getPhotoById: photoId is required');
  }
  return request(`/api/photos/${encodeURIComponent(String(photoId).trim())}`, {
    method: 'GET', signal: options.signal, timeoutMs: options.timeoutMs, headers: options.headers, cache: options.cache
  });
}

export function normalizeSearchPhoto(photo) {
  const mediaType = getMediaKind(photo);
  const url = resolveAssetUrl(photo.url);
  return { ...photo, mediaType, url,
    thumbUrl: resolveAssetUrl(getMediaThumbnail(photo, mediaType)),
    playbackUrl: resolveAssetUrl(photo.playbackUrl || photo.playback_url) };
}

export { mergePhotoPage as mergePhotoSearchPage } from '../utils/photoMedia';

export async function fetchSceneryPhotos({ before, unitId, signal }) {
  const result = await request('/api/photos/scenery', {
    method: 'GET', data: before ? { before } : undefined,
    headers: { 'x-mamage-unit-id': unitId ? String(unitId) : 'legacy' },
    signal,
  });
  return { list: (result.list || []).map(normalizeSearchPhoto), nextCursor: result.nextCursor ?? null };
}

function fetchLatestByType(type, limit = 10) {
  const data = { limit };
  if (type) data.type = type;
  return request('/api/photos', {
    method: 'GET',
    data
  });
}

function fetchRandomByProject(projectId, limit = 4, signal) {
  return request('/api/photos', {
    method: 'GET', signal,
    data: { projectId, limit, random: 1 }
  });
}

function checkSearchScope(result, { folderId, projectId }) {
  const scope = result?.search?.scope;
  if (folderId) {
    if (scope?.type === 'folder' && String(scope.id) === String(folderId)) return result;
  } else if (projectId) {
    // Older album responses do not echo the scope. Known project IDs must still agree.
    const correctAlbum = !scope || (['album', 'project'].includes(scope.type) && String(scope.id) === String(projectId));
    const otherAlbum = result?.list?.some(photo => {
      const owner = photo?.projectId ?? photo?.project_id;
      return owner != null && String(owner) !== String(projectId);
    });
    if (correctAlbum && !otherAlbum) return result;
  } else return result;
  throw Object.assign(new Error('检索服务返回的范围与请求不一致'), {code:'SEARCH_SCOPE_CHANGED'});
}

async function searchPhotos({ q = '', projectId, folderId, mediaType, headers, page = 1, pageSize = 20, sort = 'relevance', smart = true, demo = false, related = false, unconfirmed = false, signal, onProgress } = {}) {
  const session = getToken();
  const publish = onProgress && (event => { assertCurrentSession(session); onProgress(event); });
  const data = { q, page, pageSize, sort };
  if (projectId !== undefined && projectId !== null && String(projectId).trim() !== '') {
    data.projectId = projectId;
  }
  if (folderId !== undefined && folderId !== null) data.folderId = folderId;
  if (mediaType) data.mediaType = mediaType;
  if (demo) data.demo = 1;
  if (smart && !demo) data.smart = 1;
  if (related) data.related = 1;
  if (unconfirmed) data.unconfirmed = 1;
  const streaming = typeof onProgress === 'function' && typeof ReadableStream !== 'undefined' && typeof TextDecoder !== 'undefined';
  if (streaming) data.stream = 1;
  const execute = async (progress, previous) => {
    assertCurrentSession(session);
    const people = previous?.search?.matchedPeople;
    const visualPollPersonId = previous?.search?.visual?.source === 'local-person-vision' && people?.length === 1
      ? people[0].id : null;
    const result = await request('/api/photos/search', {
      method:'GET', data: streaming && !progress
        ? { ...data, snapshot: 1, ...(visualPollPersonId ? { visualPollPersonId } : {}) } : data, signal, headers,
      ...(streaming ? {readResponse:response => readPhotoSearchStream(response, { signal, rewrite:rewriteMediaUrlsDeep,
        onProgress:event => {
          if (event.type === 'results') checkSearchScope(event.data, data);
          else if (event.search?.scope) checkSearchScope(event, data);
          progress?.(event);
        },
      })} : {}),
    });
    return checkSearchScope(result, data);
  };
  const result = await watchVisualSearch(execute, { signal, onProgress:publish, page });
  assertCurrentSession(session);
  return result;
}

export {
  fetchLatestByType,
  fetchRandomByProject,
  searchPhotos,
};
