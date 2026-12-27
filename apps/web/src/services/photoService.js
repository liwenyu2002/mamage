import { readErrorBody } from './httpError.mjs';
import { requestDeadline } from './requestDeadline';
import { confirmDirectUpload, markUploadUnconfirmed, requireUploadReceipt } from './uploadReceipt';
import { mapConcurrent } from '../../../server/lib/editor_shared/mapConcurrent.mjs';
import { assertCurrentSession, getToken, sessionHeaders } from './sessionToken';
// src/services/photoService.js
import { request, BASE_URL } from './request';
import { fetchLatestByType, fetchRandomByProject, getPhotoById, searchPhotos } from './photoQueryService';
import { createClientRequestId } from '../utils/clientRequestId';
import { MAX_VIDEO_UPLOAD_BYTES, MAX_VIDEO_UPLOAD_TEXT, MAX_VIDEO_API_FALLBACK_BYTES } from '../constants/videoUpload';

// 默认串行(并发 1，原 4)：公网经 cloudflared 慢隧道(~0.37MB/s)上传，多张并发会把带宽切分，
// 单张大图耗时轻松超过 Cloudflare 源站 100s 上限触发 524。串行让每张都独享全部隧道带宽——
// 100s×0.37MB/s≈37MB，覆盖几乎所有原图，从而在【完全不压缩、不掉画质】的前提下稳过超时。
// 代价是多张照片依次上传较慢，但可靠且原图无损；需要更快可用 window.__MAMAGE_UPLOAD_CONCURRENCY__ 调高。
const DEFAULT_UPLOAD_CONCURRENCY = Math.max(1, Number(
  typeof window !== 'undefined' && window.__MAMAGE_UPLOAD_CONCURRENCY__ || 1
));
const FRONTEND_MAX_VIDEO_UPLOAD_BYTES = MAX_VIDEO_UPLOAD_BYTES;
const FRONTEND_MAX_VIDEO_UPLOAD_TEXT = MAX_VIDEO_UPLOAD_TEXT;
const UPLOAD_CONFIRMATION_TIMEOUT_MS = 120000;
const UPLOAD_IDLE_TIMEOUT_MS = 120000;
// The multipart API fallback may run faststart and two poster attempts before responding.
const VIDEO_API_CONFIRMATION_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_LAN_UPLOAD_API_BASES = [];
const UPLOAD_PROBE_TIMEOUT_MS = Math.max(250, Number(
  typeof window !== 'undefined' && window.__MAMAGE_UPLOAD_PROBE_TIMEOUT_MS__ || 800
));
let uploadApiBasePromise = null;

function setUploadProbeDebugState(base, source, extra = {}) {
  if (typeof window === 'undefined') return;
  try {
    window.__MAMAGE_UPLOAD_SELECTED_BASE__ = base || '';
    window.__MAMAGE_UPLOAD_SELECTED_BASE_SOURCE__ = source || '';
    if (extra.candidates) window.__MAMAGE_UPLOAD_CANDIDATE_BASES__ = extra.candidates;
    if (extra.error) window.__MAMAGE_UPLOAD_PROBE_ERROR__ = extra.error;else
    delete window.__MAMAGE_UPLOAD_PROBE_ERROR__;
  } catch (e) {

    // ignore debug-state failures
  }}

function isVideoFile(file) {
  const mime = String(file && file.type || '').toLowerCase();
  if (mime.startsWith('video/')) return true;
  return SUPPORTED_VIDEO_EXTS.has(getFileExt(file?.name));
}

function getUploadFileLimitError(file) {
  if (isVideoFile(file) && Number(file && file.size) > FRONTEND_MAX_VIDEO_UPLOAD_BYTES) {
    const maxText = MAX_VIDEO_UPLOAD_TEXT;
    const err = new Error(`视频不能超过 ${maxText}`);
    err.code = 'FRONTEND_VIDEO_TOO_LARGE';
    err.status = 413;
    err.maxFileBytes = FRONTEND_MAX_VIDEO_UPLOAD_BYTES;
    err.userMessage = `视频不能超过 ${maxText}`;
    return err;
  }
  return null;
}

function normalizeApiBase(base) {
  const raw = String(base || '').trim();
  if (!raw) return '';
  return raw.replace(/\/+$/, '');
}

function parseUploadLanBases(value) {
  if (Array.isArray(value)) return value;
  return String(value || '').
  split(',').
  map((item) => item.trim()).
  filter(Boolean);
}

function isSameOriginBase(base) {
  if (typeof window === 'undefined' || !base) return false;
  try {
    return new URL(base, window.location.href).origin === window.location.origin;
  } catch (e) {
    return false;
  }
}

function canUseUploadBaseInBrowser(base) {
  if (typeof window === 'undefined' || !base) return false;
  try {
    const target = new URL(base, window.location.href);
    if (!/^https?:$/.test(target.protocol)) return false;
    // HTTPS pages cannot upload to HTTP LAN endpoints because browsers block mixed content.
    if (window.location.protocol === 'https:' && target.protocol === 'http:') return false;
    return true;
  } catch (e) {
    return false;
  }
}

function getUploadCandidateBases() {
  if (typeof window === 'undefined') return [];
  const explicitBase = normalizeApiBase(window.__MAMAGE_UPLOAD_API_BASE__);
  const lanBases = parseUploadLanBases(window.__MAMAGE_UPLOAD_LAN_BASES__);
  const seen = new Set();
  const candidates = [explicitBase, ...lanBases, ...DEFAULT_LAN_UPLOAD_API_BASES].
  map(normalizeApiBase).
  filter(Boolean).
  filter((base) => {
    if (seen.has(base)) return false;
    seen.add(base);
    return canUseUploadBaseInBrowser(base);
  }).
  map((base) => isSameOriginBase(base) ? '' : base).
  filter((base) => base !== '');
  return candidates;
}

if (typeof window !== 'undefined') {
  setUploadProbeDebugState('', 'probe-not-started', { candidates: getUploadCandidateBases() });
}

async function probeUploadApiBase(base) {
  const normalized = normalizeApiBase(base);
  if (!normalized) return false;
  if (typeof fetch === 'undefined') return false;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), UPLOAD_PROBE_TIMEOUT_MS) : null;
  try {
    const resp = await fetch(`${normalized}/api/health?uploadProbe=${Date.now()}`, {
      method: 'GET',
      mode: 'cors',
      credentials: 'include',
      cache: 'no-store',
      signal: controller ? controller.signal : undefined
    });
    return !!(resp && resp.ok);
  } catch (e) {
    return false;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function getUploadApiBase() {
  if (typeof window === 'undefined') return normalizeApiBase(BASE_URL);
  if (!uploadApiBasePromise) {
    uploadApiBasePromise = (async () => {
      const fallbackBase = normalizeApiBase(BASE_URL);
      const candidates = getUploadCandidateBases();
      setUploadProbeDebugState('', 'probing', { candidates });
      const detectedBase = candidates.length ? await new Promise((resolve) => {
        let pending = candidates.length;
        let settled = false;
        candidates.forEach((base) => {
          probeUploadApiBase(base).then((ok) => {
            if (ok && !settled) {
              settled = true;
              resolve(base);
            }
          }).catch(() => false).finally(() => {
            pending -= 1;
            if (pending <= 0 && !settled) {
              settled = true;
              resolve('');
            }
          });
        });
      }) : '';
      if (detectedBase) {
        setUploadProbeDebugState(detectedBase, 'lan-probe', { candidates });

        console.info('[photoService] upload API using LAN endpoint:', detectedBase);
        return detectedBase;
      }
      setUploadProbeDebugState(fallbackBase, fallbackBase ? 'api-base' : 'same-origin', { candidates });
      return fallbackBase;
    })();
  }
  return uploadApiBasePromise;
}

function warmUploadApiProbe() {
  return getUploadApiBase().catch((err) => {
    setUploadProbeDebugState(normalizeApiBase(BASE_URL), 'probe-error', {
      candidates: getUploadCandidateBases(),
      error: err && err.message ? err.message : String(err || 'unknown')
    });
    return normalizeApiBase(BASE_URL);
  });
}

function resolveUploadApiUrl(path, uploadApiBase = '') {
  const normalizedPath = String(path || '').startsWith('/') ? String(path || '') : `/${path || ''}`;
  const base = normalizeApiBase(uploadApiBase);
  return base ? `${base}${normalizedPath}` : normalizedPath;
}

async function requestUploadJson(path, options = {}, uploadApiBase = '') {
  const base = normalizeApiBase(uploadApiBase);
  const timeoutMs = path.endsWith('/complete') ? UPLOAD_CONFIRMATION_TIMEOUT_MS : 30000;
  const { scope, ...requestOptions } = options;
  if (scope) assertPhotoUploadScope(scope);
  const requestHeaders = scope ? { ...options.headers, ...scope.headers } : options.headers;
  if (!base) {
    const response = await request(path, { ...requestOptions, headers: requestHeaders, timeoutMs });
    if (scope) assertPhotoUploadScope(scope);
    return response;
  }

  const method = (options.method || 'GET').toUpperCase();
  let url = resolveUploadApiUrl(path, base);
  const token = scope ? scope.token : getToken();
  const headers = sessionHeaders(token, { 'Content-Type': 'application/json', ...requestHeaders });
  const fetchOpts = {
    method,
    headers,
    credentials: options.credentials || 'include'
  };
  if (method === 'GET' && options.data && Object.keys(options.data).length) {
    const qs = new URLSearchParams(options.data).toString();
    url += (url.includes('?') ? '&' : '?') + qs;
  } else if (options.data !== undefined) {
    fetchOpts.body = JSON.stringify(options.data);
  }
  const deadline = requestDeadline(options.signal, timeoutMs);
  try {
    const resp = await fetch(url, { ...fetchOpts, signal: deadline.signal });
    const text = await resp.text();
    if (scope) assertPhotoUploadScope(scope);
    else assertCurrentSession(token);
    if (!resp.ok) {
      const err = new Error(`Request failed ${resp.status} ${resp.statusText}`);
      err.status = resp.status;
      err.body = text;
      throw err;
    }
    const ct = resp.headers.get('content-type') || '';
    if (ct.includes('application/json')) return text ? JSON.parse(text) : {};
    return text;
  } catch (error) {
    throw deadline.error(error);
  } finally {
    deadline.close();
  }
}

function emitUploadProgress(onProgress, event) {
  if (typeof onProgress !== 'function') return;
  try {
    onProgress(event);
  } catch (e) {

    // Progress callbacks must not break uploads.
  }}

function readHeader(headersText, name) {
  const target = String(name || '').toLowerCase();
  const lines = String(headersText || '').split(/\r?\n/);
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    if (line.slice(0, idx).trim().toLowerCase() === target) return line.slice(idx + 1).trim();
  }
  return '';
}

