// src/services/projectService.js
import { request } from './request';
import { getToken, sessionHeaders, subscribeSessionChange, tabWorkspaceHeaders } from './sessionToken';
import { parseRecordId } from '../utils/recordId';

export const PROJECT_GALLERY_TIMEOUT_MS = 12000;

async function fetchLatestProjects(limit = 4) {
  return request('/api/projects', {
    method: 'GET',
    data: { limit }
  });
}

async function fetchProjectList({ page = 1, pageSize = 24, keyword = '', demo = false, compact = false, sort, order, dateFrom, dateTo, signal, headers } = {}) {
  const res = await request('/api/projects/list', {
    method: 'GET', signal, headers, ...(compact && { cache: 'no-store' }),
    data: {
      page,
      pageSize,
      keyword,
      demo: demo ? 1 : undefined,
      ...(compact && { view: 'compact' }),
      sort: sort || undefined,
      order: order || undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
    },
  });

  const list = Array.isArray(res.list) ? res.list : [];

  return {
    list,
    ...(compact && res.view === 'compact' && { view: 'compact' }),
    hasMore: !!res.hasMore,
    total: res.total || 0,
    page: res.page || page,
    pageSize: res.pageSize || pageSize
  };
}

async function fetchProjectImportStatuses(ids, { demo = false, signal, headers } = {}) {
  return request('/api/projects/import-status', {
    method: 'GET',
    data: { ids: ids.join(','), demo: demo ? 1 : undefined }, signal, headers,
    timeoutMs: 10000,
  });
}

async function getProjectById(id, { demo = false, includeFaces = true, timeoutMs, signal, headers, cache } = {}) {
  return request(`/api/projects/${id}`, {
    method: 'GET',
    data: { includeFaces: includeFaces ? 1 : 0, demo: demo ? 1 : undefined },
    timeoutMs, signal, headers, cache,
  });
}

function invalidGalleryPage() {
  return Object.assign(new Error('相册分页发生变化，请重新载入相册'), { code: 'INVALID_PROJECT_GALLERY_PAGE' });
}

function abortReason(signal) {
  return signal.reason ?? new DOMException('请求已取消', 'AbortError');
}

function readGalleryPage(id, photoPageSize, photoCursor, { timeoutMs, signal, headers, cache }) {
  return request(`/api/projects/${id}`, {
    method: 'GET', data: { includeFaces: 0, photoView: 'gallery', photoPageSize, photoCursor },
    timeoutMs, signal, headers, cache: cache ?? 'no-store',
  });
}

// The committed album entry owns page one until the detail loader claims it.
// Continuations, validation and publication still run in getProjectGallery.
export function startProjectGalleryOpening(id, unit) {
  const projectId = parseRecordId(id);
  const token = getToken();
  const binding = tabWorkspaceHeaders(token);
  if (!projectId || !token || !unit || binding?.['x-mamage-unit-id'] !== unit) return null;

  const controller = new AbortController();
  const abort = () => controller.abort();
  const headers = sessionHeaders(token, { 'x-mamage-unit-id': unit });
  const unsubscribe = subscribeSessionChange(abort);
  const read = readGalleryPage(projectId, 96, undefined, {
    headers, signal: controller.signal, timeoutMs: PROJECT_GALLERY_TIMEOUT_MS,
  }).finally(unsubscribe);
  // A rejected page is delivered to the same error handling after the chunk loads.
  void read.catch(() => {});
  let claimed = false;
  return {
    cancel() { if (!claimed) abort(); },
    claim(requestedId, requestedHeaders, signal) {
      if (claimed || controller.signal.aborted || requestedId !== projectId ||
        token !== getToken() || binding !== tabWorkspaceHeaders(token) ||
        Object.keys(requestedHeaders).length !== Object.keys(headers).length ||
        !Object.keys(headers).every(key => requestedHeaders[key] === headers[key])) return null;
      claimed = true;
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
      return read.finally(() => signal.removeEventListener('abort', abort));
    },
  };
}

