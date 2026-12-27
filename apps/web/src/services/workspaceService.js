import { request } from './request';
import { clearDirectMediaUrlCache } from './directMediaCache';
import { assertCurrentSession, getToken, subscribeSessionChange } from './sessionToken';
import { parseRecordId } from '../utils/recordId';

export const fetchWorkspaces = options => request('/api/workspaces', options);
export const listWorkspaceAlbums = () => request('/api/workspaces/albums');

// Only an explicit legacy selection can match a null active unit.
const workspaceId = id => id === null || id === 'legacy' ? null : parseRecordId(id) ?? undefined;

export const setActiveWorkspace = async (unitId, { signal } = {}) => {
  signal?.throwIfAborted();
  const target = workspaceId(unitId);
  const token = getToken();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const unsubscribe = subscribeSessionChange(cancel);
  signal?.addEventListener('abort', cancel, { once: true });
  const checkSession = () => {
    assertCurrentSession(token);
    controller.signal.throwIfAborted();
  };
  const options = { accountWorkspace: true, signal: controller.signal };
  try {
    const result = await request('/api/workspaces/active', {
      ...options, method: 'POST', data: { unitId: target === undefined ? unitId : target }, timeoutMs: 10000,
    }).catch(async error => {
      if (error?.status !== 408 || error.name === 'AbortError') throw error;
      checkSession();
      // The write may have committed. Read the account once without this tab's unit header.
      if (target === undefined) throw error;
      const current = await fetchWorkspaces({ ...options, cache: 'no-store', timeoutMs: 2000 }).catch(() => null);
      checkSession();
      if (current?.enabled !== true || workspaceId(current.activeUnitId) !== target) throw error;
      return { activeUnitId: target };
    });
    checkSession();
    clearDirectMediaUrlCache();
    return result;
  } finally {
    signal?.removeEventListener('abort', cancel);
    unsubscribe();
  }
};

export const listReceivedShares = options => request('/api/internal-shares/received', options);
export const listSentShares = options => request('/api/internal-shares/sent', options);
export const getInternalShare = (id, offset = 0) => request(`/api/internal-shares/${id}`, {
  data: { offset },
});
export const createInternalShare = (data) => request('/api/internal-shares', { method: 'POST', data });
export const revokeInternalShare = (id) => request(`/api/internal-shares/${id}/revoke`, { method: 'POST' });
export const listReceivedFolderShares = options => request('/api/folder-shares/received', options);
export const listSentFolderShares = options => request('/api/folder-shares/sent', options);
export const getFolderShare = (id, { headers, signal } = {}) => request(`/api/folder-shares/${id}`, {
  timeoutMs: 20000, headers, signal,
});
export const createFolderShare = (data) => request('/api/folder-shares', { method: 'POST', data });
export const revokeFolderShare = (id) => request(`/api/folder-shares/${id}/revoke`, { method: 'POST' });
export const retryFolderCopy = (id) => request(`/api/folder-shares/${id}/copy`, { method: 'POST' });
export const getCopyJob = (id) => request(`/api/internal-shares/copy-jobs/${id}`);
export const retryInternalCopy = (shareId) => request(`/api/internal-shares/${shareId}/copy`, { method: 'POST' });
export const listUnitMembers = (unitId) => request(`/api/workspaces/${unitId}/members`);
export const searchUnitCandidates = (unitId, q) => request(`/api/workspaces/${unitId}/candidates`, { data: { q } });
export const listRecipients = (unitId) => request(`/api/workspaces/${unitId}/recipients`);
export const setUnitMember = (unitId, userId, role) => request(`/api/workspaces/${unitId}/members/${userId}`, {
  method: 'PUT', data: { role },
});
export const removeUnitMember = (unitId, userId) => request(`/api/workspaces/${unitId}/members/${userId}`, {
  method: 'DELETE',
});
export const listFaceGrants = () => request('/api/workspaces/face-search/grants');
export const grantFaceSearch = (userId, canManage = false) => request(`/api/workspaces/face-search/${userId}`, {
  method: 'PUT', data: { collegeWide: true, canManage },
});
export const revokeFaceSearch = (userId) => request(`/api/workspaces/face-search/${userId}`, {
  method: 'DELETE',
});
export const listPublicShares = options => request('/api/share/mine', options);
export const createPublicShare = (data, { headers } = {}) => request('/api/share', { method: 'POST', data, headers });
export const revokePublicShare = (code) => request(`/api/share/${code}/revoke`, { method: 'POST' });
export const listPendingPublicPhotos = (code) => request(`/api/share/${code}/pending`);
export const approvePublicPhotos = (code, photoIds) => request(`/api/share/${code}/approve`, {
  method: 'POST', data: { photoIds },
});
export const getAiWorkspaceStats = (days = 30) => request('/api/workspaces/stats/ai', { data: { days } });
