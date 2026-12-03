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