async function requestWithUploadProgress({ url, method = 'POST', headers = {}, body, withCredentials = false,
  onProgress, onUploadComplete, signal, confirmationTimeoutMs = UPLOAD_CONFIRMATION_TIMEOUT_MS }) {
  if (typeof XMLHttpRequest === 'undefined') {
    const deadline = requestDeadline(signal, UPLOAD_IDLE_TIMEOUT_MS + confirmationTimeoutMs);
    try {
      const resp = await fetch(url, {
        method,
        headers,
        body,
        credentials: withCredentials ? 'include' : 'same-origin',
        signal: deadline.signal,
      });
      onUploadComplete?.();
      const responseText = await resp.text();
      emitUploadProgress(onProgress, { loaded: 1, total: 1 });
      const headersText = Array.from(resp.headers, ([name, value]) => `${name}: ${value}`).join('\r\n');
      return { status: resp.status, statusText: resp.statusText, responseText, headers: headersText };
    } catch (error) {
      throw deadline.error(error);
    } finally {
      deadline.close();
    }
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let timer, sentBytes = 0, uploadComplete = false;
    function armTimer(timeoutMs, message) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        reject(Object.assign(new Error(message), { status: 0 }));
        xhr.abort();
      }, timeoutMs);
    }
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
    function cancel() {
      cleanup();
      reject(signal.reason);
      xhr.abort();
    }
    xhr.open(method, url, true);
    xhr.withCredentials = !!withCredentials;
    Object.entries(headers || {}).forEach(([key, value]) => {
      if (value !== undefined && value !== null) xhr.setRequestHeader(key, String(value));
    });
    xhr.upload.onprogress = (event) => {
      if (!uploadComplete && event.loaded > sentBytes) {
        sentBytes = event.loaded;
        armTimer(UPLOAD_IDLE_TIMEOUT_MS, '上传传输超时');
      }
      emitUploadProgress(onProgress, {
        loaded: event.loaded,
        total: event.lengthComputable ? event.total : 0
      });
    };
    xhr.upload.onload = () => {
      uploadComplete = true;
      armTimer(confirmationTimeoutMs, '上传确认超时');
      onUploadComplete?.();
    };
    xhr.onload = () => {
      cleanup();
      resolve({
        status: xhr.status,
        statusText: xhr.statusText,
        responseText: xhr.responseText,
        headers: xhr.getAllResponseHeaders ? xhr.getAllResponseHeaders() : ''
      });
    };
    xhr.onerror = () => {
      cleanup();
      const err = new Error('Network error during upload');
      err.status = xhr.status || 0;
      err.body = xhr.responseText || '';
      reject(err);
    };
    xhr.onabort = () => {
      cleanup();
      reject(new Error('上传请求已取消'));
    };
    if (signal?.aborted) return cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    armTimer(UPLOAD_IDLE_TIMEOUT_MS, '上传传输超时');
    try {
      xhr.send(body);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

async function getPhotoPersonObservations(photoId, { signal, headers } = {}) {
  if (!/^\d+$/.test(String(photoId))) throw new Error('Invalid photo ID');
  return request(`/api/photos/${encodeURIComponent(String(photoId))}/faces/observations`, { method: 'GET', signal, headers });
}

async function updatePhoto(photoId, data = {}, { signal } = {}) {
  if (photoId === undefined || photoId === null || String(photoId).trim() === '') {
    throw new Error('updatePhoto: photoId is required');
  }
  return request(`/api/photos/${encodeURIComponent(String(photoId).trim())}`, {
    method: 'PATCH',
    data, signal
  });
}

// 批量把照片移入/移出时间线环节；sectionId 为 null 表示移出（回落"未归类"）
async function assignPhotosTimelineSection(photoIds, sectionId) {
  const ids = (Array.isArray(photoIds) ? photoIds : [photoIds]).
  map((v) => Number(v)).
  filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) throw new Error('assignPhotosTimelineSection: photoIds is required');
  const result = await request('/api/photos/assign-section', {
    method: 'POST',
    data: { photoIds: ids, timelineSectionId: sectionId === null || sectionId === undefined ? null : Number(sectionId) }
  });
  if (!Number.isSafeInteger(result?.updated) || result.updated < 0) {
    const message = '尚未收到移动确认，请刷新相册查看照片所在环节';
    throw Object.assign(new Error(message), {userMessage:message});
  }
  return result;
}