async function getProjectGallery(id, { onFirstPage, beforeContinuation, demo = false, includeFaces = demo,
  timeoutMs, signal, headers, cache, opening } = {}) {
  if (demo || includeFaces) return getProjectById(id, { demo, includeFaces, timeoutMs, signal, headers, cache });

  const projectId = parseRecordId(id);
  if (!projectId) throw invalidGalleryPage();

  if (signal?.aborted) throw abortReason(signal);
  const token = getToken();
  const currentUnit = () => tabWorkspaceHeaders(token)?.['x-mamage-unit-id'];
  const unitId = currentUnit();
  const fixedHeaders = sessionHeaders(token, headers);
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  const checkScope = () => {
    if (getToken() !== token || currentUnit() !== unitId) {
      controller.abort(new DOMException('账号或工作空间已切换', 'AbortError'));
    }
  };
  const requireCurrentScope = () => {
    checkScope();
    if (controller.signal.aborted) throw abortReason(controller.signal);
  };
  function readPage(photoPageSize, photoCursor) {
    requireCurrentScope();
    return readGalleryPage(id, photoPageSize, photoCursor, {
      timeoutMs, signal: controller.signal, headers: fixedHeaders, cache,
    });
  }

  let rejectOnAbort;
  const cancelled = new Promise((_, reject) => {
    rejectOnAbort = () => reject(abortReason(controller.signal));
    controller.signal.addEventListener('abort', rejectOnAbort, { once: true });
  });
  signal?.addEventListener('abort', abort, { once: true });
  const unsubscribe = subscribeSessionChange(checkScope);
  // Workspace binding is tab-local and has no change event. Check only while
  // loading so even an in-flight page is cancelled if the binding changes.
  const scopeTimer = setInterval(checkScope, 250);
  try {
    const readContinuation = async cursor => {
      requireCurrentScope();
      await beforeContinuation?.(controller.signal);
      return readPage(512, cursor);
    };
    const readFirst = () => {
      requireCurrentScope();
      const prepared = cache == null || cache === 'no-store'
        ? opening?.claim(projectId, fixedHeaders, controller.signal) : null;
      return prepared || readPage(96);
    };
    return await Promise.race([collectProjectGallery(projectId, readFirst, readContinuation, onFirstPage, requireCurrentScope), cancelled]);
  } finally {
    clearInterval(scopeTimer);
    unsubscribe();
    signal?.removeEventListener('abort', abort);
    controller.signal.removeEventListener('abort', rejectOnAbort);
  }
}

async function collectProjectGallery(projectId, readFirstPage, readContinuation, onFirstPage, requireCurrentScope) {
  const detail = await readFirstPage();
  requireCurrentScope();
  // Older backends ignore the pagination query and return the full album.
  if (!Object.hasOwn(detail ?? {}, 'photoPage')) return detail;

  const expectedTotal = detail.photoPage?.total;
  const photos = new Map();
  const cursors = new Set();
  let page = detail;
  for (;;) {
    const { photos: batch, photoPage } = page ?? {};
    const { nextCursor, total } = photoPage ?? {};
    if (parseRecordId(page?.id) !== projectId || !Array.isArray(batch) ||
        !Number.isSafeInteger(total) || total < 0 || total !== expectedTotal ||
        (nextCursor !== null && (typeof nextCursor !== 'string' || !nextCursor || cursors.has(nextCursor)))) {
      throw invalidGalleryPage();
    }
    for (const photo of batch) {
      const photoId = parseRecordId(photo?.id);
      if (!photoId || (photo.projectId != null && parseRecordId(photo.projectId) !== projectId)) {
        throw invalidGalleryPage();
      }
      if (!photos.has(photoId)) photos.set(photoId, photo);
    }
    const hasOrderedIds = Object.hasOwn(photoPage, 'orderedIds');
    if (nextCursor === null) {
      if (photos.size !== total) throw invalidGalleryPage();
      if (hasOrderedIds) {
        const { orderedIds } = photoPage;
        if (!Array.isArray(orderedIds) || orderedIds.length !== total ||
            [...photos.keys()].some((id, index) => id !== orderedIds[index])) throw invalidGalleryPage();
      }
      return { ...detail, photos: [...photos.values()], photoPage };
    }
    if (hasOrderedIds) throw invalidGalleryPage();
    cursors.add(nextCursor);
    if (page === detail) await onFirstPage?.(detail);
    page = await readContinuation(nextCursor);
    requireCurrentScope();
  }
}

