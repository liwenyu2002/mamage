const express = require('express');
const { pool } = require('../db');
const { requirePermission, hasPermissionForUserId } = require('../lib/permissions');
const { requireProjectAccess, resolveWorkspace, sendWorkspaceError } = require('../lib/workspace_access');
const { buildMediaUrl } = require('../lib/media_access');
const { createJob } = require('../lib/external_import_jobs');
const importDao = require('../lib/queries/external_imports');
const worker = require('../lib/external_import_worker');

const router = express.Router();
const progressReads = new Map();
const sourceReads = new Map();
const MAX_SHARED_READS = 128;

// Per-process request coalescing only. Each caller authorizes independently and the next poll reads fresh data.
async function sharePendingRead(reads, key, read) {
  if (reads.has(key)) return reads.get(key);
  if (reads.size >= MAX_SHARED_READS) return read();
  const pending = Promise.resolve().then(read);
  reads.set(key, pending);
  try { return await pending; }
  finally { if (reads.get(key) === pending) reads.delete(key); }
}


router.post('/scan', requirePermission('upload.photo'), (_req, res) => {
  res.status(410).json({ error: 'CLIENT_OUTDATED', message: '转存流程已升级，请刷新页面后重试' });
});

function validId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function handleError(res, err) {
  if (sendWorkspaceError(res, err)) return;
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error('[external-import]', err?.message || err);
  res.status(status).json({
    error: err?.code || (status >= 500 ? 'EXTERNAL_IMPORT_FAILED' : 'INVALID_REQUEST'),
    message: status >= 500 ? '操作失败，请稍后重试' : err.message,
  });
}

async function permissions(req, projectId, db = pool, { includeSourceUrl = true } = {}) {
  const project = await requireProjectAccess(req, projectId, 'read', db);
  let canSeeUrl = false;
  if (includeSourceUrl) {
    try {
      await requireProjectAccess(req, projectId, 'metadata', db);
      canSeeUrl = await hasPermissionForUserId(req.user.id, 'projects.update');
    } catch (_) { /* album readers only see the source domain */ }
  }
  const workspace = await resolveWorkspace(req, db);
  let canManageProject = false;
  try { await requireProjectAccess(req, projectId, 'manage', db); canManageProject = true; }
  catch (_) { /* shared readers cannot manage the source album */ }
  const canAdmin = workspace.collegeAdmin || (workspace.enabled && canManageProject)
    || (!workspace.enabled && ['admin', 'superadmin'].includes(String(req.user.role)));
  return { canSeeUrl, canAdmin, userId: req.user.id,
    ownPhotosOnly: workspace.ownPhotosOnly, workspaceUserId: workspace.userId, organizationId: project?.organization_id };
}

function serializeJob(row, access) {
  let sourceDomain = '';
  try { sourceDomain = new URL(row.source_url).hostname; } catch (_) { /* malformed old record */ }
  return {
    id: Number(row.id), projectId: Number(row.project_id), sourceTitle: row.source_title,
    sourceDomain, ...(access.canSeeUrl ? { sourceUrl: row.source_url } : {}),
    status: row.status, scanStatus: row.scan_status, scanErrorCode: row.scan_error_code,
    discoveredCount: Number(row.discovered_count), reportedTotal: row.reported_total === null ? null : Number(row.reported_total),
    selectedCount: Number(row.selected_count), cancelRequested: Boolean(row.cancel_requested),
    canControl: access.canAdmin || Number(row.requested_by) === Number(access.userId),
    createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at,
    retryAfter: row.retry_after,
  };
}

async function jobAccess(req, job, db = pool, options) {
  const access = await permissions(req, job.project_id, db, options);
  if (access.ownPhotosOnly && Number(job.requested_by) !== Number(access.userId)) {
    throw Object.assign(new Error('转存任务不存在'), { status: 404 });
  }
  return access;
}

async function findJob(req, id) {
  const job = await importDao.findJob(pool, id);
  if (!job) throw Object.assign(new Error('转存任务不存在'), { status: 404 });
  return { job, access: await jobAccess(req, job) };
}

const RESUMABLE = new Set(['cancelled', 'paused', 'completed_with_errors']);

