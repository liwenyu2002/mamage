const { photoMediaFields, photoEditFields } = require('../lib/photo_response_fields');
const { parseRecordId } = require('../lib/record_id');
const { readPhotoTags: parseTags } = require('../lib/photo_tags');
const { getScopedOrgIdFromReq, isDemoRequest } = require('../lib/gallery_scope');
// routes/projects.js
const projectsDao = require('../lib/queries/projects');
const { searchProjects } = require('../lib/queries/project_search');
const { getMediaKind } = require('../lib/editor_shared/mediaKind.mjs');
const express = require('express');
const { attachVideoProcessingState } = require('../lib/video_processing_state');
const router = express.Router();
const { pool } = require('../db');
const { v4: uuidv4 } = require('uuid');
const { createHash } = require('node:crypto');
const { populateReqUserFromAuthIfPresent } = require('../lib/request_user');
const { cleanupPhotoFiles } = require('../lib/photo_files');
const { buildMediaUrl } = require('../lib/media_access');
const { createProjectPreviewReader } = require('../lib/project_previews');
const readProjectPreviews = createProjectPreviewReader(pool);

// 基于数据库的权限检查（使用 role_permissions 表）
const { hasPermissionForRole, requirePermission } = require('../lib/permissions');
const { PENDING_IMPORT_TITLE_KEY, sourceFromUrl, insertJob } = require('../lib/external_import_jobs');
const externalImportWorker = require('../lib/external_import_worker');
const {
  resolveWorkspace, requireProjectAccess, metadataEditScope, hasInternalShare, assertNoActiveCopySource, sendWorkspaceError, WorkspaceAccessError,
} = require('../lib/workspace_access');
const { getAlbumSharingStatus } = require('../lib/shared_albums');
const projectReadAccess = Symbol('projectReadAccess');

router.param('id', async (req, res, next, value) => {
  try {
    if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) return res.status(400).json({ error: 'INVALID_PROJECT_ID' });
    await populateReqUserFromAuthIfPresent(req);
    const workspace = await resolveWorkspace(req);
    if (workspace.enabled) {
      const metadataRoute = /\/(?:update|timeline-sections)(?:\/|$)/.test(req.path);
      const action = req.method === 'GET' ? 'read' : metadataRoute ? 'metadata'
        : req.method === 'DELETE' ? 'manage' : 'edit';
      const project = await requireProjectAccess(req, Number(value), action);
      if (action === 'read') req[projectReadAccess] = project;
    } else if (!req.user) {
      const unitId = await projectsDao.findProjectUnitId(pool, Number(value));
      if (unitId) return res.status(404).json({ error: 'PROJECT_NOT_FOUND' });
    }
    next();
  } catch (err) {
    if (!sendWorkspaceError(res, err)) next(err);
  }
});

// 小工具：安全解析 meta JSON
function parseMeta(meta) {
  if (!meta) return {};
  if (typeof meta === 'string') {
    try {
      return JSON.parse(meta);
    } catch (e) {
      return {};
    }
  }
  return meta;
}

// 选择封面：优先选同时包含标签 '合影' 和 '推荐' 的最新照片，次优包含 '合影'，次优包含 '推荐'，否则取最新一张
function chooseCoverFromPhotos(rows, oldestFirst = false) {
  let chosen = null, best = -1;
  for (let i = 0; i < rows.length; i++) {
    const photo = rows[oldestFirst ? rows.length - 1 - i : i];
    if (getMediaKind(photo) === 'video') continue;
    const tags = parseTags(photo.tags);
    const rank = (tags.includes('合影') ? 2 : 0) + (tags.includes('推荐') ? 1 : 0);
    if (rank > best) {
      chosen = photo;
      best = rank;
      if (rank === 3) break;
    }
  }
  return chosen;
}

function mediaUrl(req, path, photoId, workspaceId) {
  return path ? buildMediaUrl(path, { userId: req.user && req.user.id, photoId, workspaceId }) : null;
}

async function attachProjectCovers(list, req, orgId, workspace, includePreviews = false) {
  const photos = await projectsDao.listProjectPreviewPhotos(pool, {
    projectIds: list.map(project => project.id), orgId, workspace,
  });
  const byProject = Object.groupBy(photos, photo => photo.projectId);
  for (const project of list) {
    const rows = byProject[project.id] || [];
    const cover = chooseCoverFromPhotos(rows);
    project.coverUrl = mediaUrl(req, cover?.url, cover?.id);
    project.coverThumbUrl = mediaUrl(req, cover?.thumbUrl, cover?.id);
    if (includePreviews) {
      project.previewImages = rows.slice(0, 6).map(photo => {
        const thumbUrl = mediaUrl(req, photo.thumbUrl, photo.id);
        return { id: photo.id, url: mediaUrl(req, photo.url, photo.id), thumbUrl, fullThumbUrl: thumbUrl, type: photo.type || null };
      }).filter(photo => photo.url || photo.thumbUrl);
    }
  }
}

function normalizeTagsInput(input) {
  const tags = parseTags(input).map(String).map(tag => tag.trim()).filter(Boolean);
  return tags.length ? tags : null;
}

function parseBooleanInput(value) {
  if (value === undefined || value === null || value === '') return false;
  if (typeof value === 'boolean') return value;
  const raw = String(value).trim().toLowerCase();
  return ['1', 'true', 'yes', 'y', 'on'].includes(raw);
}

