import { request } from './request';

const base = '/api/video-projects';
const options = (headers, signal) => ({ headers, signal, cache: 'no-store', timeoutMs: 12000 });

export async function listVideoPublications(projectId, headers, { signal } = {}) {
  return request(`${base}/${encodeURIComponent(projectId)}/publications`, options(headers, signal));
}

export async function saveVideoPublication(projectId, platform, data, headers, { signal } = {}) {
  return request(`${base}/${encodeURIComponent(projectId)}/publications/${encodeURIComponent(platform)}`, {
    ...options(headers, signal), method: 'PUT', data,
  });
}

export async function listRenderPublications(jobId, headers, { signal } = {}) {
  return request(`${base}/renders/${encodeURIComponent(jobId)}/publications`, options(headers, signal));
}