function notResumable() {
  return Object.assign(new Error('当前任务无需继续'), { status: 409, code: 'JOB_NOT_RESUMABLE' });
}

router.post('/jobs', requirePermission('upload.photo'), async (req, res) => {
  const projectId = validId(req.body?.projectId);
  if (!projectId) return res.status(400).json({ error: 'INVALID_PROJECT', message: '请选择目标相册' });
  try {
    const result = await createJob(req, projectId, req.body?.url);
    worker.wake();
    return res.status(result.existing ? 200 : 201).json({ ...result, status: 'queued' });
  } catch (err) { return handleError(res, err); }
});

router.get('/jobs', requirePermission('photos.view'), async (req, res) => {
  const projectId = validId(req.query.projectId);
  if (!projectId) return res.status(400).json({ error: 'INVALID_PROJECT' });
  try {
    const access = await permissions(req, projectId);
    const scope = { projectId, ownPhotosOnly: access.ownPhotosOnly, userId: access.workspaceUserId };
    const rows = await importDao.listProjectJobs(pool, scope);
    const sourceKey = `${projectId}:${access.organizationId}:${scope.ownPhotosOnly ? scope.userId : 'all'}`;
    const sourceRows = await sharePendingRead(sourceReads, sourceKey, () => importDao.listAttributedSources(pool, scope));
    const sources = sourceRows.map((row) => {
      let domain = '';
      try { domain = new URL(row.source_url).hostname; } catch (_) { /* old record */ }
      return {
        id: Number(row.id), title: row.source_title, domain,
        ...(access.canSeeUrl ? { url: row.source_url } : {}),
        startedAt: row.started_at, photoCount: Number(row.photo_count),
      };
    });
    return res.json({ jobs: rows.map((row) => serializeJob(row, access)), sources });
  } catch (err) { return handleError(res, err); }
});

router.get('/jobs/:id', requirePermission('photos.view'), async (req, res) => {
  const id = validId(req.params.id);
  if (!id) return res.status(400).json({ error: 'INVALID_JOB' });
  try {
    const { job, access } = await findJob(req, id);
    const progressKey = JSON.stringify([id, job.status, job.updated_at, job.cancel_requested]);
    const { counts, issues, activeFileName } = await sharePendingRead(progressReads, progressKey, async () => {
      const counts = await importDao.countItemsByStatus(pool, id);
      const issues = await importDao.listIssuesPage(pool, { jobId: id, afterItemId: 0, limit: 20 });
      const activeFileName = await importDao.findActiveItemName(pool, id);
      return { counts, issues, activeFileName };
    });
    return res.json({
      ...serializeJob(job, access),
      counts: Object.fromEntries(counts.map((row) => [row.status, Number(row.count)])),
      existingPhotoCount: Number(counts.find(row => row.status === 'skipped')?.existingCount || 0),
      activeFileName,
      issues,
    });
  } catch (err) { return handleError(res, err); }
});

router.get('/jobs/:id/updates', requirePermission('photos.view'), async (req, res) => {
  const id = validId(req.params.id);
  const afterPhotoId = Number(req.query.afterPhotoId || 0);
  if (!id || !Number.isSafeInteger(afterPhotoId) || afterPhotoId < 0) return res.status(400).json({ error: 'INVALID_CURSOR' });
  try {
    const { job, access } = await findJob(req, id);
    const rows = await importDao.listPhotosPage(pool, { projectId: job.project_id, jobId: id,
      afterPhotoId, ownPhotosOnly: access.ownPhotosOnly, userId: access.workspaceUserId, limit: 101 });
    const page = rows.slice(0, 100).map((row) => ({
      ...row,
      url: buildMediaUrl(row.url, { userId: req.user.id, photoId: row.id }),
      thumbUrl: buildMediaUrl(row.thumbUrl, { userId: req.user.id, photoId: row.id }),
    }));
    const sections = await importDao.listSections(pool, job.project_id);
    return res.json({ photos: page, hasMore: rows.length > 100, sections });
  } catch (err) { return handleError(res, err); }
});