async function detectPhotoFaces(photoId, { force = false, projectId } = {}) {
  if (photoId === undefined || photoId === null || String(photoId).trim() === '') {
    throw new Error('detectPhotoFaces: photoId is required');
  }
  const sid = String(photoId).trim();
  const encodedId = encodeURIComponent(sid);
  const baseData = {};
  if (force) baseData.force = 1;
  if (projectId !== undefined && projectId !== null && String(projectId).trim() !== '') {
    baseData.projectId = String(projectId).trim();
  }
  const candidates = [
  { url: `/api/photos/${encodedId}/faces/detect`, method: 'POST', data: { ...baseData } },
  { url: `/api/photos/${encodedId}/faces`, method: 'POST', data: { detect: 1, ...baseData } },
  { url: `/api/photos/${encodedId}/faces`, method: 'GET', data: { detect: 1, ...baseData } },
  { url: '/api/faces/detect', method: 'POST', data: { photoId: sid, ...baseData } },
  { url: '/api/faces', method: 'GET', data: { photoId: sid, ...baseData } }];


  let lastErr = null;
  for (const c of candidates) {
    try {
      return await request(c.url, { method: c.method, data: c.data });
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('detectPhotoFaces failed');
}

async function getPhotoFaces(photoId, { projectId, signal, previewBoxes = false } = {}) {
  if (photoId === undefined || photoId === null || String(photoId).trim() === '') {
    throw new Error('getPhotoFaces: photoId is required');
  }
  const sid = String(photoId).trim();
  const encodedId = encodeURIComponent(sid);
  const baseData = { compact: '1' };
  if (previewBoxes) baseData.previewBoxes = '1';
  if (projectId !== undefined && projectId !== null && String(projectId).trim() !== '') {
    baseData.projectId = String(projectId).trim();
  }

  const candidates = [
  { url: `/api/photos/${encodedId}/faces`, method: 'GET', data: { ...baseData } },
  { url: '/api/faces', method: 'GET', data: { photoId: sid, ...baseData } }];


  let lastErr = null;
  for (const c of candidates) {
    try {
      return await request(c.url, { method: c.method, data: c.data, signal });
    } catch (e) {
      if (signal?.aborted || ![404, 405].includes(e?.status)) throw e;
      lastErr = e;
    }
  }
  throw lastErr || new Error('getPhotoFaces failed');
}

async function getFacePersonInfo({ faceId, personId, projectId, reviewCandidates = false, compact = true, pageSize = 24, signal } = {}) {
  const sid = faceId !== undefined && faceId !== null ? String(faceId).trim() : '';
  const pid = personId !== undefined && personId !== null ? String(personId).trim() : '';
  if (!sid && !pid) {
    throw new Error('getFacePersonInfo: faceId or personId is required');
  }

  const q = {};
  if (compact) {q.compact = '1';q.pageSize = pageSize;q.includeAvatar = '0';}
  if (sid && reviewCandidates) q.reviewCandidates = '1';
  if (sid) q.faceId = sid;
  else q.personId = pid;
  if (projectId != null && String(projectId).trim()) q.projectId = String(projectId).trim();

  const encoded = encodeURIComponent(sid || pid);
  const path = sid ? `/api/faces/${encoded}/person` : `/api/persons/${encoded}`;
  return request(path, { method: 'GET', data: q, signal });
}

function getFaceAvatar(faceId, { signal } = {}) {
  return request(`/api/faces/${encodeURIComponent(String(faceId))}/avatar`, { signal });
}

function getFacePersonPhotos({ personId, page = 1, pageSize = 24, signal } = {}) {
  return request(`/api/persons/${encodeURIComponent(String(personId))}/photos`, { data: { page, pageSize }, signal });
}

async function labelFacePerson({ faceId, personId, personName, reviewCandidate = false } = {}) {
  const sid = faceId !== undefined && faceId !== null ? String(faceId).trim() : '';
  const pid = personId !== undefined && personId !== null ? String(personId).trim() : '';
  const pname = personName !== undefined && personName !== null ? String(personName).trim() : '';
  if (!sid) throw new Error('labelFacePerson: faceId is required');
  if (!pid && !pname) throw new Error('labelFacePerson: personId or personName is required');
  return request('/api/faces/label', {
    method: 'POST',
    data: {
      faceId: sid,
      ...(reviewCandidate ? { reviewCandidate: true } : {}),
      personId: pid || undefined,
      personName: pname || undefined
    }
  });
}

async function renameFacePerson({ personId, personName } = {}) {
  const pid = personId !== undefined && personId !== null ? String(personId).trim() : '';
  const pname = personName !== undefined && personName !== null ? String(personName).trim() : '';
  if (!pid) throw new Error('renameFacePerson: personId is required');
  if (!pname) throw new Error('renameFacePerson: personName is required');
  return request(`/api/persons/${encodeURIComponent(pid)}`, {
    method: 'PATCH',
    data: { personName: pname }
  });
}

async function listFacePersons({ q = '', page = 1, pageSize = 20, signal } = {}) {
  return request('/api/persons', {
    method: 'GET', signal,
    data: {
      q: String(q || '').trim(),
      page,
      pageSize
    }
  });
}

// 更新人物档案（姓名/工号/部门/职位/别名/重要级/备注等）
async function updateFacePerson({ personId, ...fields } = {}) {
  const pid = String(personId || '').trim();
  if (!pid) throw new Error('updateFacePerson: personId is required');
  return request(`/api/persons/${encodeURIComponent(pid)}`, { method: 'PATCH', data: fields });
}

async function mergeFacePersons({ targetPersonId, sourcePersonIds, referenceFaceIds } = {}) {
  const target = Number(targetPersonId);
  const sources = Array.isArray(sourcePersonIds) ?
  sourcePersonIds.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0) :
  [];
  if (!Number.isFinite(target) || target <= 0) {
    throw new Error('mergeFacePersons: targetPersonId is required');
  }
  if (!sources.length) {
    throw new Error('mergeFacePersons: sourcePersonIds is required');
  }
  return request('/api/persons/merge', {
    method: 'POST',
    data: {
      targetPersonId: target,
      sourcePersonIds: sources,
      referenceFaceIds: referenceFaceIds || [],
      referenceSelection: 'manual',
      includeProfiles: false
    }
  });
}

// 系统认错人了？——人物拆分三连：拉脸列表（带头像）→ 智能拆分预览 → 执行拆分
async function getPersonFaces({ personId, page = 1, pageSize = 48, order, signal } = {}) {
  const pid = personId !== undefined && personId !== null ? String(personId).trim() : '';
  if (!pid) throw new Error('getPersonFaces: personId is required');
  return request(`/api/persons/${encodeURIComponent(pid)}/faces`, {
    method: 'GET', signal,
    data: { compact: '1', page, pageSize, order }
  });
}

async function previewPersonSplit({ personId, seedFaceIds, signal } = {}) {
  const pid = personId !== undefined && personId !== null ? String(personId).trim() : '';
  if (!pid) throw new Error('previewPersonSplit: personId is required');
  const seeds = Array.isArray(seedFaceIds) ?
  seedFaceIds.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0) :
  [];
  if (!seeds.length) throw new Error('previewPersonSplit: seedFaceIds is required');
  return request(`/api/persons/${encodeURIComponent(pid)}/split-preview`, {
    method: 'POST',
    data: { seedFaceIds: seeds }, signal
  });
}

async function splitPerson({ personId, moveFaceIds, seedFaceIds, keepFaceIds, adjustedFaceIds, newPersonName } = {}) {
  const pid = personId !== undefined && personId !== null ? String(personId).trim() : '';
  if (!pid) throw new Error('splitPerson: personId is required');
  const moves = Array.isArray(moveFaceIds) ?
  moveFaceIds.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0) :
  [];
  if (!moves.length) throw new Error('splitPerson: moveFaceIds is required');
  return request(`/api/persons/${encodeURIComponent(pid)}/split`, {
    method: 'POST',
    data: {
      includeProfiles: false,
      moveFaceIds: moves,
      seedFaceIds: seedFaceIds || [],
      keepFaceIds,
      adjustedFaceIds,
      newPersonName: newPersonName || undefined
    }
  });
}

async function getFaceClusterConfig() {
  return request('/api/faces/cluster/config', {
    method: 'GET'
  });
}

function normalizeUploadPayload(formDataOrObj) {
  if (formDataOrObj instanceof FormData) {
    const file = formDataOrObj.get('file');
    const fields = {};
    ['projectId', 'timelineSectionId', 'title', 'description', 'type', 'tags'].forEach((key) => {
      const val = formDataOrObj.get(key);
      if (val !== null && val !== undefined) fields[key] = val;
    });
    return { file, fields, formData: formDataOrObj };
  }
  if (formDataOrObj && typeof formDataOrObj === 'object') {
    const { file, projectId, timelineSectionId, title, description, type, tags } = formDataOrObj;
    const fd = new FormData();
    if (file) fd.append('file', file);
    if (projectId !== undefined) fd.append('projectId', String(projectId));
    if (timelineSectionId !== undefined && timelineSectionId !== null && timelineSectionId !== '') {
      fd.append('timelineSectionId', String(timelineSectionId));
    }
    if (title !== undefined) fd.append('title', String(title));
    if (description !== undefined) fd.append('description', String(description));
    if (type !== undefined) fd.append('type', String(type));
    if (tags !== undefined) fd.append('tags', Array.isArray(tags) ? JSON.stringify(tags) : String(tags));
    return {
      file,
      fields: { projectId, timelineSectionId, title, description, type, tags },
      formData: fd
    };
  }
  throw new Error('uploadPhotos: expected FormData or { file, projectId, timelineSectionId, title, type, tags }');
}

function parseMaybeJsonTags(tags) {
  if (tags === undefined || tags === null || tags === '') return undefined;
  if (Array.isArray(tags)) return tags;
  if (typeof tags === 'string') {
    try {
      const parsed = JSON.parse(tags);
      return Array.isArray(parsed) ? parsed : tags;
    } catch (e) {
      return tags;
    }
  }
  return tags;
}

function getFileExt(name) {
  const m = String(name || '').match(/\.([a-zA-Z0-9]{2,8})$/);
  return m && m[1] ? `.${m[1].toLowerCase()}` : '';
}