function normalizeTimelineSectionsInput(input) {
  if (input === undefined || input === null || input === '') return [];
  let arr = input;
  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input);
      arr = Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      arr = input.split(/\r?\n/).map((line) => ({ name: line }));
    }
  }
  if (!Array.isArray(arr)) return [];

  const sections = [];
  const seenNames = new Set();
  arr.forEach((item, idx) => {
    const rawName = typeof item === 'string' ? item : (item && (item.name || item.title || item.label));
    const name = String(rawName || '').trim().slice(0, 100);
    if (!name || seenNames.has(name)) return;
    seenNames.add(name);
    const rawTime = typeof item === 'string' ? '' : (item && (item.sectionTime || item.section_time || item.time || item.eventTime));
    const sectionTime = String(rawTime || '').trim().slice(0, 64) || null;
    const sortRaw = typeof item === 'string' ? idx : (item && (item.sortOrder ?? item.sort_order ?? idx));
    const sortOrder = Number.isFinite(Number(sortRaw)) ? Math.max(0, Math.floor(Number(sortRaw))) : idx;
    // 带 id 表示"编辑已有环节"（支持重命名而不丢照片归属），无 id 表示新建
    const rawId = typeof item === 'string' ? null : (item && (item.id ?? item.sectionId ?? item.section_id));
    const id = Number.isFinite(Number(rawId)) && Number(rawId) > 0 ? Math.floor(Number(rawId)) : null;
    sections.push({ id, name, sectionTime, sortOrder });
  });

  if (sections.length > 50) throw new WorkspaceAccessError('TOO_MANY_TIMELINE_SECTIONS', 400);
  return sections;
}

function getTimelineConfigFromBody(body) {
  const sections = normalizeTimelineSectionsInput(body.timelineSections ?? body.timeline_sections ?? body.sections);
  const enabled = parseBooleanInput(body.timelineEnabled ?? body.timeline_enabled) || sections.length > 0;
  return { enabled, sections };
}

function projectTimelineEnabled(meta, sections) {
  return Boolean((meta && meta.timelineEnabled) || (Array.isArray(sections) && sections.length > 0));
}

function serializeTimelineSection(row) {
  return {
    id: row.id,
    projectId: row.projectId ?? row.project_id,
    name: row.name,
    sectionTime: row.sectionTime ?? row.section_time ?? null,
    sortOrder: Number(row.sortOrder ?? row.sort_order ?? 0) || 0,
  };
}

async function fetchTimelineSections(projectIds, db = pool) {
  const ids = (Array.isArray(projectIds) ? projectIds : [projectIds])
    .map((id) => Number(id))
    .filter((id) => Number.isFinite(id) && id > 0);
  if (!ids.length) return {};

  const rows = await projectsDao.listTimelineSectionsByProjects(db, ids);
  const byProject = {};
  (rows || []).forEach((row) => {
    const key = String(row.projectId);
    if (!byProject[key]) byProject[key] = [];
    byProject[key].push(serializeTimelineSection(row));
  });
  return byProject;
}

async function attachTimelineToProject(project, db = pool, requireSections = false) {
  if (!project || !project.id) return project;
  try {
    const byProject = await fetchTimelineSections([project.id], db);
    const sections = byProject[String(project.id)] || [];
    project.timelineSections = sections;
    project.timelineEnabled = projectTimelineEnabled(project.meta, sections);
  } catch (err) {
    if (requireSections) throw err;
    project.timelineSections = [];
    project.timelineEnabled = Boolean(project.meta && project.meta.timelineEnabled);
  }
  return project;
}

// Fetch the response on the writing connection before commit so it describes this exact edit.
async function readProjectWriteReceipt(conn, id) {
  const project = await projectsDao.findProjectSummary(conn, id);
  project.meta = parseMeta(project.meta);
  project.tags = parseTags(project.tags);
  return attachTimelineToProject(project, conn, Boolean(project.meta.timelineEnabled));
}

async function replaceTimelineSections(conn, projectId, sections) {
  const existingRows = await projectsDao.lockTimelineSections(conn, projectId);
  const existingByName = new Map((existingRows || []).map((row) => [String(row.name || ''), row]));
  const existingById = new Map((existingRows || []).map((row) => [Number(row.id), row]));
  const keepIds = [];
  const claimedIds = new Set();

  for (let i = 0; i < sections.length; i += 1) {
    const section = sections[i];
    const sortOrder = Number.isFinite(section.sortOrder) ? section.sortOrder : i;
    // id 匹配优先：允许重命名已有环节而不触发"删旧建新"（那会把照片归属清空）；
    // 已被前面条目占用的行不再复用，避免两个输入项写同一行
    let existing = (section.id && existingById.get(section.id)) || existingByName.get(section.name);
    if (existing && claimedIds.has(Number(existing.id))) existing = null;
    if (existing && existing.id) {
      claimedIds.add(Number(existing.id));
      keepIds.push(existing.id);
      await projectsDao.updateTimelineSection(conn, {
        id: existing.id, projectId, name: section.name, sectionTime: section.sectionTime, sortOrder });
    } else {
      const result = await projectsDao.insertTimelineSection(conn, {
        projectId, name: section.name, sectionTime: section.sectionTime, sortOrder });
      if (result && result.insertId) keepIds.push(result.insertId);
    }
  }

  await projectsDao.deleteTimelineSectionsExcept(conn, projectId, keepIds);
}

