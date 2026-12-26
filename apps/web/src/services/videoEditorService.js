import { fetchAlbumMediaPage } from './albumMediaPage';
import { confirmDirectUpload, requireUploadReceipt } from './uploadReceipt';
import { request } from './request';
import { MAX_VIDEO_UPLOAD_BYTES, MAX_VIDEO_UPLOAD_TEXT, MAX_VIDEO_API_FALLBACK_BYTES } from '../constants/videoUpload';

// 生产版与图库共用同一套后端和当前登录用户的 JWT。
// 不再使用双后端联调阶段的独立视频入口、媒体代理或共享开发密钥。
const VIDEO_API = '/api';
const videoRequest = (path, options) => request(`${VIDEO_API}${path}`, options);
const MAX_EDITOR_VIDEO_BYTES = MAX_VIDEO_UPLOAD_BYTES;

async function requestRoughCut(payload, options = {}) {
  return videoRequest('/ai/video/rough-cut', { method: 'POST', ...options, data: payload, timeoutMs: 120000 });
}

async function listVideoAssets(headers, { signal } = {}) {
  return videoRequest('/video-projects/assets', { headers, signal });
}

export async function probeVideoAssetAudio({ assetId, productionPhotoId }, { headers, signal } = {}) {
  const { hasAudio } = await videoRequest('/video-projects/assets', {
    data: productionPhotoId ? { probeGalleryAudioFor: productionPhotoId } : { probeAudioFor: assetId },
    headers, signal, cache: 'no-store', timeoutMs: 12000,
  });
  return hasAudio;
}

function emitProgress(callback, event) {
  if (typeof callback === 'function') callback(event);
}

function uploadSignedPost(upload, file, onProgress) {
  if (!upload || !upload.uploadUrl || !upload.formFields) throw new Error('DIRECT_VIDEO_UPLOAD_INVALID');
  const form = new FormData();
  Object.entries(upload.formFields).forEach(([key, value]) => form.append(key, String(value)));
  form.append('file', file, file.name || 'video.mp4');
  if (typeof XMLHttpRequest === 'undefined') {
    return fetch(upload.uploadUrl, { method: 'POST', body: form, credentials: 'omit' }).then(async (response) => {
      if (!response.ok) {
        const error = new Error(`direct video upload failed ${response.status}`);
        error.status = response.status;
        error.body = await response.text();
        throw error;
      }
      emitProgress(onProgress, { loaded: file.size || 0, total: file.size || 0 });
    });
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', upload.uploadUrl, true);
    xhr.withCredentials = false;
    xhr.upload.onprogress = (event) => emitProgress(onProgress, {
      loaded: event.loaded || 0,
      total: event.lengthComputable ? event.total : (file.size || 0),
    });
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      const error = new Error(`direct video upload failed ${xhr.status}`);
      error.status = xhr.status;
      error.body = xhr.responseText || '';
      reject(error);
    };
    xhr.onerror = () => {
      const error = new Error('direct video upload network error');
      error.status = xhr.status || 0;
      error.body = xhr.responseText || '';
      reject(error);
    };
    xhr.send(form);
  });
}

async function abortDirectVideoAsset(sessionId, headers) {
  if (!sessionId) return;
  try {
    await videoRequest('/video-projects/assets/direct/abort', { method: 'POST', data: { sessionId }, headers });
  } catch (_) {
    // The server cleans up incomplete short-lived uploads as a second line of defense.
  }
}

function shouldFallbackToServer(error, file) {
  if (Number(file && file.size) > MAX_VIDEO_API_FALLBACK_BYTES) return false;
  return !error || ![401, 403, 413, 415].includes(Number(error.status));
}

export function confirmVideoAsset(sessionId, headers) {
  return confirmDirectUpload(() => videoRequest('/video-projects/assets/direct/complete', {
    method: 'POST', data: { sessionId }, headers, timeoutMs: 60000,
  }), { readId: result => result?.asset?.assetId, message: '服务器尚未确认素材，点击「核对上传」可取回回执' });
}

