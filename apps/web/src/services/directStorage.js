import { getMediaKind, videoFileSource } from '../utils/photoMedia';
import { request } from './request';
import { getToken } from './authService';
import { tabWorkspaceHeaders } from './sessionToken';
import { createMediaDownloader } from './mediaDownload';
import { clearDirectMediaUrlCache, getDirectMediaCache, peekDirectMediaCache } from './directMediaCache';
export { clearDirectMediaUrlCache };

function canAttemptDirectStorage() {
  return typeof window !== 'undefined' && window.location && window.location.protocol === 'http:';
}

export function isDirectMediaDenied(error) {
  // The signer also returns 404 for a valid photo without a direct storage key.
  return [401, 403].includes(error.status) || (error.status === 404 && error.details?.error === 'photo not found');
}

async function requestJson(path, options = {}) {
  if (!getToken()) return null;
  try {
    return await request(path, {
      method: options.method, data: options.body, signal: options.signal, headers: options.headers, timeoutMs: 15000, cache: 'no-store',
      readResponse: response => response.json(),
    });
  } catch (error) {
    if (options.reportDenied && isDirectMediaDenied(error)) throw error;
    if ([401, 403, 409].includes(error.status) || error.code === 'AUTH_SESSION_CHANGED') return null;
    throw error;
  }
}

export async function getDirectStorageStatus(scope) {
  if (!canAttemptDirectStorage()) return { eligible: false };
  const cache = getDirectMediaCache(scope);
  const headers = scope && { 'x-mamage-unit-id': scope.unit };
  if (cache.status?.expiresAt > Date.now()) return cache.status.value;
  if (!cache.statusRequest) {
    const pending = requestJson('/api/photos/direct-status', { headers, reportDenied: Boolean(scope) })
      .then((result) => {
        if (cache !== getDirectMediaCache(scope)) return { eligible: false };
        if (result) cache.status = { value: result, expiresAt: Date.now() + (result.eligible ? 30000 : 2000) };
        return result || { eligible: false };
      })
      .catch(error => {
        if (scope && isDirectMediaDenied(error) && cache === getDirectMediaCache(scope)) {
          clearDirectMediaUrlCache();
          throw error;
        }
        return { eligible: false };
      })
      .finally(() => { if (cache.statusRequest === pending) cache.statusRequest = null; });
    cache.statusRequest = pending;
  }
  return cache.statusRequest;
}

function leaseKey(photoId, variant, options) {
  return `${photoId}:${variant}:${options.download ? '1' : '0'}:${options.original ? '1' : '0'}`;
}

function freshLease(cache, key) {
  const lease = cache?.urls.get(key);
  return lease && lease.expiresAt > Date.now() + lease.refreshBefore ? lease : null;
}

export function peekViewerDirectMediaLease(photoId, variant, scope) {
  const cache = peekDirectMediaCache(scope);
  return cache?.status?.value.eligible && cache.status.expiresAt > Date.now()
    ? freshLease(cache, leaseKey(photoId, variant, {})) : null;
}

