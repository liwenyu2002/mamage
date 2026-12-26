import { request } from './request';
import { parseRecordId } from '../utils/recordId';

export async function fetchAlbumMediaPage(projectId, { mediaType, limit, cursor = '', headers, signal, includeVideoAnalysis, timelineSectionId, includeTimelineSections }) {
  const response = await request('/api/photos', {
    method: 'GET', headers, signal, timeoutMs: 60000,
    data: { projectId, mediaType, limit, cursor, includeVideoAnalysis, timelineSectionId,
      includeTimelineSections: includeTimelineSections ? '1' : undefined },
  });
  const list = Array.isArray(response) ? response : response?.list || response?.photos || response?.items;
  if (!Array.isArray(list)) throw new Error('未收到相册素材列表，请重试');
  if (list.some(item => item.projectId != null && String(item.projectId) !== String(projectId))) {
    throw new Error('返回的素材不属于当前相册，请重新载入');
  }
  if (Array.isArray(response) && list.length >= limit) throw new Error('服务器尚未支持完整的相册分页，请稍后重试');
  const timeline = Array.isArray(response.timelineSections) ? { timelineSections: response.timelineSections } : {};
  if (!response.hasMore) return { list, hasMore: false, nextCursor: null, ...timeline };
  const next = parseRecordId(response.nextCursor);
  if (!next || next !== parseRecordId(list.at(-1)?.id) || (cursor && next >= Number(cursor))) {
    throw new Error('素材分页发生变化，请重新载入相册');
  }
  return { list, hasMore: true, nextCursor: String(next), ...timeline };
}
