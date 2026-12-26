import { assertCurrentSession, getToken } from './sessionToken';
import { apiUrl, request } from './request';

// 非安全上下文（校内 IP 的 http 页面）没有 File System Access API。用 Bearer 换取一个
// 短时一次性票据，再交给浏览器原生下载管理器，避免数 GB ZIP 全部暂存在页面内存。
export async function startNativeZipDownload({ photoIds, zipName, videoOnly = false, signal, headers, token = getToken() }) {
  if (!token) throw new Error('NOT_LOGGED_IN');
  assertCurrentSession(token);
  const data = await request('/api/photos/zip-ticket', {
    method:'POST', signal, headers, data:{photoIds, zipName, videoOnly},
  });
  assertCurrentSession(token);
  if (!data || !data.ticket) throw new Error('DOWNLOAD_TICKET_MISSING');
  if (signal?.aborted) throw Object.assign(new Error('DOWNLOAD_CANCELLED'), { name: 'AbortError' });

  const a = document.createElement('a');
  a.href = apiUrl(`/api/photos/zip?ticket=${encodeURIComponent(data.ticket)}`);
  a.download = zipName || (videoOnly ? 'videos.zip' : 'photos.zip');
  document.body.appendChild(a);
  a.click();
  a.remove();
}