// ==============================
// 1. 首页项目列表：GET /api/projects?limit=4
// ==============================
router.get('/', async (req, res) => {
  try {
    let limit = parseInt(req.query.limit, 10);
    if (!Number.isFinite(limit) || limit <= 0 || limit > 50) {
      limit = 10;
    }

    // If frontend provided a Bearer token but this route wasn't protected by authMiddleware,
    // try to populate req.user from the token so organization scoping works.
    await populateReqUserFromAuthIfPresent(req);
    // organization scoping: only show projects for user's organization
    const orgId = getScopedOrgIdFromReq(req);
    const workspace = await resolveWorkspace(req);
    const rows = await projectsDao.listLatestProjects(pool, { orgId, workspace, limit });

    const list = rows.map((r) => ({
      ...r,
      meta: parseMeta(r.meta),
      tags: parseTags(r.tags),
      // cover URL 会在下方统一计算（优先 '合影' + '推荐' 的最新照片）
      coverUrl: null,
      coverThumbUrl: null
    }));

    // 为所有项目批量查找照片并选封面（避免逐条查询）
    try {
      await attachProjectCovers(list, req, orgId, workspace);
    } catch (e) {
      console.error('[GET /api/projects] cover selection error:', e && e.message ? e.message : e);
    }

    res.json(list);
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('[GET /api/projects] error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==============================
// Scenery projects for current user's organization
// GET /api/projects/scenery
// Returns an array of projects of type 'scenery' (if any), each populated with its photos.
// If the DB lacks a `type` column on projects, falls back to searching name/tags for 'scenery'.
router.get('/scenery', async (req, res) => {
  try {
    // allow optional Bearer token even on this public route
    await populateReqUserFromAuthIfPresent(req);
    const orgId = getScopedOrgIdFromReq(req);
    const workspace = await resolveWorkspace(req);
    const projRows = await projectsDao.listSceneryProjects(pool, { orgId, workspace });
    const photos = await projectsDao.listSceneryProjectPhotos(pool, {
      projectIds: projRows.map(row => row.id).filter(Boolean), orgId, workspace,
    });

    const byProj = Object.groupBy(photos, photo => photo.projectId);

    const result = projRows.map(p => ({
      ...p,
      ...(workspace.ownPhotosOnly ? { photoIds: undefined } : {}),
      meta: parseMeta(p.meta),
      tags: parseTags(p.tags),
      photos: (byProj[p.id] || []).map(ph => ({
        ...ph,
        tags: parseTags(ph.tags, null),
        url: mediaUrl(req, ph.url, ph.id),
        thumbUrl: mediaUrl(req, ph.thumbUrl, ph.id)
      }))
    }));

    res.json(result);
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('[GET /api/projects/scenery] error:', err && err.stack ? err.stack : err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Search and compact cards share the same read gate, including explicit demo access.
async function authorizeProjectCards(req, res) {
  res.set('Cache-Control', 'private, no-store');
  if (!req.user && (req.get('authorization') || !isDemoRequest(req))) {
    throw new WorkspaceAccessError('Invalid token', 401);
  }
  if (req.user && !await hasPermissionForRole(req.user.role, 'photos.view')) {
    throw new WorkspaceAccessError('forbidden');
  }
}

// GET /api/projects/search?q=...&limit=6&offset=0 — register before /:id.
router.get('/search', async (req, res) => {
  try {
    await populateReqUserFromAuthIfPresent(req);
    await authorizeProjectCards(req, res);
    const orgId = getScopedOrgIdFromReq(req);
    const workspace = await resolveWorkspace(req);
    const { q = '', offset: rawOffset = '0' } = req.query;
    const limit = parseRecordId(req.query.limit ?? '6');
    const offset = typeof rawOffset === 'string' && /^\d+$/.test(rawOffset) ? Number(rawOffset) : NaN;
    if (typeof q !== 'string' || q.trim().length > 160 || !limit || limit > 20 || !Number.isSafeInteger(offset)) {
      return res.status(400).json({ error: 'INVALID_PROJECT_SEARCH' });
    }
    const { albums, hasMore } = await searchProjects(pool, { orgId, workspace, q, limit, offset });
    return res.json({
      albums: albums.map(({ coverId, coverPath, ...album }) => ({
        ...album, coverUrl: mediaUrl(req, coverPath, coverId, workspace.unitId),
      })),
      hasMore,
    });
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('[GET /api/projects/search]', err.code || err.name);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ==============================
// 2. 项目列表：GET /api/projects/list
//    支持分页 + keyword 搜索
// ==============================
router.get('/list', async (req, res) => {
  try {
    const compact = req.query.view === 'compact';
    let page = parseInt(req.query.page, 10);
    let pageSize = parseInt(req.query.pageSize, 10);
    const keyword = (req.query.keyword || '').trim();
    // 排序：createdAt=创建时间（默认），eventDate=活动举办时间；order 仅白名单两值
    const sortKey = String(req.query.sort || 'createdAt').trim() === 'eventDate' ? 'eventDate' : 'createdAt';
    const ascending = String(req.query.order || 'desc').trim().toLowerCase() === 'asc';

    if (!Number.isFinite(page) || page <= 0) page = 1;
    if (!Number.isFinite(pageSize) || pageSize <= 0 || pageSize > 50) {
      pageSize = 6;
    }

    // 时间筛选（闭区间，YYYY-MM-DD）：作用在"有效时间"上——活动时间优先，没填的回退创建日期
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const dateFromRaw = String(req.query.dateFrom || '').trim();
    const dateToRaw = String(req.query.dateTo || '').trim();
    const dateFrom = DATE_RE.test(dateFromRaw) ? dateFromRaw : null;
    const dateTo = DATE_RE.test(dateToRaw) ? dateToRaw : null;
    await populateReqUserFromAuthIfPresent(req);
    if (compact) await authorizeProjectCards(req, res);
    const orgId = getScopedOrgIdFromReq(req);
    const workspace = await resolveWorkspace(req);
    const { rows, total } = await projectsDao.listProjectsPage(pool, {
      orgId, workspace, keyword, dateFrom, dateTo, sortKey, ascending, pageSize, offset: (page - 1) * pageSize, compact,
    });
    const view = compact ? { view: 'compact' } : {};

    if (total === 0) {
      return res.json({
        ...view,
        list: [],
        page,
        pageSize,
        total: 0,
        hasMore: false,
        sort: sortKey,
        order: ascending ? 'asc' : 'desc'
      });
    }

    const list = rows.map((r) => ({
      ...r,
      meta: parseMeta(r.meta),
      tags: parseTags(r.tags)
    }));

    const hasMore = page * pageSize < total;

    // 为分页列表中的项目批量查封面（优先 '合影' + '推荐'）
    try {
      await attachProjectCovers(list, req, orgId, workspace, true);
    } catch (e) {
      console.error('[GET /api/projects/list] cover selection error:', e && e.message ? e.message : e);
    }

    res.json({ ...view, list, page, pageSize, total, hasMore });
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('[GET /api/projects/list] error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==============================
// 3. 当前页相册转存状态：GET /api/projects/import-status
// ==============================
router.get('/import-status', async (req, res) => {
  const rawIds = String(req.query.ids || '');
  const ids = [...new Set(rawIds.split(',').map(Number))];
  if (!rawIds || !/^\d+(,\d+)*$/.test(rawIds) || ids.length > 50
    || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    return res.status(400).json({ error: 'INVALID_PROJECT_IDS' });
  }
  try {
    await populateReqUserFromAuthIfPresent(req);
    const orgId = getScopedOrgIdFromReq(req);
    const workspace = await resolveWorkspace(req);
    const rows = await projectsDao.listProjectImportStatuses(pool, { projectIds: ids, orgId, workspace });
    return res.json({ statuses: Object.fromEntries(rows.map((row) => [row.projectId, {
      status: row.status,
      scanStatus: row.scanStatus,
      discoveredCount: Number(row.discoveredCount) || 0,
      reportedTotal: row.reportedTotal === null ? null : Number(row.reportedTotal),
      selectedCount: Number(row.selectedCount) || 0,
      doneCount: Number(row.doneCount) || 0,
    }])) });
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('[GET /api/projects/import-status] error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ==============================
// 4. 项目详情：GET /api/projects/:id
// ==============================
router.get('/:id/previews', requirePermission('photos.view'), async (req, res) => {
  try {
    const projectId = Number(req.params.id);
    if (!Number.isSafeInteger(projectId) || projectId <= 0) return res.status(400).json({ error: 'INVALID_PROJECT_ID' });
    // Always recheck access before serving cached rows; no signed URLs are cached.
    const project = await requireProjectAccess(req, projectId, 'read');
    const workspace = await resolveWorkspace(req);
    const { photos, ...summary } = await readProjectPreviews(projectId, project.organization_id,
      workspace.ownPhotosOnly ? workspace.userId : null);
    res.set('Cache-Control', 'private, no-store');
    return res.json({ ...summary, list: photos.map(photo => ({
      id: photo.id, thumbUrl: mediaUrl(req, photo.thumbUrl || photo.url, photo.id, workspace.unitId),
    })) });
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('[projects] preview selection failed:', err.message);
    return res.status(500).json({ error: 'PREVIEW_LOAD_FAILED' });
  }
});

router.get('/:id/sharing-status', async (req, res) => {
  try {
    const workspace = await resolveWorkspace(req);
    const project = await requireProjectAccess(req, Number(req.params.id), 'read');
    res.set('Cache-Control', 'private, no-store');
    res.json({ sharing: await getAlbumSharingStatus(workspace, project) });
  } catch (err) {
    if (!sendWorkspaceError(res, err)) {
      console.error('[GET /api/projects/:id/sharing-status] error:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  }
});

function photoCursorScope(projectId, orgId, workspace, accessProject, editScope, editAllPhotos, canEditProject) {
  return [
    projectId, orgId, workspace.userId ?? null, workspace.unitId ?? null, Boolean(workspace.enabled),
    Boolean(workspace.ownPhotosOnly), workspace.role ?? null, workspace.userRole ?? null, Boolean(workspace.collegeAdmin),
    accessProject?.unit_id ?? null, accessProject?.restricted_to_user_id ?? null, editScope, editAllPhotos, canEditProject,
  ];
}

function encodePhotoCursor(scope, photo, total) {
  return Buffer.from(JSON.stringify([scope, photo.cursorCreatedAt, photo.id, total])).toString('base64url');
}

function decodePhotoCursor(value) {
  if (typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) return null;
    const tuple = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(tuple) || tuple.length !== 4) return null;
    const [scope, createdAt, photoId, total] = tuple;
    if (!Array.isArray(scope) || !Number.isSafeInteger(photoId) || photoId < 1 || !Number.isSafeInteger(total) || total < 0 ||
        typeof createdAt !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/.test(createdAt)) return null;
    const second = createdAt.slice(0, 19).replace(' ', 'T');
    const timestamp = new Date(second + 'Z');
    if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString().slice(0, 19) !== second) return null;
    return { scope, createdAt, photoId, total };
  } catch { return null; }
}

router.get('/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ error: 'Invalid project id' });
    }
    const includeFaces = String(req.query.includeFaces || '').trim().toLowerCase();
    const shouldIncludeFaces = includeFaces === '1' || includeFaces === 'true' || includeFaces === 'yes';
    const { photoPageSize, photoCursor, photoView } = req.query;
    // The paged album viewer consumes canonical URLs only and never renders
    // an album cover. Keep existing clients on the full response by default.
    const galleryView = photoView === 'gallery' && photoPageSize !== undefined;
    let page;
    if (photoPageSize !== undefined || photoCursor !== undefined) {
      const cursor = photoCursor === undefined ? null : decodePhotoCursor(photoCursor);
      if (req.query.includeFaces !== '0' || typeof photoPageSize !== 'string' ||
          !/^[1-9]\d{0,2}$/.test(photoPageSize) || Number(photoPageSize) > 512 || (photoCursor !== undefined && !cursor)) {
        return res.status(400).json({ error: 'INVALID_PHOTO_PAGE' });
      }
      page = { pageSize: Number(photoPageSize), cursor };
      res.set('Cache-Control', 'private, no-store');
    }

    await populateReqUserFromAuthIfPresent(req);
    const orgId = getScopedOrgIdFromReq(req);
    const workspace = await resolveWorkspace(req);
    const accessProject = workspace.userId && workspace.orgId === orgId
      ? req[projectReadAccess] ?? await requireProjectAccess(req, id, 'read') : null;
    const continuation = Boolean(page?.cursor);
    const project = continuation && accessProject ? { id } : await projectsDao.findProjectDetail(pool, {
      id, orgId, includePhotoIds: !page && !workspace.ownPhotosOnly,
    });
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }

    const readEditPermissions = async authorizedProject => {
      const editScope = metadataEditScope(workspace);
      const editByScope = editScope === 'organization'
        || (editScope === 'unit' && Number(authorizedProject?.unit_id) === workspace.unitId);
      const editAllPhotos = editByScope ||
        Boolean(authorizedProject && editScope !== 'none' && await hasInternalShare(workspace, authorizedProject, 'edit'));
      const canEditProject = Boolean(authorizedProject && (editAllPhotos ||
        (editScope === 'own' && Number(authorizedProject.admin_id) === workspace.userId)));
      const cursorScope = page && photoCursorScope(id, orgId, workspace, authorizedProject, editScope, editAllPhotos, canEditProject);
      return { editScope, editAllPhotos, canEditProject, cursorScope };
    };
    // Reject mismatched cursors before reading photos, then check again before replying.
    const matchesCursorScope = scope => !continuation || JSON.stringify(page.cursor.scope) === JSON.stringify(scope);
    if (continuation && !matchesCursorScope((await readEditPermissions(accessProject)).cursorScope)) {
      return res.status(400).json({ error: 'INVALID_PHOTO_PAGE' });
    }

    if (!continuation) {
      project.meta = parseMeta(project.meta);
      project.tags = parseTags(project.tags);
      await attachTimelineToProject(project);
    }

    const photoScope = { projectId: id, orgId, photographerId: workspace.ownPhotosOnly ? workspace.userId : null };
    const photoRows = await projectsDao.listProjectDetailPhotos(pool, photoScope, page);
    const photos = page ? photoRows.slice(0, page.pageSize) : photoRows;
    const hasMore = Boolean(page && photoRows.length > page.pageSize);
    if (page) {
      const total = page.cursor?.total ?? (hasMore ? await projectsDao.countProjectDetailPhotos(pool, photoScope) : photos.length);
      project.photoPage = { nextCursor: null, total };
      if (continuation && !hasMore) project.photoPage.orderedIds = await projectsDao.listProjectDetailPhotoIds(pool, photoScope);
    }

    project.photos = photos.map(({ cursorCreatedAt, ...p }) => {
      const resolve = path => mediaUrl(req, path, p.id);
      const media = photoMediaFields(p, resolve);
      const sources = galleryView
        ? { url: media.url, thumbUrl: media.thumbUrl, playbackUrl: media.playbackUrl }
        : { ...media, fullUrl: media.url, fullThumbUrl: media.thumbUrl };
      return { ...p, ...sources,
        ...photoEditFields(p), publicDownloadUrl: resolve(p.publicDownloadUrl),
        description: p.description || null,
      };
    });

    project.photos = await attachVideoProcessingState(project.photos, { db: pool });
    if (!continuation) {
      const faceSearchAllowed = shouldIncludeFaces && (await require('../lib/face_access').getFacePermissions(workspace)).search;
      if (shouldIncludeFaces && faceSearchAllowed && project.photos.length > 0) {
        try {
          const faceRows = await projectsDao.listProjectFaceNames(pool, {
            projectId: id, orgId, photographerId: workspace.ownPhotosOnly ? workspace.userId : null,
          });
          const namesByPhotoId = {};

          faceRows.forEach((row) => {
            const pid = row && row.photoId ? String(row.photoId) : '';
            if (!pid) return;

            let name = row && row.personName ? String(row.personName).trim() : '';
            if (!name && row && row.personId) {
              name = `人物#${row.personId}`;
            }
            if (!name) return;

            if (!namesByPhotoId[pid]) namesByPhotoId[pid] = [];
            if (!namesByPhotoId[pid].includes(name)) {
              namesByPhotoId[pid].push(name);
            }
          });

          project.photos = project.photos.map((p) => {
            const names = namesByPhotoId[String(p.id)] || [];
            return {
              ...p,
              faceNames: names,
              personNames: names,
            };
          });
        } catch (e) {
          console.warn('[GET /api/projects/:id] includeFaces failed:', e && e.message ? e.message : e);
        }
      }

      if (page && !galleryView) {
        const cover = await projectsDao.findProjectDetailCover(pool, photoScope);
        project.coverFullUrl = cover ? mediaUrl(req, cover.url, cover.id) : null;
        project.coverFullThumbUrl = cover ? mediaUrl(req, cover.thumbUrl, cover.id) : null;
      } else if (!page) {
        const cover = chooseCoverFromPhotos(project.photos, true);
        project.coverFullUrl = cover?.url || null;
        project.coverFullThumbUrl = cover?.thumbUrl || null;
      }
    }

    // A live grant can be revoked while the album rows or cover are being read.
    const currentAccess = accessProject ? await requireProjectAccess(req, id, 'read') : null;
    const { editScope, editAllPhotos, canEditProject, cursorScope } = await readEditPermissions(currentAccess);
    if (!matchesCursorScope(cursorScope)) return res.status(400).json({ error: 'INVALID_PHOTO_PAGE' });
    project.photos = project.photos.map(photo => ({ ...photo, canEdit: editAllPhotos
      || (editScope === 'own' && Number(photo.photographerId) === workspace.userId) }));
    if (hasMore) project.photoPage.nextCursor = encodePhotoCursor(cursorScope, photos.at(-1), project.photoPage.total);
    if (continuation) return res.json({ id, photos: project.photos, photoPage: project.photoPage });

    project.canEdit = canEditProject;
    res.json(project);
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('[GET /api/projects/:id] error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==============================
// 4. 创建项目：POST /api/projects  (仅 admin)
// ==============================
router.post('/', requirePermission('projects.create'), (req, res, next) => {
  if (!String(req.body?.externalImportUrl || '').trim()) return next();
  return requirePermission('upload.photo')(req, res, next);
}, async (req, res) => {
  try {
    const body = req.body || {};

    const rawImportUrl = String(body.externalImportUrl || '').trim();
    const finalName = (body.projectName || body.name || body.title || '').trim()
      || (rawImportUrl ? '正在解析相册' : '');
    const finalDesc = (body.description || body.desc || '').trim();
    const rawEventDate = (body.eventDate || '').trim() || null;
    const tagsArr = normalizeTagsInput(body.tags);
    const timelineConfig = getTimelineConfigFromBody(body);
    const importSource = rawImportUrl ? sourceFromUrl(rawImportUrl) : null;

    if (!finalName) {
      return res.status(400).json({ error: 'projectName is required' });
    }
    if (timelineConfig.enabled && timelineConfig.sections.length === 0) {
      return res.status(400).json({ error: 'TIMELINE_SECTIONS_REQUIRED', message: '开启时间轴后至少需要添加一个环节名称' });
    }
    if (rawImportUrl && !importSource) {
      return res.status(400).json({ error: 'INVALID_IMPORT_URL', message: '请填写公开的 HTTPS 相册链接' });
    }

    const requestId = body.clientRequestId;
    if (requestId != null && (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(requestId))) {
      return res.status(400).json({error:'INVALID_CREATE_REQUEST_ID'});
    }
    const adminId = req.user && req.user.id ? req.user.id : null;
    const orgId = req.user && (req.user.organization_id !== undefined && req.user.organization_id !== null) ? parseInt(req.user.organization_id, 10) : null;
    const workspace = await resolveWorkspace(req);
    const unitId = workspace.enabled ? workspace.unitId : null;

    const metaObj = parseMeta(body.meta);
    if (rawEventDate) {
      metaObj.eventDate = rawEventDate;
    }
    metaObj.timelineEnabled = Boolean(timelineConfig.enabled);
    if (importSource) metaObj[PENDING_IMPORT_TITLE_KEY] = finalName;

    // 强制要求创建项目的用户属于某个组织（projects.organization_id 为 NOT NULL 的情形）
    if (orgId === null) {
      return res.status(400).json({
        error: 'ORG_REQUIRED',
        message: '创建项目需要用户所属组织（organization_id）。请为该用户分配组织，或在注册时选择组织。'
      });
    }

    const row = {uuid:uuidv4(), name:finalName, description:finalDesc, eventDate:rawEventDate,
      metaJson:JSON.stringify(metaObj), tagsJson:tagsArr ? JSON.stringify(tagsArr) : null, adminId, orgId, unitId};
    const hash = requestId && createHash('sha256').update(JSON.stringify([
      orgId, unitId, finalName, finalDesc, rawEventDate, metaObj, tagsArr, timelineConfig.sections, importSource?.sourceUrl,
    ])).digest('hex');
    let project, newImportJobId;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const previous = requestId ? await projectsDao.lockCreationReceipt(conn, adminId, requestId, hash) : null;
      if (previous && previous.request_hash !== hash) throw new WorkspaceAccessError('CREATE_REQUEST_CHANGED', 409);
      let projectId = previous?.project_id;
      let importJobId = previous?.import_job_id || null;
      if (projectId) {
        await requireProjectAccess(req, projectId, 'read', conn);
      } else {
        let inserted;
        try { inserted = await projectsDao.insertProjectFull(conn, row); }
        catch (error) {
          if (error.code !== 'ER_BAD_FIELD_ERROR' && !String(error.message).includes('Unknown column')) throw error;
          inserted = await projectsDao.insertProjectLegacy(conn, row);
        }
        projectId = inserted.insertId;
        if (timelineConfig.enabled) await replaceTimelineSections(conn, projectId, timelineConfig.sections);
        if (importSource) {
          importJobId = await insertJob(conn, {source:importSource, projectId, organizationId:orgId, unitId, requestedBy:adminId});
          newImportJobId = importJobId;
        }
        if (requestId) await projectsDao.finishCreationReceipt(conn, adminId, requestId, projectId, importJobId);
      }
      project = await readProjectWriteReceipt(conn, projectId);
      if (workspace.ownPhotosOnly) delete project.photoIds;
      project.coverFullUrl = null;
      project.coverFullThumbUrl = null;
      if (importJobId) project.externalImportJobId = importJobId;
      await conn.commit();
    } catch (e) {
      try { await conn.rollback(); } catch (_) { }
      throw e;
    } finally {
      conn.release();
    }
    if (newImportJobId) externalImportWorker.wake();
    return res.json(project);
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('[POST /api/projects] error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==============================
// 5. 更新项目：POST /api/projects/:id/update  (仅 admin)
// ==============================
router.post('/:id/update', requirePermission('projects.update'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!/^\d+$/.test(String(req.params.id)) || !Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid project id' });
    }

    const body = req.body || {};

    const finalName = (body.projectName || body.name || body.title || '').trim();
    const description = body.description === undefined && body.desc === undefined
      ? undefined : (body.description ?? body.desc ?? '').trim();
    const eventDate = body.eventDate === undefined ? undefined : (body.eventDate || '').trim() || null;
    const tags = normalizeTagsInput(body.tags);
    const timelineFieldsProvided = body.timelineEnabled !== undefined
      || body.timeline_enabled !== undefined
      || body.timelineSections !== undefined
      || body.timeline_sections !== undefined
      || body.sections !== undefined;
    const timelineConfig = timelineFieldsProvided ? getTimelineConfigFromBody(body) : null;

    if (!finalName) {
      return res.status(400).json({ error: 'projectName is required' });
    }
    if (timelineConfig && timelineConfig.enabled && timelineConfig.sections.length === 0) {
      return res.status(400).json({ error: 'TIMELINE_SECTIONS_REQUIRED', message: '开启时间轴后至少需要添加一个环节名称' });
    }

    // ensure project belongs to user's organization
    const orgId = req.user && (req.user.organization_id !== undefined && req.user.organization_id !== null) ? parseInt(req.user.organization_id, 10) : null;
    const workspace = await resolveWorkspace(req);
    let project;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const locked = await projectsDao.lockProjectMetadata(conn, { id, orgId });
      if (!locked) {
        await conn.rollback();
        return res.status(404).json({ error: 'Project not found' });
      }
      await requireProjectAccess(req, id, 'metadata', conn);
      const metaObj = parseMeta(locked.meta);
      if (eventDate) metaObj.eventDate = eventDate;
      else if (eventDate === null) delete metaObj.eventDate;
      if (timelineConfig) metaObj.timelineEnabled = Boolean(timelineConfig.enabled);
      await projectsDao.updateProjectMeta(conn, {
        id, name: finalName, description, eventDate,
        metaJson: eventDate !== undefined || timelineConfig ? JSON.stringify(metaObj) : undefined,
        tagsJson: body.tags === undefined ? undefined : tags && JSON.stringify(tags),
      });
      if (timelineConfig) {
        await replaceTimelineSections(conn, id, timelineConfig.enabled ? timelineConfig.sections : []);
        await projectsDao.clearOrphanSectionAssignments(conn, id);
      }
      project = await readProjectWriteReceipt(conn, id);
      if (workspace.ownPhotosOnly) delete project.photoIds;
      await conn.commit();
    } catch (e) {
      try { await conn.rollback(); } catch (_) { }
      throw e;
    } finally {
      conn.release();
    }

    try {
      const photos = await projectsDao.listProjectPreviewPhotos(pool, { projectIds: [id], orgId, workspace, latestLimit: 1 });
      const cover = chooseCoverFromPhotos(photos);
      project.coverFullUrl = mediaUrl(req, cover?.url, cover?.id);
      project.coverFullThumbUrl = mediaUrl(req, cover?.thumbUrl, cover?.id);
    } catch (e) {
      project.coverFullUrl = null;
      project.coverFullThumbUrl = null;
    }

    res.json(project);
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('[POST /api/projects/:id/update] error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ==============================
// 时间线环节单条 CRUD（projects.update）
// ==============================

// All timeline edits take the same parent lock as an album-wide update.
function timelineEdit(status, action) {
  return async (req, res) => {
    const projectId = Number(req.params.id);
    const rawSection = req.params.sectionId;
    const sectionId = parseRecordId(rawSection);
    if (rawSection !== undefined && !sectionId) {
      return res.status(400).json({ error: 'Invalid id' });
    }
    let conn;
    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();
      const locked = await projectsDao.lockScopedProject(conn, { id: projectId, orgId: req.user?.organization_id ?? null });
      if (!locked.length) throw new WorkspaceAccessError('Project not found', 404);
      await requireProjectAccess(req, projectId, 'metadata', conn);
      const receipt = await action(conn, projectId, sectionId, req.body || {});
      await conn.commit();
      return res.status(status).json(receipt);
    } catch (err) {
      if (conn) await conn.rollback().catch(() => {});
      if (err.code === 'SECTION_NAME_EXISTS') return res.status(409).json({ error: err.code, message: '同名环节已存在' });
      if (sendWorkspaceError(res, err)) return;
      console.error('[projects.timeline]', req.method, err);
      return res.status(500).json({ error: 'Internal server error' });
    } finally {
      conn?.release();
    }
  };
}

async function availableSectionName(conn, projectId, rawName, excludeId = null) {
  const name = String(rawName || '').trim().slice(0, 100);
  if (!name) throw new WorkspaceAccessError('SECTION_NAME_REQUIRED', 400);
  const matches = await projectsDao.findTimelineSectionByName(conn, projectId, name, excludeId);
  if (matches.length) throw new WorkspaceAccessError('SECTION_NAME_EXISTS', 409);
  return name;
}

router.post('/:id/timeline-sections', requirePermission('projects.update'), timelineEdit(201, async (conn, projectId, _sectionId, body) => {
  const name = await availableSectionName(conn, projectId, body.name);
  const sectionTime = String(body.sectionTime ?? body.section_time ?? '').trim().slice(0, 64) || null;
  const sortOrder = await projectsDao.nextTimelineSortOrder(conn, projectId);
  const fields = { projectId, name, sectionTime, sortOrder };
  const result = await projectsDao.insertTimelineSection(conn, fields);
  return serializeTimelineSection({ id: result.insertId, ...fields });
}));

router.patch('/:id/timeline-sections/:sectionId', requirePermission('projects.update'), timelineEdit(200, async (conn, projectId, sectionId, body) => {
  const fields = { sectionId, projectId };
  if (body.name !== undefined) fields.name = await availableSectionName(conn, projectId, body.name, sectionId);
  if (body.sectionTime !== undefined || body.section_time !== undefined) {
    fields.sectionTime = String(body.sectionTime ?? body.section_time ?? '').trim().slice(0, 64) || null;
  }
  if (body.sortOrder !== undefined || body.sort_order !== undefined) {
    const order = Math.floor(Number(body.sortOrder ?? body.sort_order));
    if (Number.isSafeInteger(order) && order >= 0 && order <= 0xffffffff) fields.sortOrder = order;
  }
  if (fields.name === undefined && fields.sectionTime === undefined && fields.sortOrder === undefined) {
    throw new WorkspaceAccessError('NO_FIELDS', 400);
  }
  await projectsDao.updateTimelineSectionFields(conn, fields);
  const row = await projectsDao.findTimelineSectionRow(conn, sectionId, projectId);
  if (!row) throw new WorkspaceAccessError('Section not found', 404);
  return serializeTimelineSection(row);
}));

router.delete('/:id/timeline-sections/:sectionId', requirePermission('projects.update'), timelineEdit(200, async (conn, projectId, sectionId) => {
  const removed = await projectsDao.deleteTimelineSection(conn, { sectionId, projectId });
  if (!removed) throw new WorkspaceAccessError('Section not found', 404);
  const unassignedPhotos = await projectsDao.unassignPhotosFromSection(conn, { projectId, sectionId });
  return { ok: true, unassignedPhotos };
}));

router.post('/:id/timeline-sections/reorder', requirePermission('projects.update'), timelineEdit(200, async (conn, projectId, _sectionId, body) => {
  const ids = Array.isArray(body.sectionIds) ? body.sectionIds.map(parseRecordId) : [];
  if (!ids.length || ids.includes(null)) throw new WorkspaceAccessError('INVALID_SECTION_IDS', 400);
  if (new Set(ids).size !== ids.length) throw new WorkspaceAccessError('DUPLICATE_SECTION_IDS', 400);
  const members = new Set((await projectsDao.lockTimelineSections(conn, projectId)).map(row => Number(row.id)));
  if (ids.some(id => !members.has(id))) throw new WorkspaceAccessError('SECTION_NOT_IN_PROJECT', 400);
  await projectsDao.reorderTimelineSections(conn, projectId, ids);
  return { ok: true };
}));

// ==============================
// 6. 删除项目：DELETE /api/projects/:id  (仅 admin)
// ==============================
router.delete('/:id', requirePermission('projects.delete'), async (req, res) => {
  const rawId = String(req.params.id || '');
  const id = Number(rawId);
  if (!/^\d+$/.test(rawId) || !Number.isSafeInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'invalid project id' });
  }

  try {
    const orgId = req.user && (req.user.organization_id !== undefined && req.user.organization_id !== null) ? parseInt(req.user.organization_id, 10) : null;
    let photos = [];
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const ownRows = await projectsDao.lockScopedProject(conn, { id, orgId });
      if (!ownRows.length) {
        await conn.rollback();
        return res.status(404).json({ error: 'project not found' });
      }

      await requireProjectAccess(req, id, 'manage', conn);
      const workspace = await resolveWorkspace(req, conn);
      if (workspace.ownPhotosOnly) {
        const otherPhotos = await projectsDao.findForeignPhotosInProject(conn, { projectId: id, userId: workspace.userId });
        if (otherPhotos.length) throw new WorkspaceAccessError('ORGANIZATION_PHOTO_ACCESS_REQUIRED');
      }

      photos = await projectsDao.lockProjectPhotos(conn, id);

      await assertNoActiveCopySource(conn, photos.map((photo) => photo.id));

      if (photos.length > 0) await projectsDao.deletePhotosInProject(conn, id);

      const removedProject = await projectsDao.deleteProjectRow(conn, id);
      if (!removedProject) {
        await conn.rollback();
        return res.status(404).json({ error: 'project not found' });
      }

      await conn.commit();
    } catch (err) {
      try { await conn.rollback(); } catch (e) { }
      throw err;
    } finally {
      try { conn.release(); } catch (e) { }
    }

    const cleanup = await cleanupPhotoFiles(photos);
    res.json({
      success: true,
      deletedProjectId: id,
      deletedPhotoIds: photos.map(p => p.id),
      ...cleanup
    });
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('DELETE /api/projects/:id error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
