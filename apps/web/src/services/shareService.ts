import { requestDeadline } from './requestDeadline';

// Matches the parseZipIds default used by the public download-ticket endpoint.
export const PUBLIC_SHARE_DOWNLOAD_MAX_ITEMS = 1000;
export const PUBLIC_SHARE_DOWNLOAD_LIMIT_MESSAGE = `一次最多下载 ${PUBLIC_SHARE_DOWNLOAD_MAX_ITEMS} 项，请分批选择。`;

export function publicShareUnavailableMessage(code: unknown): string {
  if (code === 'REVOKED') return '分享者已撤销链接。';
  if (code === 'EXPIRED') return '分享链接已过期。';
  if (code === 'NOT_FOUND') return '分享链接不存在，或分享的内容已移除。';
  return '分享链接已失效。';
}

// src/services/shareService.ts
// Public reads do not attach the workspace session. Share management uses workspaceService.
export interface ShareEnvelope<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
}

export interface PublicShareQuery {
  projectId?: string | number | null;
  photoId?: string | number;
  limit?: number;
  offset?: number;
  cursor?: string | null;
  includeTimeline?: boolean;
  signal?: AbortSignal;
}

export async function fetchPublicShare<T = unknown>(
  code: string,
  { projectId, photoId, limit = 100, offset = 0, cursor, includeTimeline, signal }: PublicShareQuery = {},
): Promise<ShareEnvelope<T>> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (photoId) params.set('photoId', String(photoId));
  if (cursor) params.set('cursor', cursor);
  else if (offset) params.set('offset', String(offset));
  if (projectId) params.set('projectId', String(projectId));
  if (includeTimeline === false) params.set('includeTimeline', '0');
  const deadline = requestDeadline(signal, 20000);
  try {
    const response = await fetch(`/api/share/${encodeURIComponent(code)}?${params}`, {
      credentials: 'same-origin', cache: 'no-store', signal: deadline.signal,
    });
    const data = await response.json().catch(error => {
      if (deadline.signal.aborted) throw error;
      return null;
    }) as T | null;
    return { ok: response.ok, status: response.status, data };
  } catch (error) { throw deadline.error(error); }
  finally { deadline.close(); }
}

export async function preparePublicShareDownload(
  code: string, photoIds: number[], projectId?: number | string | null, signal?: AbortSignal,
): Promise<{ url: string; highQualityCount: number }> {
  if (new Set(photoIds).size > PUBLIC_SHARE_DOWNLOAD_MAX_ITEMS) {
    throw Object.assign(new Error(PUBLIC_SHARE_DOWNLOAD_LIMIT_MESSAGE), { status: 413, code: 'TOO_MANY_PHOTOS' });
  }
  const path = `/api/share/${encodeURIComponent(code)}`;
  const deadline = requestDeadline(signal, 20000);
  try {
    const response = await fetch(`${path}/download-ticket`, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: deadline.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ photoIds, projectId, format: photoIds.length === 1 ? 'file' : 'zip' }),
    });
    const data = await response.json().catch(error => {
      if (deadline.signal.aborted) throw error;
      return null;
    });
    if (!response.ok || typeof data?.ticket !== 'string') {
      const errorCode = data?.error;
      const message = response.status === 410 || response.status === 404 && errorCode === 'NOT_FOUND'
        ? publicShareUnavailableMessage(errorCode)
        : data?.error === 'PHOTO_NOT_FOUND' ? '部分作品已移出分享，请重新加载后再选。'
          : data?.error === 'SHARED_MEDIA_UNAVAILABLE' ? '部分作品没有可下载的原图或高清版，请调整选择后重试。'
            : response.status === 413 ? PUBLIC_SHARE_DOWNLOAD_LIMIT_MESSAGE
              : '暂时无法下载，请重试。';
      throw Object.assign(new Error(message), { status: response.status, code: errorCode });
    }
    return { url: `${path}/download?ticket=${encodeURIComponent(data.ticket)}`, highQualityCount: Number(data.highQualityCount) || 0 };
  } catch (error) {
    const failure = deadline.error(error);
    if (failure instanceof TypeError) throw Object.assign(new Error('网络连接失败，请稍后重试。'), { cause: failure });
    throw failure;
  } finally { deadline.close(); }
}
