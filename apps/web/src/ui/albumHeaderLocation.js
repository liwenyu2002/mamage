import { folderPath, sharedFolderPath } from '../folders/folderTree';
import { request } from '../services/request';
import { workspaceHeaders } from '../utils/workspaceHeaders.mjs';

const CACHE_TIME_MS = 30_000;
const CACHE_LIMIT = 8;

export function albumHeaderLocationKey(url, userId, unitId) {
  return JSON.stringify([userId, unitId, url.pathname, ...['projectId', 'folder', 'sharedFolder', 'sharedPath']
    .map(param => url.searchParams.get(param))]);
}

function matchingPaths(groups, projectId, preferred, rootId) {
  const paths = groups
    .filter(group => group.kind !== 'smart' && group.projectIds?.some(id => Number(id) === projectId))
    .map(group => rootId ? sharedFolderPath(group, groups, rootId) : folderPath(group, groups))
    .filter(path => path.length > 0);
  const exact = paths.find(path => path.at(-1).id === preferred);
  const within = paths.filter(path => path.some(group => group.id === preferred));
  return (exact ? [exact] : within.length ? within : paths)
    .map(path => path.map(({ id, name }) => ({ id, name })));
}

function headerPaths(data, url) {
  const { searchParams } = url;
  const projectId = Number(searchParams.get('projectId'));
  const shareId = searchParams.get('sharedFolder');
  const shared = shareId ? [data] : data.sharedLocations || [];
  const paths = shareId ? [] : matchingPaths(data.groups, projectId, searchParams.get('folder'))
    .map(folders => ({ folders }));
  for (const { groups, share } of shared) {
    if (!share?.folderId) continue;
    const preferred = (shareId && searchParams.get('sharedPath')) || share.folderId;
    paths.push(...matchingPaths(groups, projectId, preferred, share.folderId)
      .map(folders => ({ folders, shareId: shareId || share.id, rootId: share.folderId })));
  }
  return { paths, rootView: data.rootView, origin: shared[0]?.share?.originLabel };
}

export function readHeaderLocation(cache, key) {
  const saved = cache.get(key);
  return saved && Date.now() - saved.savedAt < CACHE_TIME_MS ? saved.location : null;
}

export function storeHeaderLocation(cache, key, data, url) {
  const location = headerPaths(data, url);
  cache.delete(key);
  cache.set(key, { location, savedAt: Date.now() });
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return location;
}

export function fetchHeaderLocation({ projectId, shareId, workspaceId, signal }) {
  return request(`/api/album-desktop/location/${encodeURIComponent(projectId)}`, {
    headers: workspaceHeaders(workspaceId), data: { shareId }, signal, timeoutMs: 10000,
  });
}
