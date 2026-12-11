import { requestDeadline } from './requestDeadline';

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
  signal?: AbortSignal;
}

export async function fetchPublicShare<T = unknown>(
  code: string,
  { projectId, photoId, limit = 100, offset = 0, cursor, signal }: PublicShareQuery = {},
): Promise<ShareEnvelope<T>> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (photoId) params.set('photoId', String(photoId));
  if (cursor) params.set('cursor', cursor);
  else if (offset) params.set('offset', String(offset));
  if (projectId) params.set('projectId', String(projectId));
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
): Promise<string> {
  const path = `/api/share/${encodeURIComponent(code)}`;
  const deadline = requestDeadline(signal, 20000);
  try {
    const response = await fetch(`${path}/download-ticket`, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: deadline.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ photoIds, projectId }),
    });
    const data = await response.json().catch(error => {
      if (deadline.signal.aborted) throw error;
      return null;
    });
    if (!response.ok || typeof data?.ticket !== 'string') {
      const message = response.status === 410 ? '分享链接已失效。'
        : data?.error === 'PHOTO_NOT_FOUND' ? '部分作品已移出分享，请重新加载后再选。'
          : data?.error === 'SHARED_MEDIA_UNAVAILABLE' ? '部分作品暂时无法打包，请调整选择后重试。'
            : response.status === 413 ? '一次最多下载 1000 项，请分批选择。'
              : '暂时无法下载，请重试。';
      throw new Error(message);
    }
    return `${path}/download?ticket=${encodeURIComponent(data.ticket)}`;
  } catch (error) { throw deadline.error(error); }
  finally { deadline.close(); }
}