async function uploadVideoAsset(file, metadata = {}, { onProgress, headers } = {}) {
  if (!file) throw new Error('请选择视频文件');
  if (Number(file.size) > MAX_EDITOR_VIDEO_BYTES) {
    const error = new Error(`视频不能超过 ${MAX_VIDEO_UPLOAD_TEXT}`);
    error.status = 413;
    throw error;
  }
  const payload = {
    fileName: file.name || 'video.mp4',
    fileSize: file.size || 0,
    mimeType: file.type || '',
    duration: metadata.duration || 0,
    width: metadata.width || 0,
    height: metadata.height || 0,
    hasAudio: metadata.hasAudio === true,
  };
  let sessionId = null;
  try {
    emitProgress(onProgress, { phase: 'preparing', loaded: 0, total: file.size || 0 });
    const init = await videoRequest('/video-projects/assets/direct/init', { method: 'POST', data: payload, headers });
    sessionId = init && init.sessionId;
    await uploadSignedPost(init && init.upload, file, (event) => emitProgress(onProgress, {
      phase: 'uploading', loaded: event.loaded, total: event.total || file.size || 0,
    }));
    emitProgress(onProgress, { phase: 'completing', sessionId, loaded: file.size || 0, total: file.size || 0 });
    const result = await confirmVideoAsset(sessionId, headers);
    emitProgress(onProgress, { phase: 'done', loaded: file.size || 0, total: file.size || 0 });
    return result;
  } catch (error) {
    if (error.directUploadCompletionUnknown || error.directUploadCompletionRejected) throw error;
    await abortDirectVideoAsset(sessionId, headers);
    if (!shouldFallbackToServer(error, file)) {
      if (Number(file.size) > MAX_VIDEO_API_FALLBACK_BYTES && !error.userMessage) {
        error.userMessage = '超过 5GB 的视频必须直传对象存储，请检查网络或稍后重试';
      }
      throw error;
    }
  }

  const form = new FormData();
  form.append('file', file);
  emitProgress(onProgress, { phase: 'fallback', loaded: 0, total: file.size || 0 });
  const response = await videoRequest('/video-projects/assets', { method: 'POST', data: form, headers, timeoutMs: 30 * 60 * 1000 });
  emitProgress(onProgress, { phase: 'done', loaded: file.size || 0, total: file.size || 0 });
  return requireUploadReceipt(response, response?.asset?.assetId);
}

async function analyzeVideoAsset(assetId, options = {}) {
  // Full-duration temporal understanding samples and understands the whole
  // timeline. A five-minute browser deadline is too short for longer sources.
  return videoRequest(`/video-projects/assets/${assetId}/analyze`, { ...options, method: 'POST', timeoutMs: 30 * 60 * 1000 });
}

async function listVideoProjects(headers) {
  return videoRequest('/video-projects', { headers });
}

async function createVideoProject(payload, headers) {
  return videoRequest('/video-projects', { method: 'POST', data: payload, headers });
}

async function getVideoProject(id, headers, { includeRenderHistory, beforeId, signal } = {}) {
  return videoRequest(`/video-projects/${encodeURIComponent(id)}`, {
    headers, signal,
    ...(includeRenderHistory ? { cache: 'no-store', timeoutMs: 12000,
      data: { includeRenderHistory: '1', renderBeforeId: beforeId } } : {}),
  });
}

async function updateVideoProject(id, payload, headers) {
  return videoRequest(`/video-projects/${id}`, { method: 'PUT', data: payload, headers });
}

async function deleteVideoProject(id) {
  return videoRequest(`/video-projects/${id}`, { method: 'DELETE' });
}

async function startVideoRender(projectId, options = {}, headers, signal) {
  return videoRequest(`/video-projects/${projectId}/render`, { method: 'POST', data: options, headers, signal, timeoutMs: 25000 });
}

async function getVideoRender(jobId, headers) {
  return videoRequest(`/video-projects/renders/${jobId}`, { headers });
}

async function cancelVideoRender(jobId, headers) {
  return videoRequest(`/video-projects/renders/${jobId}/cancel`, { method: 'POST', headers });
}

async function listProductionProjectMedia(projectId, options = {}) {
  const media = [];
  let cursor = '';
  const limit = 100;
  for (;;) {
    const page = await fetchAlbumMediaPage(projectId, { ...options, cursor, limit, mediaType: 'video', includeVideoAnalysis: true });
    media.push(...page.list);
    if (!page.hasMore) return media;
    cursor = page.nextCursor;
  }
}

export {
  requestRoughCut,
  listVideoAssets,
  uploadVideoAsset,
  analyzeVideoAsset,
  listVideoProjects,
  createVideoProject,
  getVideoProject,
  updateVideoProject,
  deleteVideoProject,
  startVideoRender,
  getVideoRender,
  cancelVideoRender,
  listProductionProjectMedia,
};