async function updateProject(id, data, options = {}) {
  if (!id) throw new Error('missing project id');
  return request('/api/projects/' + encodeURIComponent(id) + '/update', {
    method:'POST', data, headers:options.headers,
  });
}

async function createProject(data, options = {}) {
  const payload = {
    projectName: data?.projectName || data?.name || data?.title || '',
  };
  if (data?.clientRequestId) payload.clientRequestId = data.clientRequestId;
  if (data?.description || data?.desc) payload.description = data.description || data.desc;
  if (data?.eventDate) payload.eventDate = data.eventDate;
  if (data?.tags !== undefined) payload.tags = data.tags;
  if (data?.timelineEnabled !== undefined) payload.timelineEnabled = data.timelineEnabled;
  if (data?.timelineSections !== undefined) payload.timelineSections = data.timelineSections;
  if (data?.externalImportUrl) payload.externalImportUrl = data.externalImportUrl;
  // forward other meta if provided
  if (data?.meta) payload.meta = data.meta;

  const receipt = await request('/api/projects', {method:'POST', data:payload, headers:options.headers});
  const id = Number(receipt?.id ?? receipt?._id ?? receipt?.projectId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    const message = '尚未收到建册确认，可以重试本次创建';
    throw Object.assign(new Error(message), {code:'CREATE_RECEIPT_MISSING', userMessage:message});
  }
  return receipt;
}

async function deleteProject(id, { headers } = {}) {
  const projectId = Number(id);
  if (!/^\d+$/.test(String(id)) || !Number.isSafeInteger(projectId) || projectId <= 0) {
    throw new Error('无效的相册编号');
  }
  const result = await request(`/api/projects/${projectId}`, { method: 'DELETE', headers });
  if (result?.success !== true || Number(result.deletedProjectId) !== projectId) {
    throw Object.assign(new Error('未收到删除确认，请刷新后查看相册是否还在'), { code: 'PROJECT_DELETE_UNCONFIRMED' });
  }
  return result;
}

// ===== 时间线环节 CRUD =====
async function createTimelineSection(projectId, { name, sectionTime } = {}) {
  return request(`/api/projects/${projectId}/timeline-sections`, {
    method: 'POST',
    data: { name, sectionTime },
  });
}

async function updateTimelineSection(projectId, sectionId, data) {
  return request(`/api/projects/${projectId}/timeline-sections/${sectionId}`, {
    method: 'PATCH',
    data,
  });
}

async function deleteTimelineSection(projectId, sectionId) {
  return request(`/api/projects/${projectId}/timeline-sections/${sectionId}`, {
    method: 'DELETE',
  });
}

async function reorderTimelineSections(projectId, sectionIds) {
  return request(`/api/projects/${projectId}/timeline-sections/reorder`, {
    method: 'POST',
    data: { sectionIds },
  });
}

async function fetchSceneryProjects({ signal } = {}) {
  return request('/api/projects/scenery', { method: 'GET', signal });
}

export {
  fetchSceneryProjects,
  fetchLatestProjects, fetchProjectList, fetchProjectImportStatuses, getProjectById, getProjectGallery, updateProject, createProject, deleteProject,
  createTimelineSection, updateTimelineSection, deleteTimelineSection, reorderTimelineSections,
};
