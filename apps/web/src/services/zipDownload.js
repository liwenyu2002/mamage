import { assertCurrentSession, getToken, tabWorkspaceHeaders } from './sessionToken';
import { apiUrl, request } from './request';

// 非安全上下文（校内 IP 的 http 页面）没有 File System Access API。用 Bearer 换取一个
// 短时一次性票据，再交给浏览器原生下载管理器，避免数 GB ZIP 全部暂存在页面内存。
export async function startNativeZipDownload({ photoIds, zipName, videoOnly = false, articlePack, signal, headers, token = getToken() }) {
  if (!token) throw new Error('NOT_LOGGED_IN');
  assertCurrentSession(token);
  const workspace = tabWorkspaceHeaders(token);
  const data = await request('/api/photos/zip-ticket', {
    method: 'POST', signal, headers, redirect: 'error', data: { photoIds, zipName, videoOnly, articlePack },
  });
  assertCurrentSession(token);
  if (workspace !== tabWorkspaceHeaders(token)) throw new Error('工作空间已切换，请重新下载');
  // Older servers ignore unknown fields and would silently return a generic, deduplicated ZIP.
  if (articlePack && data?.articlePack !== true) throw new Error('图库暂不支持大稿打包，请减少配图后重试');
  if (!data || !data.ticket) throw new Error('DOWNLOAD_TICKET_MISSING');
  if (signal?.aborted) throw Object.assign(new Error('DOWNLOAD_CANCELLED'), { name: 'AbortError' });

  const a = document.createElement('a');
  a.href = apiUrl(`/api/photos/zip?ticket=${encodeURIComponent(data.ticket)}`);
  a.referrerPolicy = 'no-referrer';
  a.download = zipName || (videoOnly ? 'videos.zip' : 'photos.zip');
  document.body.appendChild(a);
  a.click();
  a.remove();
}