// 前端支持的格式（与后端 ALLOWED_IMAGE_MIMES / ALLOWED_VIDEO_MIMES 对齐）。HEIC 由后端转码为 JPEG。
// 各厂 RAW：浏览器全显示不了，后端抽内嵌 JPEG 预览转码（与 heic 一路）
const RAW_EXTS_LIST = ['.dng', '.cr2', '.cr3', '.crw', '.nef', '.nrw', '.arw', '.sr2', '.srf', '.raf',
'.orf', '.rw2', '.raw', '.pef', '.srw', '.x3f', '.rwl', '.3fr', '.fff', '.iiq', '.mrw', '.dcr', '.kdc', '.mos', '.erf'];
// avif 浏览器可显示、sharp 可处理，纯增；heic/heif/tiff/RAW 浏览器 <img> 显示不了（由后端转 JPEG）。
const SUPPORTED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.heic', '.heif', '.tif', '.tiff', ...RAW_EXTS_LIST]);
const SUPPORTED_VIDEO_EXTS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.ogg', '.ogv']);
export const DESKTOP_MEDIA_ACCEPT = ['image/*','video/*', ...SUPPORTED_IMAGE_EXTS, ...SUPPORTED_VIDEO_EXTS].join(',');
const SUPPORTED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/heic', 'image/heif', 'image/tiff']);
const SUPPORTED_VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime', 'video/webm', 'video/ogg', 'video/x-m4v']);

// 浏览器的 <img>/createObjectURL 无法直接显示的图片格式：本地预览会破损，须用占位图而非坏图，
// 且不能走对象存储直传（原图存了也显示不了），一律走后端转码为 JPEG。
const BROWSER_UNDISPLAYABLE_EXTS = new Set(['.heic', '.heif', '.tif', '.tiff', ...RAW_EXTS_LIST]);
export function isBrowserUndisplayableImage(file) {
  if (!file) return false;
  const ext = getFileExt(file.name);
  const mime = String(file.type || '').toLowerCase();
  return BROWSER_UNDISPLAYABLE_EXTS.has(ext) ||
  /image\/(heic|heif|tiff|heic-sequence|heif-sequence)/.test(mime) ||
  /image\/x-(adobe-dng|canon|nikon|sony|fuji|olympus|panasonic|pentax|samsung|sigma|leica|hasselblad|phaseone|minolta|kodak|leaf|epson)/i.test(mime);
}
// 「任何浏览器都显示不了」的图片：tiff + 各厂 RAW（传感器数据）。heic/heif 不算——Safari/苹果系能原生显示，
// 所以 heic 应当先试真预览、失败再退占位（见上传预览组件的 onError 兜底）。
const NEVER_PREVIEWABLE_EXTS = new Set(['.tif', '.tiff', ...RAW_EXTS_LIST]);
export function isNeverBrowserPreviewable(file) {
  if (!file) return false;
  const ext = getFileExt(file.name);
  const mime = String(file.type || '').toLowerCase();
  return NEVER_PREVIEWABLE_EXTS.has(ext) ||
  /image\/tiff/.test(mime) ||
  /image\/x-(adobe-dng|canon|nikon|sony|fuji|olympus|panasonic|pentax|samsung|sigma|leica|hasselblad|phaseone|minolta|kodak|leaf|epson)/i.test(mime);
}
// 预览角标文案：HEIC / TIFF …（拿不到就用「原图」）
export function undisplayableFormatLabel(file) {
  const ext = getFileExt(file && file.name).replace('.', '').toUpperCase();
  if (ext === 'TIF') return 'TIFF';
  return ext || 'RAW';
}

// 上传前校验：不支持的格式直接返回原因（就地拦掉，不跑进度条），支持则返回 null。
export function getUnsupportedReason(file) {
  if (!file) return '空文件';
  const ext = getFileExt(file.name);
  const mime = String(file.type || '').toLowerCase().split(';')[0].trim();
  const ok = SUPPORTED_IMAGE_EXTS.has(ext) || SUPPORTED_VIDEO_EXTS.has(ext) ||
  SUPPORTED_IMAGE_MIMES.has(mime) || SUPPORTED_VIDEO_MIMES.has(mime);
  if (ok) return null;
  const label = ext ? ext.slice(1).toUpperCase() : mime || '未知类型';
  return `暂不支持「${label}」格式，请用 JPG / PNG / HEIC / GIF / WebP 图片或 MP4 / MOV 视频`;
}


function canTryDirectUpload(file) {
  if (!file || typeof File === 'undefined' || !(file instanceof File)) return false;
  if (typeof window !== 'undefined' && window.__MAMAGE_DISABLE_DIRECT_UPLOAD__) return false;
  if (isBrowserUndisplayableImage(file)) return false; // HEIC/TIFF 等必须走服务端转码为 JPEG，不能直传（存了也显示不了）
  const mime = String(file.type || '').toLowerCase();
  const ext = getFileExt(file.name);
  return mime.startsWith('image/') || ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext);
}

async function imageToElement(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('thumbnail decode failed'));
    });
    return { image: img, revoke: () => URL.revokeObjectURL(url) };
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

async function createThumbnailBlob(file, maxDimension = 800, quality = 0.8) {
  let image;
  let cleanup = () => {};
  if (typeof createImageBitmap === 'function') {
    try {
      image = await createImageBitmap(file, { imageOrientation: 'from-image' });
      cleanup = () => {try {image.close();} catch (e) {}};
    } catch (e) {
      const fallback = await imageToElement(file);
      image = fallback.image;
      cleanup = fallback.revoke;
    }
  } else {
    const fallback = await imageToElement(file);
    image = fallback.image;
    cleanup = fallback.revoke;
  }

  try {
    const width = image.width || image.naturalWidth;
    const height = image.height || image.naturalHeight;
    if (!width || !height) throw new Error('thumbnail image has no dimensions');
    const scale = Math.min(1, maxDimension / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('canvas unavailable');
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (!blob) reject(new Error('thumbnail encode failed'));else
        resolve(blob);
      }, 'image/jpeg', quality);
    });
  } finally {
    cleanup();
  }
}

async function putSignedObject(uploadTarget, body, onProgress) {
  if (uploadTarget && uploadTarget.formFields) {
    const form = new FormData();
    Object.entries(uploadTarget.formFields).forEach(([key, value]) => form.append(key, String(value)));
    form.append('file', body, body && body.name || 'upload.bin');
    const postResp = await requestWithUploadProgress({
      url: uploadTarget.uploadUrl,
      method: 'POST',
      body: form,
      withCredentials: false,
      onProgress
    });
    if (postResp.status < 200 || postResp.status >= 300) {
      const err = new Error(`direct upload POST failed ${postResp.status}`);
      err.status = postResp.status;
      err.body = postResp.responseText || '';
      throw err;
    }
    return;
  }
  const resp = await requestWithUploadProgress({
    url: uploadTarget.uploadUrl,
    method: 'PUT',
    headers: uploadTarget.headers || {},
    body,
    withCredentials: false,
    onProgress
  });
  if (resp.status < 200 || resp.status >= 300) {
    const err = new Error(`direct upload PUT failed ${resp.status}`);
    err.status = resp.status;
    err.body = resp.responseText || '';
    throw err;
  }
}

async function abortDirectUpload(initData, uploadApiBase = '', scope) {
  if (!initData || !initData.original && !initData.thumb) return;
  try {
    await requestUploadJson('/api/upload/photo/direct/abort', {
      scope, method: 'POST',
      data: {
        sessionToken: initData.sessionToken,
        originalKey: initData.original && initData.original.key,
        thumbKey: initData.thumb && initData.thumb.key
      }
    }, uploadApiBase);
  } catch (e) {

    // cleanup is best-effort
  }}

function completeDirectUpload(path, data, uploadApiBase, scope) {
  return confirmDirectUpload(() => requestUploadJson(path, { method: 'POST', data, scope }, uploadApiBase));
}

