// src/services/projectService.js
import { request } from './request';

async function fetchLatestProjects(limit = 4) {
  return request('/api/projects', {
    method: 'GET',
    data: { limit }
  });
}

async function fetchProjectList({ page = 1, pageSize = 24, keyword = '', demo = false, sort, order, dateFrom, dateTo, signal, headers } = {}) {
  const res = await request('/api/projects/list', {
    method: 'GET', signal, headers,
    data: {
      page,
      pageSize,
      keyword,
      demo: demo ? 1 : undefined,
      sort: sort || undefined,
      order: order || undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
    },
  });

  const list = Array.isArray(res.list) ? res.list : [];

  return {
    list,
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
  fetchLatestProjects, fetchProjectList, fetchProjectImportStatuses, getProjectById, updateProject, createProject, deleteProject,
  createTimelineSection, updateTimelineSection, deleteTimelineSection, reorderTimelineSections,
};
