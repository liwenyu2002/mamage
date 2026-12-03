import { getMediaKind, videoFileSource } from '../utils/photoMedia';
import { request } from './request';
import { getToken } from './authService';
import { createMediaDownloader } from './mediaDownload';
import { getDirectMediaCache } from './directMediaCache';
export { clearDirectMediaUrlCache } from './directMediaCache';

function canAttemptDirectStorage() {
  return typeof window !== 'undefined' && window.location && window.location.protocol === 'http:';
}

async function requestJson(path, options = {}) {
  if (!getToken()) return null;
  try {
    return await request(path, {
      method: options.method, data: options.body, timeoutMs: 15000, cache: 'no-store',
      readResponse: response => response.json(),
    });
  } catch (error) {
    if ([401, 403, 409].includes(error.status) || error.code === 'AUTH_SESSION_CHANGED') return null;
    throw error;
  }
}

export async function getDirectStorageStatus() {
  if (!canAttemptDirectStorage()) return { eligible: false };
  const cache = getDirectMediaCache();
  if (cache.status?.expiresAt > Date.now()) return cache.status.value;
  if (!cache.statusRequest) {
    const pending = requestJson('/api/photos/direct-status')
      .then((result) => {
        if (cache !== getDirectMediaCache()) return { eligible: false };
        if (result) cache.status = { value: result, expiresAt: Date.now() + (result.eligible ? 30000 : 2000) };
        return result || { eligible: false };
      })
      .catch(() => ({ eligible: false }))
      .finally(() => { if (cache.statusRequest === pending) cache.statusRequest = null; });
    cache.statusRequest = pending;
  }
  return cache.statusRequest;
}

export async function getDirectMediaUrl(photoId, variant = 'original', options = {}) {
  if (!photoId || !canAttemptDirectStorage()) return null;
  const cache = getDirectMediaCache();
  const status = await getDirectStorageStatus();
  if (cache !== getDirectMediaCache() || !status || !status.eligible) return null;

  const download = options.download ? '1' : '0';
  const original = options.original ? '1' : '0';
  const key = `${photoId}:${variant}:${download}:${original}`;
  const cached = cache.urls.get(key);
  if (!options.forceRefresh && cached && cached.expiresAt > Date.now() + 30000) return cached.url;
  const existing = cache.requests.get(key);
  if (existing && (!options.forceRefresh || existing.refresh)) return existing.promise;
  if (options.forceRefresh) cache.urls.delete(key);
  // Network/signing latency consumes the lifetime; a short capability must not be extended by the client.
  const startedAt = Date.now(), entry = { refresh: !!options.forceRefresh };
  entry.promise = requestJson(`/api/photos/${encodeURIComponent(String(photoId))}/direct-url?variant=${encodeURIComponent(variant)}&download=${download}&original=${original}`)
    .then((result) => {
      if (cache !== getDirectMediaCache() || !result?.url) return null;
      const seconds = result.expiresIn == null ? 900 : Number(result.expiresIn);
      if (Number.isFinite(seconds) && seconds > 0 && cache.requests.get(key) === entry) {
        cache.urls.set(key, { url: result.url, expiresAt: startedAt + seconds * 1000 });
      }
      return result.url;
    })
    .finally(() => { if (cache.requests.get(key) === entry) cache.requests.delete(key); });
  cache.requests.set(key, entry);
  return entry.promise;
}

export async function startDirectZipJob({ photoIds, zipName }) {
  if (!canAttemptDirectStorage()) return null;
  const status = await getDirectStorageStatus();
  if (!status || !status.eligible) return null;
  return requestJson('/api/photos/zip-direct', {
    method: 'POST',
    body: { photoIds, zipName },
  });
}

export async function getDirectZipJob(jobId) {
  if (!jobId || !canAttemptDirectStorage()) return null;
  return requestJson(`/api/photos/zip-direct/${encodeURIComponent(String(jobId))}`);
}

export async function listActiveDirectZipJobs() {
  if (!canAttemptDirectStorage()) return [];
  const result = await requestJson('/api/photos/zip-direct');
  return result && Array.isArray(result.jobs) ? result.jobs : [];
}

export async function cancelDirectZipJob(jobId) {
  if (!jobId || !canAttemptDirectStorage()) return null;
  return requestJson(`/api/photos/zip-direct/${encodeURIComponent(String(jobId))}/cancel`, { method: 'POST' });
}

export function triggerDirectDownload(url) {
  if (!url || typeof document === 'undefined') return false;
  const anchor = document.createElement('a');
  anchor.href = url;
  // 跨域下载是否保存由签名 URL 的 Content-Disposition 决定；不要依赖 download 属性。
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  return true;
}

export const downloadOriginalMedia = createMediaDownloader({
  getDirectUrl: (photoId, options) => getDirectMediaUrl(photoId, 'original', { ...options, download: true }),
  getFallbackUrl: async ({ photoId, url, original }) => {
    const source = value => original && value ? `${value}${value.includes('?') ? '&' : '?'}original=1` : value;
    if (!photoId || !getToken()) return source(url);
    const fresh = await request(`/api/photos/${encodeURIComponent(String(photoId))}`, { timeoutMs: 10000 });
    if (getMediaKind(fresh) === 'video') return videoFileSource(fresh.url, fresh.playbackUrl || fresh.playback_url)?.url;
    return source(fresh?.url);
  },
});
