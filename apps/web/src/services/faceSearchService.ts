// src/services/faceSearchService.ts
// 以脸搜图（上传自拍）。上传走 multipart，不能经 request()（它按 JSON 序列化）。
import { assertCurrentSession, getToken, sessionHeaders } from './sessionToken';

export interface FindMeResult {
  ok: boolean;
  status: number;
  data: any | null;
}

/** POST /api/faces/find-me（登录态）或 /api/faces/find-me/share（分享态） */
export async function searchByFace(file: File, options: { shareCode?: string; projectId?: number | string; signal?: AbortSignal } = {}): Promise<FindMeResult> {
  const fd = new FormData();
  fd.append('photo', file, file.name || 'find-me.jpg');
  const token = options.shareCode ? null : getToken();
  let path = '/api/faces/find-me';
  if (options.projectId) fd.append('projectId', String(options.projectId));
  if (options.shareCode) {
    fd.append('shareCode', options.shareCode);
    path = '/api/faces/find-me/share';
  }
  const response = await fetch(path, { method: 'POST', headers: sessionHeaders(token), body: fd, credentials: 'same-origin', signal: options.signal });
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  if (!options.shareCode) assertCurrentSession(token);
  return { ok: response.ok, status: response.status, data };
}