async function uploadViaDirectCos(file, fields, { onProgress, uploadApiBase = '', scope } = {}) {
  const initPayload = {
    projectId: fields.projectId,
    timelineSectionId: fields.timelineSectionId,
    title: fields.title,
    description: fields.description,
    type: fields.type,
    tags: parseMaybeJsonTags(fields.tags),
    fileName: file.name || 'photo.jpg',
    fileSize: file.size,
    mimeType: file.type || ''
  };
  emitUploadProgress(onProgress, {
    file,
    phase: 'preparing',
    loaded: 0,
    total: file.size || 0
  });
  const initData = await requestUploadJson('/api/upload/photo/direct/init', {
    scope, method: 'POST',
    data: initPayload
  }, uploadApiBase);

  try {
    emitUploadProgress(onProgress, {
      file,
      phase: 'thumbnail',
      loaded: 0,
      total: file.size || 0
    });
    const thumbBlob = await createThumbnailBlob(file);
    const loadedByPart = { original: 0, thumb: 0 };
    const totalByPart = {
      original: file.size || 0,
      thumb: thumbBlob.size || 0
    };
    const reportCombined = () => {
      const loaded = (loadedByPart.original || 0) + (loadedByPart.thumb || 0);
      const total = (totalByPart.original || 0) + (totalByPart.thumb || 0);
      emitUploadProgress(onProgress, {
        file,
        phase: 'uploading',
        loaded,
        total
      });
    };
    if (scope) assertPhotoUploadScope(scope);
    const uploads = await Promise.allSettled([
    putSignedObject(initData.original, file, (event) => {
      if (event.total) totalByPart.original = event.total;
      loadedByPart.original = event.loaded || 0;
      reportCombined();
    }),
    putSignedObject(initData.thumb, thumbBlob, (event) => {
      if (event.total) totalByPart.thumb = event.total;
      loadedByPart.thumb = event.loaded || 0;
      reportCombined();
    })]
    );
    const failedUpload = uploads.find((result) => result.status === 'rejected');
    if (failedUpload) {
      const error = failedUpload.reason;
      // A signed storage request may be blocked by the browser. This is before registration.
      if (error.status === 0 || error.status === 408 || error.name === 'TypeError') error.directPhotoTransportFailed = true;
      throw error;
    }

    const total = (totalByPart.original || 0) + (totalByPart.thumb || 0);
    emitUploadProgress(onProgress, {
      file,
      phase: 'completing',
      loaded: total,
      total
    });
    const response = await completeDirectUpload('/api/upload/photo/direct/complete', {
      ...initPayload, sessionToken:initData.sessionToken,
      originalKey:initData.original?.key, thumbKey:initData.thumb?.key,
    }, uploadApiBase, scope);
    emitUploadProgress(onProgress, {
      file,
      phase: 'done',
      status: 'fulfilled',
      loaded: total,
      total
    });
    return response;
  } catch (err) {
    if (!err.directUploadCompletionUnknown && !err.directUploadCompletionRejected) await abortDirectUpload(initData, uploadApiBase, scope);
    err.directUploadFailed = true;
    throw err;
  }
}

const ordinaryPhotoRequests = new WeakMap();

// File identity separates two selections of the same local filename.
function resetPhotoUploadIntent(file) {
  const intent = ordinaryPhotoRequests.get(file);
  if (!intent?.needsReceipt && !intent?.active) ordinaryPhotoRequests.delete(file);
  intent?.controller?.abort();
}

function pendingPhotoReceipt(error, message = '上传结果待核对，请按原环节重试。确认后如需换环节，可在相册中移动。') {
  error.uploadReceiptPending = true;
  return markUploadUnconfirmed(error, message);
}

function photoUploadScope(signal) {
  const token = getToken();
  const headers = sessionHeaders(token);
  const workspace = Object.entries(headers).find(([name]) => name.toLowerCase() === 'x-mamage-unit-id')?.[1];
  return { token, headers, workspace, signal };
}

function matchingPhotoUploadIntent(file, signature, scope) {
  const previous = ordinaryPhotoRequests.get(file);
  return previous?.signature === signature && previous.token === scope.token && previous.workspace === scope.workspace
    && previous.scopeSignal === scope.signal ? previous : null;
}

function assertPhotoUploadDestination(file) {
  const prior = ordinaryPhotoRequests.get(file);
  if (prior?.needsReceipt || prior?.active) {
    throw pendingPhotoReceipt(new Error('原上传仍待核对'),
      '原上传仍待核对，请恢复原工作区、相册和环节后重试，或先在原相册核对。');
  }
}

function assertPhotoUploadScope(scope) {
  if (!scope) return;
  const current = photoUploadScope();
  if (scope.changed || scope.signal?.aborted || current.token !== scope.token || current.workspace !== scope.workspace) {
    scope.changed = true;
    const message = current.token === scope.token && current.workspace !== scope.workspace
      ? '工作区已切换，请回到原工作区重试'
      : '上传身份已切换，请回到原账号和工作区重试';
    throw Object.assign(new Error(message), { code: 'UPLOAD_SCOPE_CHANGED', userMessage: message });
  }
}

function isRetryablePhotoUploadError(error) {
  return [0, 408, 502, 503, 504, 524].includes(error.status)
    || (!error.status && error.name === 'TypeError');
}

const MAX_PHOTO_RETRY_WAIT_MS = 10000;

function photoRetryAfterMs(value, now) {
  if (!value) return 2000;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.max(1000, delay) : 2000;
}

async function waitForPhotoRetry(intent, file, onProgress, controller) {
  const remaining = intent.retryAt - Date.now();
  if (!(remaining > 0)) return;
  if (remaining > MAX_PHOTO_RETRY_WAIT_MS) throw intent.busyError;
  const { signal } = controller;
  await new Promise((resolve, reject) => {
    let waiting = true;
    const finish = () => {
      waiting = false;
      signal.removeEventListener('abort', stop);
    };
    const stop = () => {
      clearTimeout(timer);
      finish();
      reject(signal.reason);
    };
    const timer = setTimeout(() => { finish(); resolve(); }, remaining);
    signal.addEventListener('abort', stop, { once: true });
    emitUploadProgress(onProgress, {
      file, phase: 'retry-wait',
      cancelRetry() {
        if (waiting) controller.abort(Object.assign(new Error('已取消等待，可手动重试'), { name: 'AbortError' }));
      },
    });
  });
}

async function uploadOrdinaryPhoto(file, formData, signature, scope, options) {
  assertPhotoUploadScope(scope);
  const previous = matchingPhotoUploadIntent(file, signature, scope);
  if (!previous) assertPhotoUploadDestination(file);
  const { recoveryScope, recoveryRecord: selectedRecovery } = options;
  const section = formData.get('timelineSectionId') || '';
  // Only the existing album uploader can restore requests, and it sends just album and section.
  const canRecover = recoveryScope && recoveryScope.token === scope.token && recoveryScope.workspace === (scope.workspace || 'legacy')
    && recoveryScope.key.endsWith(':' + formData.get('projectId'))
    && Array.from(formData.keys()).every(key => ['file', 'projectId', 'timelineSectionId'].includes(key));
  const recoveryRecord = selectedRecovery?.samePage ? undefined : selectedRecovery;
  if (selectedRecovery?.samePage && (!previous?.needsReceipt || previous.id !== selectedRecovery.id || section !== '')) {
    throw pendingPhotoReceipt(new Error('原上传已失效，请先在相册中核对'));
  }
  if (recoveryRecord && (!canRecover || recoveryRecord.section !== section
      || (previous && previous.id !== recoveryRecord.id))) {
    throw pendingPhotoReceipt(new Error('请在原工作区和环节核对上传'));
  }
  const intent = previous || { signature, token: scope.token, workspace: scope.workspace, scopeSignal: scope.signal,
    id: recoveryRecord?.id || createClientRequestId(), needsReceipt: Boolean(recoveryRecord) };
  if (intent.active) return intent.active;
  formData.set('clientRequestId', intent.id);

  const controller = new AbortController();
  const { signal } = controller;
  ordinaryPhotoRequests.set(file, intent);
  let touchMarker, resumedAdmission = false;
  async function send() {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      await waitForPhotoRetry(intent, file, options.onProgress, controller);
      signal.throwIfAborted();
      assertPhotoUploadScope(scope);
      try {
        if (canRecover && !intent.journalChecked) {
          if (recoveryRecord) {
            await recoveryScope.refresh().catch(() => {});
            const saved = recoveryScope.readReceipt(recoveryRecord.id);
            if (saved?.version !== 2 || !saved.fingerprint || saved.section !== section
                || await recoveryScope.fingerprint(file) !== saved.fingerprint
                || recoveryScope.readReceipt(saved.id)?.fingerprint !== saved.fingerprint) {
              throw Object.assign(new Error('恢复记录已失效或文件不匹配，请核对原环节'), { uploadRecoveryMismatch: true });
            }
            signal.throwIfAborted();
            assertPhotoUploadScope(scope);
            intent.journalSaved = true;
          } else {
            // Record the pending receipt even when this browser cannot hash the file.
            if (!intent.needsReceipt) {
              intent.journalSaved = await recoveryScope.reserve(intent.id, section);
              signal.throwIfAborted();
              assertPhotoUploadScope(scope);
            }
            if (intent.journalSaved && recoveryScope.canFingerprint(file)) {
              void recoveryScope.fingerprint(file).then(digest => recoveryScope.completeFingerprint(intent.id, digest));
            }
          }
          intent.journalChecked = true;
        }
        if (intent.journalSaved && intent.needsReceipt && !resumedAdmission) {
          await recoveryScope.resume(intent.id);
          signal.throwIfAborted();
          assertPhotoUploadScope(scope);
          resumedAdmission = true;
        }
        if (intent.journalSaved) touchMarker ??= recoveryScope.track(intent.id);
        touchMarker?.();
        const receipt = await uploadViaApi(formData, { ...options, file, headers: scope.headers, signal, scope,
          onProgress(event) {
            touchMarker?.();
            options.onProgress?.(event);
          },
        });
        intent.needsReceipt = true;
        signal.throwIfAborted();
        assertPhotoUploadScope(scope);
        if (intent.journalSaved) await recoveryScope.finish(intent.id);
        if (ordinaryPhotoRequests.get(file) === intent) ordinaryPhotoRequests.delete(file);
        return receipt;
      } catch (error) {
        const code = readErrorBody(error)?.error;
        if (recoveryRecord && code === 'UPLOAD_REQUEST_CHANGED') {
          error.uploadRecoveryMismatch = true;
          error.userMessage = '服务器确认文件或上传参数不同，请重新选择原照片';
        }
        const busy = error.status === 409 && code === 'UPLOAD_REQUEST_BUSY';
        // These errors come from decoding after the route claimed the receipt lease.
        if (error.status === 422 && (code === 'IMAGE_DECODE_FAILED' || code === 'RAW_NO_PREVIEW')) {
          intent.needsReceipt = false;
          error.uploadReceiptRejected = true;
        }
        if (busy || error.uploadCompletionUnknown || code === 'UPLOAD_REQUEST_CHANGED' || code === 'UPLOADED_PHOTO_UNAVAILABLE') {
          intent.needsReceipt = true;
        }
        signal.throwIfAborted();
        if (!busy && !isRetryablePhotoUploadError(error)) throw error;
        if (busy) {
          const now = Date.now();
          intent.retryAt = now + photoRetryAfterMs(error.retryAfter, now);
          error.userMessage = '服务器仍在处理同一次上传，请稍后重试';
          intent.busyError = error;
        }
        if (attempt === 0) continue;
        throw error;
      }
    }
  }

  intent.controller = controller;
  intent.active = Promise.resolve().then(send).catch(async error => {
    if (!intent.needsReceipt && intent.journalSaved) {
      await recoveryScope.finish(intent.id);
      if (ordinaryPhotoRequests.get(file) === intent) ordinaryPhotoRequests.delete(file);
    }
    if (!intent.needsReceipt || error.uploadRecoveryMismatch) throw error;
    // Abort reasons can be reused by callers, so keep this classification on a fresh error.
    const pending = Object.assign(new Error(error.message), {
      name: error.name, status: error.status, code: error.code, cause: error, photoUploadRequestId: intent.id,
    });
    throw pendingPhotoReceipt(pending, canRecover && !intent.journalSaved
      ? '上传结果待核对。此文件未保存刷新恢复记录，请留在本页按原环节重试。' : undefined);
  }).finally(() => {
    delete intent.controller;
    delete intent.active;
  });
  return intent.active;
}

