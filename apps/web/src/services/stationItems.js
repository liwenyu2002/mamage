import { request } from './request';
import { getStationScopeKey, MAX_COUNT } from './transferStore';
import { assertCurrentSession, getToken, tabWorkspaceHeaders } from './sessionToken';
import { parsePhotoId } from '../utils/photoMedia';

// Match /api/photos/station-items. Keep one bounded request in flight per view.
// Rebuild previous selections exclusively from the current grant, never from browser URLs.
export async function readStationItems(ids, signal) {
  const token = getToken(), key = getStationScopeKey();
  const headers = tabWorkspaceHeaders(token);
  const check = () => {
    signal?.throwIfAborted();
    assertCurrentSession(token);
    if (!token || !key || key !== getStationScopeKey() || headers !== tabWorkspaceHeaders(token)) {
      throw new DOMException('中转站所属工作空间已切换', 'AbortError');
    }
  };
  const ordered = [...new Set(ids.map(parsePhotoId).filter(Boolean))].slice(0, MAX_COUNT);
  const result = [];
  for (let start = 0; start < ordered.length; start += 200) {
    check();
    const photoIds = ordered.slice(start, start + 200);
    const response = await request('/api/photos/station-items', {
      method: 'POST', data: { photoIds }, headers, signal, timeoutMs: 12000,
    });
    check();
    if (!Array.isArray(response?.items)) throw new Error('暂时无法读取中转站素材');
    const current = new Map(response.items.map(item => [parsePhotoId(item?.id), item]));
    for (const id of photoIds) if (current.has(id)) result.push(current.get(id));
  }
  return result;
}