export async function getDirectMediaLease(photoId, variant = 'original', options = {}) {
  if (!photoId || !canAttemptDirectStorage()) return null;
  const { scope } = options;
  const cache = getDirectMediaCache(scope);
  const status = await getDirectStorageStatus(scope);
  if (cache !== getDirectMediaCache(scope) || !status?.eligible) return null;
  // Several slides can share the same pending check. Only sign a slide that is still needed.
  if (options.isCurrent && !options.isCurrent()) return null;

  const download = options.download ? '1' : '0';
  const original = options.original ? '1' : '0';
  const key = leaseKey(photoId, variant, options);
  const cached = freshLease(cache, key);
  if (!options.forceRefresh && cached) return cached;
  const existing = cache.requests.get(key);
  if (existing && (!options.forceRefresh || existing.refresh)) return existing.promise;
  if (options.forceRefresh) cache.urls.delete(key);
  // Network/signing latency consumes the lifetime; a short capability must not be extended by the client.
  const startedAt = Date.now(), entry = { refresh: !!options.forceRefresh };
  entry.promise = requestJson(`/api/photos/${encodeURIComponent(String(photoId))}/direct-url?variant=${encodeURIComponent(variant)}&download=${download}&original=${original}`, {
    headers: scope && { 'x-mamage-unit-id': scope.unit }, reportDenied: Boolean(scope),
  })
    .then((result) => {
      if (cache !== getDirectMediaCache(scope) || !result?.url) return null;
      const seconds = result.expiresIn == null ? 900 : Number(result.expiresIn);
      const expiresAt = startedAt + seconds * 1000;
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
      let invalidated = false;
      const lease = {
        url: result.url,
        expiresAt,
        refreshBefore: Math.min(30000, seconds * 500),
        isCurrent: () => !invalidated && cache === peekDirectMediaCache(scope),
        invalidate() {
          invalidated = true;
          if (cache.urls.get(key) === lease) cache.urls.delete(key);
        },
      };
      if (cache.requests.get(key) === entry) {
        cache.urls.delete(key);
        cache.urls.set(key, lease);
        if (cache.urls.size > 128) cache.urls.delete(cache.urls.keys().next().value);
      }
      return lease;
    })
    .catch(error => {
      if (cache !== getDirectMediaCache(scope)) return null;
      if (scope && isDirectMediaDenied(error)) clearDirectMediaUrlCache();
      throw error;
    })
    .finally(() => { if (cache.requests.get(key) === entry) cache.requests.delete(key); });
  cache.requests.set(key, entry);
  return entry.promise;
}

export async function getDirectMediaUrl(photoId, variant = 'original', options = {}) {
  return (await getDirectMediaLease(photoId, variant, options))?.url ?? null;
}

export async function getDirectZipJob(jobId, { signal, headers } = {}) {
  if (!jobId || !canAttemptDirectStorage()) return null;
  return requestJson(`/api/photos/zip-direct/${encodeURIComponent(String(jobId))}`, { signal, headers });
}

export async function listActiveDirectZipJobs({ signal, headers } = {}) {
  if (!canAttemptDirectStorage()) return [];
  const result = await requestJson('/api/photos/zip-direct', { signal, headers });
  return result && Array.isArray(result.jobs) ? result.jobs : [];
}

export async function cancelDirectZipJob(jobId, { headers } = {}) {
  if (!jobId || !canAttemptDirectStorage()) return null;
  return requestJson(`/api/photos/zip-direct/${encodeURIComponent(String(jobId))}/cancel`, { method: 'POST', headers });
}

export function triggerDirectDownload(url) {
  if (!url || typeof document === 'undefined') return false;
  const anchor = document.createElement('a');
  anchor.href = url;
  // 跨域下载是否保存由签名 URL 的 Content-Disposition 决定；不要依赖 download 属性。
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  try { anchor.click(); } finally { anchor.remove(); }
  return true;
}

const downloadCurrentOriginal = createMediaDownloader({
  getDirectUrl: (photoId, options) => getDirectMediaUrl(photoId, 'original', { ...options, download: true, forceRefresh: true }),
  getFallbackUrl: async ({ photoId, url, original }) => {
    const source = value => original && value ? `${value}${value.includes('?') ? '&' : '?'}original=1` : value;
    if (!photoId || !getToken()) return source(url);
    const fresh = await request(`/api/photos/${encodeURIComponent(String(photoId))}`, { timeoutMs: 10000, cache: 'no-store' });
    if (getMediaKind(fresh) === 'video') return videoFileSource(fresh.url, fresh.playbackUrl || fresh.playback_url)?.url;
    return source(fresh?.url);
  },
});

export function downloadOriginalMedia(options) {
  const token = getToken();
  const workspace = tabWorkspaceHeaders(token);
  return downloadCurrentOriginal(options, () => {
    if (token !== getToken() || workspace !== tabWorkspaceHeaders(token)) {
      throw new Error('账号或工作空间已切换，请重新下载');
    }
  });
}