async function uploadViaApi(formData, { onProgress, file, uploadApiBase = '', headers, signal, scope } = {}) {
  const target = file || formData.get('file');
  const path = isVideoFile(target) ? '/api/upload/video' : '/api/upload/photo';
  let total = target.size;
  let transferred = false;
  const report = (phase, loaded) => emitUploadProgress(onProgress, {file:target, phase, loaded, total});
  const finishTransfer = () => {
    if (transferred) return;
    transferred = true;
    report('completing', total);
  };
  report('uploading', 0);
  try {
    if (scope) assertPhotoUploadScope(scope);
    const response = await requestWithUploadProgress({
      url:resolveUploadApiUrl(path, uploadApiBase), method:'POST', body:formData,
      headers:headers || sessionHeaders(getToken()), withCredentials:true, signal,
      onProgress:event => {
        if (event.total) total = event.total;
        if (total && event.loaded >= total) finishTransfer();
        else report('uploading', event.loaded);
      },
      onUploadComplete:finishTransfer,
      confirmationTimeoutMs: path.endsWith('/photo') ? UPLOAD_CONFIRMATION_TIMEOUT_MS : VIDEO_API_CONFIRMATION_TIMEOUT_MS,
    });
    if (response.status < 200 || response.status >= 300) {
      const error = new Error(`上传请求失败（${response.status}）`);
      error.status = response.status;
      error.body = response.responseText;
      if (response.status === 409 && response.headers) error.retryAfter = readHeader(response.headers, 'retry-after');
      throw error;
    }
    transferred = true;
    const receipt = requireUploadReceipt(JSON.parse(response.responseText));
    emitUploadProgress(onProgress, {file:target, phase:'done', status:'fulfilled', loaded:total, total});
    return receipt;
  } catch (error) {
    // Fetch does not expose upload progress, so a transport failure may happen after registration.
    const mayHaveTransferred = transferred || typeof XMLHttpRequest === 'undefined';
    if (signal?.aborted && mayHaveTransferred) {
      throw markUploadUnconfirmed(Object.assign(new Error(error.message), { name: error.name, cause: error }));
    }
    signal?.throwIfAborted();
    if (error.status >= 500 || (mayHaveTransferred && (!error.status || error.status === 408))) {
      throw markUploadUnconfirmed(error);
    }
    throw error;
  }
}

const DIRECT_VIDEO_UPLOAD_CONCURRENCY = 3;
const DIRECT_VIDEO_PART_URL_BATCH = 12;
// 代理直传走站点同源链路（可能经 Cloudflare），并发和分片都更保守，避免单请求超过源站 100s 超时。
const DIRECT_VIDEO_PROXY_UPLOAD_CONCURRENCY = 2;

async function abortDirectVideoUpload(sessionId, uploadApiBase = '', scope) {
  if (!sessionId || scope?.signal?.aborted || scope?.changed) return;
  try {
    await requestUploadJson('/api/upload/video/direct/abort', { scope, method: 'POST', data: { sessionId } }, uploadApiBase);
  } catch (e) {

    // 服务端会按 TTL 回收未完成的 multipart；这里不把清理失败覆盖上传原错误。
  }}

// 仅网络级失败（XHR 无法连接，status 为 0/undefined）值得换通道重试；
// 协议约定类错误重试也是同样结果，直接抛出。
const NON_RETRYABLE_DIRECT_VIDEO_ERRORS = new Set([
'DIRECT_VIDEO_INIT_INVALID',
'DIRECT_VIDEO_PART_URL_MISSING',
'DIRECT_VIDEO_PART_ETAG_MISSING']
);
function isNetworkLevelError(err) {
  if (!err || err.name === 'AbortError' || err.code === 'UPLOAD_SCOPE_CHANGED' ||
    NON_RETRYABLE_DIRECT_VIDEO_ERRORS.has(err.message)) return false;
  const status = Number(err.status);
  return status === 0 || !Number.isFinite(status);
}

// Let active requests settle before the caller aborts their shared storage session.
async function runVideoPartWorkers(count, work) {
  let failed = false, failure;
  const isStopped = () => failed;
  await Promise.all(Array.from({ length: count }, async () => {
    try {
      await work(isStopped);
    } catch (error) {
      if (!failed) failure = error;
      failed = true;
    }
  }));
  if (failed) throw failure;
}

