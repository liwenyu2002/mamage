import { request } from './request';
import { clearDirectMediaUrlCache } from './directMediaCache';

export const fetchWorkspaces = options => request('/api/workspaces', options);
export const listWorkspaceAlbums = () => request('/api/workspaces/albums');

export const setActiveWorkspace = async (unitId) => {
  const result = await request('/api/workspaces/active', { method: 'POST', accountWorkspace: true, data: { unitId } });
  clearDirectMediaUrlCache();
  return result;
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