router.get('/jobs/:id/issues', requirePermission('photos.view'), async (req, res) => {
  const id = validId(req.params.id);
  const afterItemId = Number(req.query.afterItemId || 0);
  if (!id || !Number.isSafeInteger(afterItemId) || afterItemId < 0) return res.status(400).json({ error: 'INVALID_CURSOR' });
  try {
    await findJob(req, id);
    const rows = await importDao.listIssuesPage(pool, { jobId: id, afterItemId, limit: 101 });
    return res.json({ issues: rows.slice(0, 100), hasMore: rows.length > 100 });
  } catch (err) { return handleError(res, err); }
});

router.post('/jobs/:id/cancel', requirePermission('photos.view'), async (req, res) => {
  const id = validId(req.params.id);
  if (!id) return res.status(400).json({ error: 'INVALID_JOB' });
  try {
    const { job, access } = await findJob(req, id);
    if (!access.canAdmin && Number(job.requested_by) !== Number(req.user.id)) return res.status(403).json({ error: 'FORBIDDEN' });
    const cancelled = await importDao.requestCancel(pool, id);
    worker.wake();
    return res.json({ ok: true, cancelRequested: Boolean(cancelled) });
  } catch (err) { return handleError(res, err); }
});

router.post('/jobs/:id/resume', requirePermission('photos.view'), async (req, res) => {
  const id = validId(req.params.id);
  if (!id) return res.status(400).json({ error: 'INVALID_JOB' });
  try {
    // Gate unauthorized callers before taking locks, then repeat the checks on the transaction connection.
    const initial = await importDao.findJob(pool, id);
    if (!initial) throw Object.assign(new Error('转存任务不存在'), { status: 404 });
    const initialAccess = await jobAccess(req, initial, pool, { includeSourceUrl: false });
    await requireProjectAccess(req, initial.project_id, 'upload');
    if (!initialAccess.canAdmin && Number(initial.requested_by) !== Number(req.user.id)) {
      return res.status(403).json({ error: 'FORBIDDEN' });
    }
    if (!RESUMABLE.has(initial.status)) throw notResumable();

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      // Ingestion takes the same job-to-project lock order.
      const job = await importDao.findJob(conn, id, { forUpdate: true });
      if (!job) throw Object.assign(new Error('转存任务不存在'), { status: 404 });
      await importDao.lockProject(conn, job.project_id);
      const currentRequest = Object.assign(Object.create(req), { workspace: null });
      const access = await jobAccess(currentRequest, job, conn, { includeSourceUrl: false });
      const project = await requireProjectAccess(currentRequest, job.project_id, 'upload', conn);
      if (!access.canAdmin && Number(job.requested_by) !== Number(req.user.id)) {
        throw Object.assign(new Error('没有继续转存权限'), { status: 403, code: 'FORBIDDEN' });
      }
      if (Number(project.organization_id) !== Number(job.organization_id)
          || Number(project.unit_id || 0) !== Number(job.unit_id || 0)) {
        throw Object.assign(new Error('相册工作区已变更'), { status: 409, code: 'PROJECT_CHANGED' });
      }
      if (!RESUMABLE.has(job.status)) throw notResumable();
      const others = await importDao.findConflictingJobs(conn, { projectId: job.project_id, jobId: id });
      if (others.length) throw Object.assign(new Error('当前相册已有其他转存任务'), { status: 409 });
      if (!await importDao.requeueJob(conn, id)) throw notResumable();
      await importDao.resetFailedItems(conn, id);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => null);
      throw err;
    } finally { conn.release(); }
    worker.wake();
    return res.json({ ok: true });
  } catch (err) { return handleError(res, err); }
});

router.post('/sources/:id/hide', requirePermission('projects.update'), async (req, res) => {
  const id = validId(req.params.id);
  if (!id) return res.status(400).json({ error: 'INVALID_SOURCE' });
  try {
    const { job } = await findJob(req, id);
    await requireProjectAccess(req, job.project_id, 'metadata');
    await importDao.hideSource(pool, { projectId: job.project_id, sourceUrl: job.source_url });
    for (const key of sourceReads.keys()) if (key.startsWith(`${job.project_id}:`)) sourceReads.delete(key);
    return res.json({ ok: true });
  } catch (err) { return handleError(res, err); }
});

module.exports = router;