async function uploadVideoMultipart(init, file, { onProgress, uploadApiBase = '', scope } = {}) {
  const { sessionId, partSize, partCount, transport, partUploadUrlPath } = init || {};
  const proxy = transport === 'proxy';
  const signal = scope?.signal;
  try {
    if (!sessionId || !Number.isSafeInteger(partSize) || partSize < 5 * 1024 * 1024 ||
      !Number.isSafeInteger(partCount) || partCount < 1 || partCount !== Math.ceil(file.size / partSize) ||
      (proxy && (typeof partUploadUrlPath !== 'string' || !partUploadUrlPath.includes('{partNumber}')))) {
      throw new Error('DIRECT_VIDEO_INIT_INVALID');
    }

    const loadedByPart = new Float64Array(partCount);
    const parts = new Array(partCount);
    let loaded = 0;
    let nextPartNumber = 1;
    const signParts = async partNumbers => {
      const requestedAt = Date.now();
      const receipt = await requestUploadJson('/api/upload/video/direct/parts', {
        scope, signal, method: 'POST', data: { sessionId, partNumbers },
      }, uploadApiBase);
      const targets = new Map((Array.isArray(receipt?.parts) ? receipt.parts : []).map(target => {
        const ttl = Number(target?.expiresIn ?? init.expiresIn) * 1000;
        // Allow for request latency and a short margin before handing the URL to storage.
        const renewAt = Number.isFinite(ttl) && ttl > 0 ? requestedAt + ttl - Math.min(30000, ttl / 10) : Infinity;
        return [Number(target?.partNumber), { url: target?.uploadUrl, renewAt }];
      }));
      if ((receipt?.sessionId != null && receipt.sessionId !== sessionId) ||
          partNumbers.some(number => typeof targets.get(number)?.url !== 'string' || !targets.get(number).url)) {
        throw new Error('DIRECT_VIDEO_PART_URL_MISSING');
      }
      return targets;
    };

    const uploadPart = async (partNumber, uploadUrl, isStopped) => {
      let url = uploadUrl;
      let renewed = false;
      const start = (partNumber - 1) * partSize;
      const body = file.slice(start, Math.min(file.size, start + partSize));
      const index = partNumber - 1;
      const reportPart = bytes => {
        const next = Math.min(body.size, Number(bytes) || 0);
        if (next <= loadedByPart[index]) return;
        loaded += next - loadedByPart[index];
        loadedByPart[index] = next;
        emitUploadProgress(onProgress, { file, phase: 'uploading', loaded, total: file.size });
      };
      for (let attempt = 1; !isStopped(); attempt++) {
        if (scope) assertPhotoUploadScope(scope);
        const response = await requestWithUploadProgress({
          url, method: 'PUT', body, signal, withCredentials: proxy,
          ...(proxy && { headers: { 'Content-Type': 'application/octet-stream', ...(scope?.headers || sessionHeaders(getToken())) } }),
          onProgress: event => reportPart(event?.loaded),
        });
        if (response.status < 200 || response.status >= 300) {
          // Only the proxy retries throttling and upstream storage errors on the same part.
          if (proxy && (response.status === 429 || response.status >= 500) && attempt < 4) {
            if (!isStopped()) await new Promise(resolve => setTimeout(resolve, 500 * attempt));
            continue;
          }
          const expiredSignature = !proxy && (response.status === 400 || response.status === 403) &&
            /<Code>\s*(?:RequestExpired|ExpiredToken|ExpiredSignature)\s*<\/Code>|request (?:has )?expired|expired signature|signature (?:has )?expired/i
              .test(response.responseText || '');
          if (expiredSignature && !renewed && !isStopped()) {
            renewed = true;
            url = (await signParts([partNumber])).get(partNumber).url;
            continue;
          }
          throw Object.assign(new Error(`${proxy ? 'proxy' : 'direct'} video part upload failed ${response.status}`), {
            status: response.status, body: response.responseText || '',
          });
        }
        let etag;
        if (proxy) {
          try { etag = JSON.parse(response.responseText || '')?.etag; } catch { /* Try the response header. */ }
        }
        etag ||= readHeader(response.headers, 'etag');
        if (!etag) throw new Error('DIRECT_VIDEO_PART_ETAG_MISSING');
        parts[index] = { partNumber, etag };
        reportPart(body.size);
        return;
      }
    };

    const concurrency = proxy ? DIRECT_VIDEO_PROXY_UPLOAD_CONCURRENCY : DIRECT_VIDEO_UPLOAD_CONCURRENCY;
    await runVideoPartWorkers(Math.min(concurrency, partCount), async isStopped => {
      while (!isStopped() && nextPartNumber <= partCount) {
        if (proxy) {
          const partNumber = nextPartNumber++;
          const url = resolveUploadApiUrl(partUploadUrlPath.replace('{partNumber}', String(partNumber)), uploadApiBase);
          await uploadPart(partNumber, url, isStopped);
          continue;
        }
        // A worker fetches a batch of signatures but only uploads one part at a time.
        const batch = [];
        while (batch.length < DIRECT_VIDEO_PART_URL_BATCH && nextPartNumber <= partCount) batch.push(nextPartNumber++);
        let targets = await signParts(batch);
        for (const [index, partNumber] of batch.entries()) {
          if (isStopped()) return;
          // Keep completed ETags and renew only the unstarted tail of this worker's batch.
          if (Date.now() >= targets.get(partNumber).renewAt) targets = await signParts(batch.slice(index));
          await uploadPart(partNumber, targets.get(partNumber).url, isStopped);
        }
      }
    });
    emitUploadProgress(onProgress, { file, phase: 'completing', loaded: file.size, total: file.size });
    if (scope) assertPhotoUploadScope(scope);
    const response = await confirmDirectUpload(() => requestUploadJson('/api/upload/video/direct/complete', {
      scope, signal, method: 'POST', data: { sessionId, parts },
    }, uploadApiBase));
    emitUploadProgress(onProgress, { file, phase: 'done', status: 'fulfilled', loaded: file.size, total: file.size });
    return response;
  } catch (err) {
    if (!err.directUploadCompletionUnknown && !err.directUploadCompletionRejected) await abortDirectVideoUpload(sessionId, uploadApiBase, scope);
    err.directUploadFailed = true;
    throw err;
  }
}

async function uploadViaDirectVideo(file, fields, { onProgress, uploadApiBase = '', scope } = {}) {
  const initPayload = {
    projectId: fields.projectId,
    timelineSectionId: fields.timelineSectionId,
    title: fields.title,
    description: fields.description,
    type: 'video',
    tags: parseMaybeJsonTags(fields.tags),
    fileName: file.name || 'video.mp4',
    fileSize: file.size,
    mimeType: file.type || '',
    // 服务端据此判断：HTTPS 页面 + HTTP 存储端点必须走代理通道（混合内容拦截）。
    clientProtocol: typeof window !== 'undefined' && window.location && window.location.protocol || ''
  };
  emitUploadProgress(onProgress, { file, phase: 'preparing', loaded: 0, total: file.size || 0 });
  const signal = scope?.signal;
  const init = await requestUploadJson('/api/upload/video/direct/init', { method: 'POST', data: initPayload, scope, signal }, uploadApiBase);
  if (init && init.transport === 'proxy') {
    return uploadVideoMultipart(init, file, { onProgress, uploadApiBase, scope });
  }

  const sessionId = init && init.sessionId;
  if (sessionId && init && init.upload && init.upload.uploadUrl && init.upload.formFields) {
    try {
      if (scope) assertPhotoUploadScope(scope);
      await putSignedObject(init.upload, file, (event) => {
        emitUploadProgress(onProgress, {
          file, phase: 'uploading', loaded: Number(event && event.loaded) || 0, total: Number(event && event.total) || file.size || 0
        });
      });
      emitUploadProgress(onProgress, { file, phase: 'completing', loaded: file.size || 0, total: file.size || 0 });
      const response = await completeDirectUpload('/api/upload/video/direct/complete', {sessionId}, uploadApiBase, scope);
      emitUploadProgress(onProgress, { file, phase: 'done', status: 'fulfilled', loaded: file.size || 0, total: file.size || 0 });
      return response;
    } catch (err) {
      if (!err.directUploadCompletionUnknown && !err.directUploadCompletionRejected) await abortDirectVideoUpload(sessionId, uploadApiBase, scope);
      err.directUploadFailed = true;
      throw err;
    }
  }
  try {
    return await uploadVideoMultipart(init, file, { onProgress, uploadApiBase, scope });
  } catch (err) {
    // 直传分片遇到网络级失败（如 HTTPS 页面指向不可达端点、跨网防火墙）时，
    // 放弃该会话并改走代理通道重试一次；HTTP 层错误（4xx/5xx）不重试。
    if (err.directUploadCompletionUnknown || err.directUploadCompletionRejected) throw err;
    if (scope) assertPhotoUploadScope(scope);
    if (isNetworkLevelError(err)) {
      try {
        const retryInit = await requestUploadJson('/api/upload/video/direct/init', {
          scope, signal, method: 'POST', data: { ...initPayload, transport: 'proxy' }
        }, uploadApiBase);
        if (retryInit && retryInit.transport === 'proxy') {
          return uploadVideoMultipart(retryInit, file, { onProgress, uploadApiBase, scope });
        }
        if (retryInit && retryInit.sessionId) await abortDirectVideoUpload(retryInit.sessionId, uploadApiBase, scope);
      } catch (retryErr) {
        if (retryErr && retryErr.status) throw retryErr;
        throw err;
      }
    }
    throw err;
  }
}

function shouldFallbackToApi(err, file) {
  if (!err) return true;
  if (err.directUploadCompletionUnknown || err.directUploadCompletionRejected) return false;
  // 大于 5GB 的文件不能落 Mac Mini 临时盘，直传失败时直接报错并清理会话。
  if (Number(file && file.size) > MAX_VIDEO_API_FALLBACK_BYTES) return false;
  if (err.status === 413 || err.status === 415) return false;
  if (err.status === 401 || err.status === 403) return false;
  return true;
}


function isDirectUploadUnavailable(err) {
  const payload = readErrorBody(err);
  return err && err.status === 409 && payload && payload.error === 'DIRECT_UPLOAD_UNAVAILABLE';
}

// 上传图片，参数为 FormData 或者一个包含 { file, projectId, title, type, tags } 的对象
// 如果 tags 为数组，会自动转为 JSON 字符串
async function uploadPhotos(formDataOrObj, { onProgress, batchRoute, recoveryScope, recoveryRecord } = {}) {
  const scope = batchRoute?.scope || photoUploadScope();
  assertPhotoUploadScope(scope);
  const { file, fields, formData } = normalizeUploadPayload(formDataOrObj);
  if (!file || typeof file.size !== 'number') {
    const message = '请选择要上传的照片或视频';
    throw Object.assign(new Error(message), { userMessage:message });
  }
  const limitError = getUploadFileLimitError(file);
  if (limitError) throw limitError;
  const video = isVideoFile(file);
  let photoForm, signature, previous;
  if (!video) {
    // Snapshot the actual multipart fields before probing the route or starting a direct attempt.
    photoForm = new FormData();
    for (const [key, value] of formData) {
      if (key !== 'clientRequestId') photoForm.append(key, value);
    }
    signature = JSON.stringify(Array.from(photoForm).filter(([key]) => key !== 'file'));
    previous = matchingPhotoUploadIntent(file, signature, scope);
    if (!previous) {
      assertPhotoUploadDestination(file);
      resetPhotoUploadIntent(file);
    }
  }
  const uploadApiBase = await getUploadApiBase();
  assertPhotoUploadScope(scope);
  if (!video) {
    previous = matchingPhotoUploadIntent(file, signature, scope);
    if (!previous) assertPhotoUploadDestination(file);
  }
  if (recoveryRecord && video) throw new Error('仅普通照片支持重新选择后核对');
  if (video || (!recoveryRecord && !previous && !batchRoute?.photoProxy && canTryDirectUpload(file))) {
    const coordinateDirect = !video && recoveryScope?.token === scope.token && recoveryScope.workspace === (scope.workspace || 'legacy')
      && recoveryScope.key.endsWith(':' + photoForm.get('projectId'));
    const directId = coordinateDirect ? createClientRequestId() : null;
    if (directId) await recoveryScope.reserve(directId, '', false);
    const direct = video ? uploadViaDirectVideo : uploadViaDirectCos;
    try {
      assertPhotoUploadScope(scope);
      const touch = directId && recoveryScope.track(directId);
      const receipt = await direct(file, fields, { onProgress: touch ? event => { touch(); onProgress?.(event); } : onProgress,
        uploadApiBase, scope });
      if (directId) await recoveryScope.finish(directId);
      return receipt;
    } catch (error) {
      if (directId && !error.directUploadCompletionUnknown) await recoveryScope.finish(directId);
      if (video && (error.directUploadCompletionUnknown || error.directUploadCompletionRejected)) throw error;
      assertPhotoUploadScope(scope);
      if (isDirectUploadUnavailable(error) && typeof window !== 'undefined') {
        window.__MAMAGE_DISABLE_DIRECT_UPLOAD__ = true;
      }
      if (!shouldFallbackToApi(error, video ? file : undefined)) {
        if (video && file.size > MAX_VIDEO_API_FALLBACK_BYTES && !error.userMessage) {
          error.userMessage = '超过 5GB 的视频必须直传对象存储，请检查网络或稍后重试';
        }
        throw error;
      }
      if (!video && batchRoute && error.directPhotoTransportFailed) batchRoute.photoProxy = true;
      emitUploadProgress(onProgress, {file, phase:'fallback', loaded:0, total:file.size});
    }
  }
  if (video) return uploadViaApi(formData, {onProgress, file, uploadApiBase, headers: scope.headers, scope});
  return uploadOrdinaryPhoto(file, photoForm, signature, scope, {onProgress, uploadApiBase, recoveryScope, recoveryRecord});
}

async function uploadPhotoFiles(files, { projectId, timelineSectionId, title, description, type, tags, concurrency = DEFAULT_UPLOAD_CONCURRENCY, onProgress, onReceipt, batchRoute = {}, recoveryScope, recoveryRecords } = {}) {
  batchRoute.scope ??= photoUploadScope();
  return mapConcurrent(files, Number(concurrency) || DEFAULT_UPLOAD_CONCURRENCY, async (file, index) => {
    const report = (event) => emitUploadProgress(onProgress, {
      ...(event || {}),
      file,
      fileName: file && file.name,
      index
    });
    try {
      // 上传前格式校验：不支持的直接判失败，不上传、不跑进度条（避免"跑满再失败"）
      const unsupportedReason = getUnsupportedReason(file);
      if (unsupportedReason) {
        report({ phase: 'failed', status: 'rejected', error: unsupportedReason, unsupported: true, loaded: 0, total: 0 });
        const err = new Error(unsupportedReason);
        err.unsupported = true;
        throw err;
      }
      report({
        phase: 'queued',
        loaded: 0,
        total: file && file.size ? file.size : 0
      });
      const response = await uploadPhotos({ file, projectId, timelineSectionId, title, description, type, tags }, { onProgress: report, batchRoute, recoveryScope, recoveryRecord: recoveryRecords?.get(file) });
      report({
        phase: 'done',
        status: 'fulfilled'
      });
      emitUploadProgress(onReceipt, response);
      return {
        status: 'fulfilled',
        file,
        fileName: file && file.name,
        fileSize: file && file.size,
        fileLastModified: file && file.lastModified,
        response,
        photo: response,
        id: response && response.id
      };
    } catch (err) {
      if (!err?.unsupported) report({
        phase: err?.uploadCompletionUnknown ? 'unconfirmed' : 'failed',
        status: 'rejected',
        error: err?.userMessage || err?.message
      });
      return { status: 'rejected', file, fileName: file?.name, fileSize: file?.size,
        fileLastModified: file?.lastModified, error: err };
    }
  });
}

// 删除照片，photoIds: Array<number|string>
async function deletePhotos(photoIds) {
  if (!Array.isArray(photoIds)) photoIds = [photoIds];
  return request('/api/photos/delete', { method: 'POST', data: { photoIds } });
}

// 合影救场：以基底照片为中心修脸。{ basePhotoId, referencePhotoIds?: [] }，
// 参考可为空（自动从人脸库找该人的其他脸）。返回 { jobId }；随后轮询 getGroupRescueJob
async function startGroupRescue({ basePhotoId, referencePhotoIds } = {}) {
  const base = Number(basePhotoId);
  if (!Number.isFinite(base) || base <= 0) throw new Error('startGroupRescue: basePhotoId is required');
  const refs = (Array.isArray(referencePhotoIds) ? referencePhotoIds : []).
  map((v) => Number(v)).
  filter((n) => Number.isFinite(n) && n > 0 && n !== base);
  return request('/api/photos/group-rescue', { method: 'POST', data: { basePhotoId: base, referencePhotoIds: refs } });
}

async function getGroupRescueJob(jobId) {
  if (!jobId) throw new Error('getGroupRescueJob: jobId is required');
  return request(`/api/photos/group-rescue/${encodeURIComponent(String(jobId))}`, { method: 'GET' });
}

// 提交合影救场并轮询到终态；onStep(text) 报告进度。返回终态 job
// { status: 'done'|'done_noop'|'failed', resultPhotoId, replacedCount, error, step }
async function runGroupRescueJob(params, onStep) {
  const res = await startGroupRescue(params);
  const jobId = res && res.jobId;
  if (!jobId) throw new Error('runGroupRescueJob: no jobId in response');
  for (;;) {
    await new Promise((r) => setTimeout(r, 2500));
    const job = await getGroupRescueJob(jobId);
    if (job.status !== 'running') return job;
    if (typeof onStep === 'function' && job.step) onStep(job.step);
  }
}

export {
  isVideoFile,
  fetchLatestByType,
  fetchRandomByProject,
  searchPhotos,
  getPhotoById,
  getPhotoPersonObservations,
  updatePhoto,
  assignPhotosTimelineSection,
  detectPhotoFaces,
  getPhotoFaces,
  getFacePersonInfo,
  getFaceAvatar,
  getFacePersonPhotos,
  labelFacePerson,
  renameFacePerson,
  listFacePersons,
  mergeFacePersons,
  updateFacePerson,
  getPersonFaces,
  previewPersonSplit,
  splitPerson,
  getFaceClusterConfig,
  FRONTEND_MAX_VIDEO_UPLOAD_BYTES,
  FRONTEND_MAX_VIDEO_UPLOAD_TEXT,
  getUploadFileLimitError,
  uploadPhotos,
  uploadPhotoFiles,
  resetPhotoUploadIntent,
  photoUploadScope,
  warmUploadApiProbe,
  deletePhotos,
  startGroupRescue,
  getGroupRescueJob,
  runGroupRescueJob };
