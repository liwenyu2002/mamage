const { isDemoRequest, getScopedOrgIdFromReq } = require('../lib/gallery_scope');
const express = require('express');
const { attachVideoProcessingState } = require('../lib/video_processing_state');
const router = express.Router();
const { pool, buildUploadUrl, buildInternalMediaUrl } = require('../db');
const fs = require('fs');
const crypto = require('crypto');
const { populateReqUserFromAuthIfPresent } = require('../lib/request_user');
const fetch = require('node-fetch');
const { Transform } = require('stream');
const keys = require('../config/keys');
const cosStorage = require('../lib/cos_storage');
const { buildMediaUrl, currentMediaUser } = require('../lib/media_access');
const JWT_SECRET = keys.JWT_SECRET;
const { skipLocalFileCheck, localUploadPath, cleanupPhotoFiles } = require('../lib/photo_files');

// ========= 1) 照片列表接口：支持 projectId + random =========
// 如果挂在 /api/photos 下：GET /api/photos?projectId=1&limit=4&random=1&type=normal(可选)
const { requirePermission, hasPermissionForUserId } = require('../lib/permissions');
const { searchPhotos: runPhotoSearch } = require('../lib/photo_search');
const { recordSearchTelemetry } = require('../lib/search_telemetry');
const { createPhotoSearchStream } = require('../lib/photo_search_stream');
const { readAlbumAnalysisProgress, resolveFolderSearchScope, resolveWorkspaceSearchScope } = require('../lib/photo_search_scope');
const { photoOwnerFilter } = require('../lib/access_policy');
const photosDao = require('../lib/queries/photos');
const { parseRecordId } = require('../lib/record_id');
const { listPhotoTransferTargets, transferPhotos } = require('../lib/photo_album_transfer');
const {
  resolveWorkspace, requireProjectAccess, requirePhotoAccess, requirePhotosAccess, sendWorkspaceError,
  assertNoActiveCopySource, WorkspaceAccessError,
} = require('../lib/workspace_access');

router.param('id', async (req, res, next, value) => {
  try {
    if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) return res.status(400).json({ error: 'INVALID_PHOTO_ID' });
    await populateReqUserFromAuthIfPresent(req);
    const action = req.method === 'PATCH' ? 'metadata' : req.method === 'DELETE' ? 'edit' : 'read';
    await requirePhotoAccess(req, Number(value), action);
    next();
  } catch (err) {
    if (!sendWorkspaceError(res, err)) next(err);
  }
});
const AI_SEARCH_RATE_WINDOW_MS = Math.max(10000, Number(process.env.AI_SEARCH_RATE_WINDOW_MS || 60000));
const AI_SEARCH_RATE_MAX = Math.max(1, Number(process.env.AI_SEARCH_RATE_MAX || 20));
const aiSearchRateBuckets = new Map();
const sharedAiSearchRate = require('../lib/shared_rate_limit').createRateLimit('search');
const MAX_DELETE_PHOTOS = Math.max(1, Number(process.env.PHOTO_DELETE_MAX_IDS || 200));
// 与前端中转站容量(transferStore.MAX_COUNT)保持一致；不一致会出现"存得下却打不了包"(413)
const MAX_ZIP_PHOTOS = Math.max(1, Number(process.env.PHOTO_ZIP_MAX_IDS || 1000));
const ZIP_REMOTE_TIMEOUT_MS = Math.max(1000, Number(process.env.PHOTO_ZIP_REMOTE_TIMEOUT_MS || 20000));
const ZIP_MAX_REMOTE_BYTES = Math.max(1024 * 1024, Number(process.env.PHOTO_ZIP_MAX_REMOTE_BYTES || 5 * 1024 * 1024 * 1024));
const ZIP_MAX_RENDER_SOURCE_BYTES = Math.max(1024 * 1024, Number(process.env.PHOTO_ZIP_RENDER_MAX_SOURCE_BYTES || 128 * 1024 * 1024));
const { buffer: bufferStream } = require('node:stream/consumers');
const { finished: finishedStream } = require('node:stream/promises');
const { createZipMediaReader } = require('../lib/zip_media_source');
const { boundedMediaStream } = require('../lib/media_read_stream');
const openZipMedia = createZipMediaReader({
  storage: cosStorage, localPath: localUploadPath, internalUrl: buildInternalMediaUrl, timeoutMs: ZIP_REMOTE_TIMEOUT_MS,
});
const RENDER_SOURCE_TIMEOUT_MS = Math.max(1000, Number(process.env.PHOTO_RENDER_SOURCE_TIMEOUT_MS || 20000));
const RENDER_MAX_SOURCE_BYTES = Math.max(1024 * 1024, Number(process.env.PHOTO_RENDER_MAX_SOURCE_BYTES || 128 * 1024 * 1024));
const photoTone = require('../lib/photo_tone/engine.mjs');
const { renderAdjustedPhotoBuffer, renderPhotoToneWorkingCopy } = require('../lib/photo_tone/render.cjs');
const { preparePhotoEdit } = require('../lib/photo_tone/save.cjs');
const { getBakedEdit, editRevision, editableSourceUrl, displayPhotoRow, publicAdjustments } = require('../lib/photo_tone/artifacts.cjs');
const ZIP_TICKET_TTL_MS = Math.max(15000, Number(process.env.PHOTO_ZIP_TICKET_TTL_MS || 2 * 60 * 1000));
const { getMediaKind, isImageUrl, mediaFileExtension } = require('../lib/editor_shared/mediaKind.mjs');
const { storedVideoFile } = require('../lib/video_semantic_source');
const { createVideoDownloads, parseZipIds, archiveName, archiveRevision } = require('../lib/video_download');
const videoDownloads = createVideoDownloads({
  pool, storage: cosStorage, requirePhotosAccess, buildMediaUrl, maxIds: MAX_ZIP_PHOTOS,
});
const { createSharedStore } = require('../lib/shared_runtime_state');
const { coordinator, distributed } = require('../lib/distributed_runtime');
const zipDownloadTickets = createSharedStore('zip-ticket');
const DIRECT_STORAGE_READ_ENABLED = String(process.env.DIRECT_STORAGE_READ_ENABLED || '1').trim() !== '0';
const DIRECT_STORAGE_ALLOWED_HOSTS = new Set(String(
  process.env.DIRECT_STORAGE_ALLOWED_HOSTS || '10.100.83.67,10.100.65.147'
).split(',').map((value) => value.trim().toLowerCase()).filter(Boolean));
const DIRECT_ZIP_JOB_TTL_MS = Math.max(5 * 60 * 1000, Number(process.env.DIRECT_ZIP_JOB_TTL_MS || 30 * 60 * 1000));
const DIRECT_ZIP_MAX_CONCURRENCY = Math.max(1, Number(process.env.DIRECT_ZIP_MAX_CONCURRENCY || 1));
const DIRECT_ZIP_PREFIX = String(process.env.DIRECT_ZIP_PREFIX || 'mamage-temp-zips').replace(/^\/+|\/+$/g, '') || 'mamage-temp-zips';
const directZipJobs = createSharedStore('zip-job');
const directZipQueue = [];
let activeDirectZipJobs = 0;
let zipStopping = false;
let sharedZipCleanupTimer = null;
const zipCleanupTimers = new Set();

function requestHostName(req) {
  const raw = String((req && req.get && req.get('host')) || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) return raw.replace(/^\[|\].*$/g, '');
  return raw.split(':')[0];
}

function requestProtocol(req) {
  const forwarded = String((req && req.get && req.get('x-forwarded-proto')) || '').split(',')[0].trim().toLowerCase();
  return forwarded || String((req && req.protocol) || '').toLowerCase();
}

function canUseDirectStorage(req) {
  return Boolean(
    DIRECT_STORAGE_READ_ENABLED
    && cosStorage.isConfigured && cosStorage.isConfigured()
    && requestProtocol(req) === 'http'
    && DIRECT_STORAGE_ALLOWED_HOSTS.has(requestHostName(req))
  );
}

function getDirectZipJobKey() {
  return crypto.randomBytes(18).toString('base64url');
}

function getDirectZipLoopbackBaseUrl() {
  const configured = String(process.env.DIRECT_ZIP_LOOPBACK_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  return `http://127.0.0.1:${Number(process.env.PORT) || 8000}`;
}

function getDirectZipObjectKey(job) {
  const datePart = new Date().toISOString().slice(0, 10);
  return `${DIRECT_ZIP_PREFIX}/${datePart}/${job.id}.zip`;
}

function downloadUnit(workspace) {
  return workspace.enabled ? String(workspace.unitId || 'legacy') : null;
}

function jobInWorkspace(job, workspace) {
  if (Number(job.userId) !== workspace.userId || (Number(job.organizationId) || null) !== workspace.orgId) return false;
  // Older jobs with no explicit unit are still readable after checking each selected photo.
  if (!job.selectionRevision && !job.unitId) return true;
  return (job.unitId == null ? null : String(job.unitId)) === downloadUnit(workspace);
}

async function getDirectZipQueueAhead(job) {
  if (!job || job.status !== 'queued') return 0;
  if (distributed()) return (await directZipJobs.values()).filter(other =>
    other.status === 'packing' || (other.status === 'queued' && other.createdAt < job.createdAt)).length;
  const index = directZipQueue.indexOf(job.id);
  // 当前正在执行的任务也会占用一个名额，因此第一个排队任务的前方至少有 active 个。
  return Math.max(0, activeDirectZipJobs) + (index >= 0 ? index : 0);
}

async function getDirectZipPublicState(job) {
  if (!job) return null;
  const queueAhead = await getDirectZipQueueAhead(job);
  const result = {
    id: job.id,
    zipName: job.zipName,
    status: job.status,
    totalBytes: job.totalBytes || 0,
    processedBytes: job.processedBytes || 0,
    uploadedBytes: job.uploadedBytes || 0,
    createdAt: job.createdAt,
    readyAt: job.readyAt || null,
    expiresAt: job.expiresAt || null,
    error: job.status === 'failed' ? (job.error || 'ZIP_PREPARATION_FAILED') : (job.status === 'cancelled' ? 'DIRECT_ZIP_CANCELLED' : null),
    queueAhead,
    queuePosition: job.status === 'queued' ? queueAhead + 1 : 0,
  };
  return result;
}

async function getDirectZipResponse(job, req) {
  const response = await getDirectZipPublicState(job);
  await requirePhotosAccess(req, job.photoIds, 'read');
  if (job.status !== 'ready' || !job.objectKey) return response;
  const signed = await cosStorage.signedGetUrl(job.objectKey, {
    expires: Math.max(60, Number(process.env.DIRECT_ZIP_DOWNLOAD_EXPIRES_SECONDS || 900)),
    downloadName: job.zipName,
  });
  return { ...response, downloadUrl: signed.signedUrl, downloadExpiresIn: signed.expiresIn };
}

async function cancelDirectZipJob(job) {
  if (!job || ['ready', 'failed', 'cancelled'].includes(job.status)) return false;
  job.cancelRequested = true;
  job.status = 'cancelled';
  job.updatedAt = Date.now();
  job.expiresAt = job.updatedAt + 2 * 60 * 1000;
  await directZipJobs.set(job.id, job);
  const index = directZipQueue.indexOf(job.id);
  if (index >= 0) directZipQueue.splice(index, 1);
  if (job.abortController && typeof job.abortController.abort === 'function') {
    try { job.abortController.abort(); } catch (e) { /* ignore */ }
  }
  if (job.objectKey) cosStorage.deleteObjects([job.objectKey]).catch(() => {});
  scheduleDirectZipCleanup(2 * 60 * 1000 + 1000);
  return true;
}

async function cleanupDirectZipJobs() {
  const now = Date.now();
  for (const [id, job] of await directZipJobs.entries()) {
    const stalePreparing = job.status !== 'ready' && job.status !== 'failed' && now - job.createdAt > (3 * 60 * 60 * 1000);
    const expired = job.expiresAt && job.expiresAt <= now;
    if (!stalePreparing && !expired) continue;
    await directZipJobs.delete(id);
    if (job.objectKey) {
      cosStorage.deleteObjects([job.objectKey]).catch((err) => {
        console.warn('[photos.zip-direct] temporary archive cleanup failed:', err && err.message ? err.message : err);
      });
    }
  }
}

function scheduleDirectZipCleanup(delayMs = DIRECT_ZIP_JOB_TTL_MS + 1000) {
  if (zipStopping) return;
  const timer = setTimeout(() => {
    zipCleanupTimers.delete(timer);
    void cleanupDirectZipJobs().catch(error => console.warn('[zip-cleanup]', error.message));
  }, Math.max(1000, delayMs));
  zipCleanupTimers.add(timer);
  // 任务只做清理，不应在正常停服时强行拖住 Node 进程。
  if (timer && typeof timer.unref === 'function') timer.unref();
}

async function runDirectZipJob(job) {
  if (job.cancelRequested) return;
  job.status = 'packing';
  job.updatedAt = Date.now();
  await directZipJobs.set(job.id, job);
  const abortController = new AbortController();
  let polling = false;
  const checkpoint = async () => {
    if (polling) return;
    polling = true;
    try {
      await directZipJobs.mutate(job.id, current => {
        if (!current || current.cancelRequested || current.status === 'cancelled') {
          job.cancelRequested = true; abortController.abort(); return;
        }
        Object.assign(current, job);
      });
    } catch (error) { abortController.abort(); }
    finally { polling = false; }
  };
  const checkpointTimer = setInterval(() => { void checkpoint(); }, 1000);
  const endpoint = `${getDirectZipLoopbackBaseUrl()}/api/photos/zip`;
  let response = null;

  try {
    const token = await require('../lib/iam_account_guard').issueToken({ id: job.userId }, JWT_SECRET, pool, { expiresIn: '20m' });
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-MaMage-Direct-Zip-Worker': '1',
        ...(job.unitId ? { 'X-MaMage-Unit-Id': String(job.unitId) } : {}),
      },
      body: JSON.stringify({ photoIds: job.photoIds, zipName: job.zipName, selectionRevision: job.selectionRevision }),
      timeout: 0,
      signal: abortController.signal,
    });
    if (!response.ok || !response.body || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/zip') {
      throw new Error(response.status === 409 ? 'ZIP_SELECTION_CHANGED' : 'ZIP_SOURCE_UNAVAILABLE');
    }

    job.totalBytes = Math.max(0, Number(response.headers.get('x-zip-total-bytes') || 0));
    job.objectKey = getDirectZipObjectKey(job);
    let lastProgressUpdate = 0;
    const progress = new Transform({
      transform(chunk, encoding, callback) {
        job.processedBytes += chunk.length;
        const now = Date.now();
        if (now - lastProgressUpdate >= 350) {
          lastProgressUpdate = now;
          job.updatedAt = now;
        }
        callback(null, chunk);
      },
    });
    response.body.once('error', (err) => progress.destroy(err));
    response.body.pipe(progress);
    await cosStorage.uploadStream(job.objectKey, progress, {
      contentType: 'application/zip',
      queueSize: 2,
      partSize: 8 * 1024 * 1024,
      onProgress: (event) => {
        job.uploadedBytes = Math.max(job.uploadedBytes || 0, Number(event && event.loaded) || 0);
        job.updatedAt = Date.now();
      },
      signal: abortController.signal,
    });

    if (job.cancelRequested || abortController.signal.aborted) throw new Error('DIRECT_ZIP_CANCELLED');
    job.status = 'ready';
    job.readyAt = Date.now();
    job.expiresAt = job.readyAt + DIRECT_ZIP_JOB_TTL_MS;
    job.updatedAt = job.readyAt;
    scheduleDirectZipCleanup();
  } catch (err) {
    if (response && response.body && typeof response.body.destroy === 'function') response.body.destroy();
    if (job.cancelRequested || abortController.signal.aborted) {
      job.status = 'cancelled';
      job.error = null;
      job.updatedAt = Date.now();
      job.expiresAt = job.updatedAt + 2 * 60 * 1000;
      if (job.objectKey) cosStorage.deleteObjects([job.objectKey]).catch(() => {});
      scheduleDirectZipCleanup(2 * 60 * 1000 + 1000);
      return;
    }
    job.status = 'failed';
    job.error = err && err.message ? err.message : 'ZIP_PREPARATION_FAILED';
    job.updatedAt = Date.now();
    job.expiresAt = job.updatedAt + Math.min(DIRECT_ZIP_JOB_TTL_MS, 10 * 60 * 1000);
    scheduleDirectZipCleanup(Math.min(DIRECT_ZIP_JOB_TTL_MS, 10 * 60 * 1000) + 1000);
    if (job.objectKey) {
      cosStorage.deleteObjects([job.objectKey]).catch(() => {});
    }
    console.error('[photos.zip-direct] job failed:', job.id, err && err.stack ? err.stack : err);
  } finally {
    clearInterval(checkpointTimer);
    await require('../lib/runtime_lifecycle').waitForIdle(() => !polling);
    await checkpoint();
    if (job.cancelRequested && job.objectKey) await cosStorage.deleteObjects([job.objectKey]).catch(() => {});
  }
}

async function scheduleDirectZipJobs() {
  if (distributed() || zipStopping) return;
  await cleanupDirectZipJobs();
  while (activeDirectZipJobs < DIRECT_ZIP_MAX_CONCURRENCY && directZipQueue.length) {
    const jobId = directZipQueue.shift();
    const job = await directZipJobs.get(jobId);
    if (!job || job.status !== 'queued') continue;
    activeDirectZipJobs += 1;
    runDirectZipJob(job)
      .catch((err) => {
        console.error('[photos.zip-direct] unexpected worker failure:', err && err.stack ? err.stack : err);
      })
      .finally(() => {
        activeDirectZipJobs = Math.max(0, activeDirectZipJobs - 1);
        scheduleDirectZipJobs();
      });
  }
}

async function allowAiSearchForUser(userId) {
  if (!userId) return false;
  if (distributed()) return (await sharedAiSearchRate.take(userId, AI_SEARCH_RATE_MAX, AI_SEARCH_RATE_WINDOW_MS)).allowed;
  const now = Date.now();
  const key = String(userId);
  let bucket = aiSearchRateBuckets.get(key);
  if (!bucket || now - bucket.startedAt >= AI_SEARCH_RATE_WINDOW_MS) {
    bucket = { startedAt: now, count: 0 };
  }
  bucket.count += 1;
  aiSearchRateBuckets.set(key, bucket);
  if (aiSearchRateBuckets.size > 1000) {
    for (const [id, value] of aiSearchRateBuckets) {
      if (now - value.startedAt >= AI_SEARCH_RATE_WINDOW_MS) aiSearchRateBuckets.delete(id);
    }
  }
  return bucket.count <= AI_SEARCH_RATE_MAX;
}

const missingPhotoSvg = `<svg xmlns='http://www.w3.org/2000/svg' width='300' height='200'><rect width='100%' height='100%' fill='#f3f3f3'/><text x='50%' y='50%' dominant-baseline='middle' text-anchor='middle' font-size='20' fill='#999'>占位图</text></svg>`;
const missingPhotoUrl = 'data:image/svg+xml;utf8,' + encodeURIComponent(missingPhotoSvg);

function listMediaUrl(raw, userId, photoId) {
  if (!raw) return null;
  if (skipLocalFileCheck || /^https?:\/\//i.test(raw)) return buildMediaUrl(raw, { userId, photoId });
  const file = localUploadPath(raw);
  return file && fs.existsSync(file) ? buildMediaUrl(raw, { userId, photoId }) : missingPhotoUrl;
}

function readAnalysisJson(value) {
  if (typeof value !== 'string') return value || null;
  try { return JSON.parse(value); } catch { return null; }
}

function presentListPhoto(photo, userId) {
  const resolve = raw => listMediaUrl(raw, userId, photo.id);
  const playbackUrl = resolve(photo.playbackUrl);
  return {
    ...photo,
    url: resolve(photo.url), thumbUrl: resolve(photo.thumbUrl), playbackUrl, playback_url: playbackUrl,
    tags: photosDao.readPhotoTags(photo.tags),
    description: photo.description || null,
    adjustments: parsePhotoAdjustments(photo.adjustments, photo.id),
    editRevision: editRevision(photo),
    aiStatus: photo.aiStatus || null, aiError: photo.aiError || null,
    aiStartedAt: photo.aiStartedAt || null, aiFinishedAt: photo.aiFinishedAt || null,
  };
}

async function cleanupDeletedPhotoRows(rows, context) {
  const result = await cleanupPhotoFiles(rows);
  console.info('[photos.delete.cleanup] user=%s deletedPhotoIds=%o deletedFiles=%d notFoundFiles=%d storageDeleted=%d storageErrors=%d',
    context.userId, context.photoIds, result.deletedFiles.length, result.notFoundFiles.length,
    result.storageDeleted.length, result.storageErrors.length);
}

function clampNumber(value, min, max, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizePhotoAdjustments(input) {
  if (input === null || input === undefined) return input;
  try { return photoTone.normalizePhotoAdjustments(input); } catch (_) { return undefined; }
}

function parsePhotoAdjustments(input, id) {
  return publicAdjustments(input, id);
}

function hasMeaningfulPhotoAdjustments(input) {
  const a = normalizePhotoAdjustments(input);
  return Boolean(a && !photoTone.isDefaultPhotoAdjustments(a));
}

async function getScopedPhotoSourceRow(req, id) {
  const orgId = req.user && (req.user.organization_id !== undefined && req.user.organization_id !== null)
    ? parseInt(req.user.organization_id, 10) : null;
  return photosDao.findScopedPhotoSource(pool, id, orgId);
}

function resolvePhotoSourceTargetUrl(req, row, variant = 'original') {
  const requested = String(variant || 'original').toLowerCase();
  const raw = requested === 'thumb' ? (row.thumbUrl || row.url) : (row.url || row.thumbUrl);
  if (!raw) return '';
  const built = editableSourceUrl(buildMediaUrl(raw, { userId: req.user && req.user.id, photoId: row.id }));
  return /^https?:\/\//i.test(built)
    ? built
    : `${req.protocol}://${req.get('host')}${String(built).startsWith('/') ? built : `/${built}`}`;
}

async function fetchImageBufferFromUrl(targetUrl, options = {}) {
  const maxBytes = Math.max(1024 * 1024, Number(options.maxBytes || RENDER_MAX_SOURCE_BYTES));
  const timeoutMs = Math.max(1000, Number(options.timeoutMs || RENDER_SOURCE_TIMEOUT_MS));
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(buildInternalMediaUrl(targetUrl), {
      signal: controller.signal, headers: { 'User-Agent': 'MaMage photo renderer' },
    });
    if (response.status !== 200) throw Object.assign(new Error('photo source unavailable'), { status: 502 });
    const contentType = response.headers.get('content-type') || 'image/jpeg';
    if (!contentType.toLowerCase().startsWith('image/')) throw Object.assign(new Error('photo source is not an image'), { status: 415 });
    // node-fetch decodes HTTP content encodings before delivering the image bytes.
    const length = response.headers.get('content-encoding') ? null : response.headers.get('content-length');
    const stream = boundedMediaStream(response.body, { length, maxBytes, idleTimeoutMs: timeoutMs, signal: controller.signal });
    return { buffer: await bufferStream(stream), contentType };
  } catch (error) {
    if (error.message === 'MEDIA_TOO_LARGE') throw Object.assign(new Error('photo source too large'), { status: 413 });
    if (error.status) throw error;
    throw Object.assign(new Error('photo source unavailable'), { status: 502 });
  } finally { clearTimeout(deadline); controller.abort(); }
}

function normalizeRenderFormat(input) {
  const raw = String(input || 'jpeg').trim().toLowerCase();
  if (raw === 'jpg' || raw === 'jpeg') return 'jpeg';
  if (raw === 'webp') return 'webp';
  if (raw === 'png') return 'png';
  return '';
}

function getRenderedContentType(format) {
  if (format === 'webp') return 'image/webp';
  if (format === 'png') return 'image/png';
  return 'image/jpeg';
}

// GET /api/photos - require permission and organization scope
router.get('/', requirePermission('photos.view'), async (req, res) => {
  try {
    let limit = parseInt(req.query.limit, 10);
    if (Number.isNaN(limit) || limit <= 0 || limit > 100) {
      limit = 10;
    }

    const type = req.query.type || null;
    const includeVideoAnalysis = ['1', 'true', 'yes'].includes(String(req.query.includeVideoAnalysis || '').trim().toLowerCase());
    const projectId = req.query.projectId
      ? parseInt(req.query.projectId, 10)
      : null;
    const random = req.query.random === '1' || req.query.random === 'true';
    const paged = req.query.cursor !== undefined;
    const cursor = parseRecordId(req.query.cursor);
    if (paged && (random || !parseRecordId(req.query.projectId) || req.query.cursor !== '' && !cursor)) {
      return res.status(400).json({ error: 'INVALID_MEDIA_PAGE' });
    }
    const workspace = await resolveWorkspace(req);
    const scopedProject = projectId ? await requireProjectAccess(req, projectId, 'read') : null;

    let sql = `
      SELECT
        p.id,
        p.uuid,
        p.project_id      AS projectId,
        p.timeline_section_id AS timelineSectionId,
        p.url,
        p.thumb_url       AS thumbUrl,
        p.playback_url    AS playbackUrl,
        p.title,
        p.original_filename AS originalFilename,
        p.description,
        p.description_source AS descriptionSource,
        p.tags_source AS tagsSource,
        p.adjustments,
        p.tags,
        p.ai_status       AS aiStatus,
        p.ai_score        AS aiScore,
        p.ai_quality      AS aiQuality,
        p.ai_error        AS aiError,
        p.ai_started_at   AS aiStartedAt,
        p.ai_finished_at  AS aiFinishedAt,
        ${includeVideoAnalysis ? 'pvs.analysis_json AS videoAnalysis,' : ''}
        p.type,
        p.photographer_id AS photographerId,
        u.name            AS photographerName,
        pts.name          AS timelineSectionName,
        pts.section_time  AS timelineSectionTime,
        p.created_at      AS createdAt,
        p.updated_at      AS updatedAt
      FROM photos p
      LEFT JOIN users u ON p.photographer_id = u.id
      LEFT JOIN project_timeline_sections pts ON p.timeline_section_id = pts.id
      ${includeVideoAnalysis ? 'LEFT JOIN photo_video_semantics pvs ON pvs.photo_id = p.id' : ''}
    `;
    const conds = [];
    const params = [];
    if (workspace.ownPhotosOnly) {
      conds.push('p.photographer_id = ?');
      params.push(workspace.userId);
    }

    const mediaCondition = photosDao.mediaTypeWhere(req.query.mediaType);
    if (mediaCondition) conds.push(mediaCondition);
    if (paged && cursor) { conds.push('p.id < ?'); params.push(cursor); }
    if (type) {
      conds.push('p.type = ?');
      params.push(type);
    }
    if (!Number.isNaN(projectId) && projectId) {
      conds.push('p.project_id = ?');
      params.push(projectId);
    }

    // organization scoping: only return photos for user's organization
    const orgId = req.user && (req.user.organization_id !== undefined && req.user.organization_id !== null) ? parseInt(req.user.organization_id, 10) : null;
    if (orgId === null) {
      conds.push('p.organization_id IS NULL');
    } else {
      conds.push('p.organization_id = ?');
      params.push(orgId);
    }
    if (scopedProject && scopedProject.unit_id) {
      conds.push('p.unit_id = ?');
      params.push(scopedProject.unit_id);
    } else if (scopedProject) {
      conds.push('p.unit_id IS NULL');
    } else if (workspace.enabled && workspace.unitId) {
      conds.push('p.unit_id = ?');
      params.push(workspace.unitId);
    } else if (workspace.enabled) {
      conds.push('p.unit_id IS NULL');
    }
    if (workspace.enabled && !workspace.collegeAdmin) {
      conds.push(`NOT EXISTS (
        SELECT 1 FROM projects restricted
        WHERE restricted.id = p.project_id
          AND restricted.restricted_to_user_id IS NOT NULL
          AND restricted.restricted_to_user_id <> ?)`);
      params.push(workspace.userId);
    }

    if (conds.length > 0) {
      sql += ' WHERE ' + conds.join(' AND ');
    }

    if (random) {
      sql += ' ORDER BY RAND()';
    } else {
      sql += paged ? ' ORDER BY p.id DESC' : ' ORDER BY p.created_at DESC, p.id DESC';
    }

    sql += ' LIMIT ?';
    params.push(paged ? limit + 1 : limit);

    // 缺列/新语义表未迁移时降级，不让普通素材读取直接变成 500。
    const degradedSql = sql
      .replace('p.ai_score        AS aiScore,', '')
      .replace('p.ai_quality      AS aiQuality,', '')
      .replace('pvs.analysis_json AS videoAnalysis,', '')
      .replace('LEFT JOIN photo_video_semantics pvs ON pvs.photo_id = p.id', '');
    const rows = await photosDao.queryWithDegradedFallback(pool, { sql, degradedSql, params });

    const hasMore = paged && rows.length > limit;
    const mapped = (hasMore ? rows.slice(0, limit) : rows).map(photo => ({
      ...presentListPhoto(photo, req.user?.id),
      ...(req.query.mediaType === 'video' ? { mediaType: 'video' } : {}),
      aiScore: photo.aiScore ?? null,
      aiQuality: readAnalysisJson(photo.aiQuality),
      videoAnalysis: readAnalysisJson(photo.videoAnalysis),
    }));
    const list = await attachVideoProcessingState(mapped, { db: pool });
    res.json(paged ? { list, hasMore, nextCursor: hasMore ? String(list.at(-1).id) : null } : list);
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('GET /api/photos error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 获取随机风景（scenery 项目）照片
// GET /api/photos/scenery/random?limit=4&random=1
// 说明：风景由 projects.type = 'scenery' 决定
router.get('/scenery/random', requirePermission('photos.view'), async (req, res) => {
  try {
    let limit = parseInt(req.query.limit, 10);
    if (Number.isNaN(limit) || limit <= 0 || limit > 100) {
      limit = 4;
    }
    const random = req.query.random === '1' || req.query.random === 'true' || req.query.random === undefined;

    // organization scoping: only return photos for user's organization
    const orgId = req.user && (req.user.organization_id !== undefined && req.user.organization_id !== null) ? parseInt(req.user.organization_id, 10) : null;
    const workspace = await resolveWorkspace(req);

    let sql = `
      SELECT
        p.id,
        p.uuid,
        p.project_id      AS projectId,
        p.timeline_section_id AS timelineSectionId,
        p.url,
        p.thumb_url       AS thumbUrl,
        p.playback_url    AS playbackUrl,
        p.title,
        p.original_filename AS originalFilename,
        p.description,
        p.description_source AS descriptionSource,
        p.tags_source AS tagsSource,
        p.adjustments,
        p.tags,
        p.ai_status       AS aiStatus,
        p.ai_error        AS aiError,
        p.ai_started_at   AS aiStartedAt,
        p.ai_finished_at  AS aiFinishedAt,
        p.type,
        p.photographer_id AS photographerId,
        u.name            AS photographerName,
        pts.name          AS timelineSectionName,
        pts.section_time  AS timelineSectionTime,
        p.created_at      AS createdAt,
        p.updated_at      AS updatedAt
      FROM photos p
      LEFT JOIN users u ON p.photographer_id = u.id
      INNER JOIN projects pr ON p.project_id = pr.id
      LEFT JOIN project_timeline_sections pts ON p.timeline_section_id = pts.id
      WHERE pr.type = 'scenery'
    `;

    const params = [];
    if (orgId === null) {
      sql += ' AND p.organization_id IS NULL';
    } else {
      sql += ' AND p.organization_id = ?';
      params.push(orgId);
    }
    if (workspace.enabled && workspace.unitId) {
      sql += ' AND pr.unit_id = ?';
      params.push(workspace.unitId);
    } else if (workspace.enabled) {
      sql += ' AND pr.unit_id IS NULL';
    }
    if (workspace.enabled && !workspace.collegeAdmin) {
      sql += ' AND (pr.restricted_to_user_id IS NULL OR pr.restricted_to_user_id = ?)';
      params.push(workspace.userId);
    }

    const owner = photoOwnerFilter(workspace, 'p');
    sql += owner.sql;
    params.push(...owner.params);
    if (random) {
      sql += ' ORDER BY RAND()';
    } else {
      sql += ' ORDER BY p.created_at DESC';
    }

    sql += ' LIMIT ?';
    params.push(limit);

    const rows = await photosDao.queryDynamic(pool, { sql, params });

    res.json((rows || []).map(photo => presentListPhoto(photo, req.user?.id)));
  } catch (err) {
    console.error('GET /api/photos/scenery/random error:', err && err.stack ? err.stack : err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 基于数据库的权限检查（使用 role_permissions 表）

// 智能照片检索
// GET /api/photos/search?q=xxx&page=1&pageSize=20&projectId=1&sort=relevance|newest&smart=1
router.get('/search', async (req, res) => {
  const startedAt = performance.now();
  let telemetryContext = null;
  let stream = null;
  try {
    await populateReqUserFromAuthIfPresent(req);
    const userId = req && req.user && req.user.id ? Number(req.user.id) : null;
    if (userId) {
      const ok = await hasPermissionForUserId(userId, 'photos.view');
      if (!ok) return res.status(403).json({ error: 'forbidden' });
    } else if (!isDemoRequest(req)) {
      return res.status(401).json({ error: 'Missing Authorization Bearer token' });
    }

    const mediaType = req.query.mediaType;
    if (mediaType !== undefined && !photosDao.mediaTypeWhere(mediaType)) {
      return res.status(400).json({ error: 'invalid mediaType' });
    }
    const hasProjectIdParam = req.query.projectId !== undefined && req.query.projectId !== null && String(req.query.projectId).trim() !== '';
    let projectId = null;
    if (hasProjectIdParam) {
      projectId = Number(req.query.projectId);
      if (!Number.isSafeInteger(projectId) || projectId <= 0 || Array.isArray(req.query.projectId)) {
        return res.status(400).json({ error: 'invalid projectId' });
      }
    }

    const orgId = getScopedOrgIdFromReq(req);
    const workspace = await resolveWorkspace(req);
    const hasFolderIdParam = req.query.folderId !== undefined;
    if (hasFolderIdParam && hasProjectIdParam) return res.status(400).json({ error: 'SEARCH_SCOPE_CONFLICT' });
    const searchScope = hasFolderIdParam ? await resolveFolderSearchScope(workspace, req.query.folderId)
      : !hasProjectIdParam ? resolveWorkspaceSearchScope(workspace) : null;
    const scopedProject = projectId && workspace.enabled
      ? await requireProjectAccess(req, projectId, 'read') : null;
    const faceSearchAllowed = (await require('../lib/face_access').getFacePermissions(workspace)).search;
    const smartRaw = String(req.query.smart || req.query.mode || '').trim().toLowerCase();
    const smart = smartRaw === '1' || smartRaw === 'true' || smartRaw === 'smart' || smartRaw === 'ai';
    telemetryContext = { authorized: true, demo: isDemoRequest(req), q: req.query.q, page: req.query.page,
      orgId, userId, unitId: scopedProject ? scopedProject.unit_id : workspace.unitId, projectId, smart };
    if (req.query.stream === '1') {
      stream = createPhotoSearchStream(res);
      await stream.send({ type: 'status', phase: 'starting' });
    }
    const result = await runPhotoSearch({
      mediaType,
      q: req.query.q || '',
      page: req.query.page,
      pageSize: req.query.pageSize,
      projectId,
      ...(searchScope || {}),
      ...(userId && projectId ? { readAlbumAnalysisProgress: () => readAlbumAnalysisProgress(req, projectId) } : {}),
      sort: req.query.sort,
      related: req.query.related === '1',
      orgId,
      userId,
      ownPhotosOnly: workspace.ownPhotosOnly,
      unitId: scopedProject ? scopedProject.unit_id : workspace.unitId,
      workspaceEnabled: workspace.enabled || process.env.ORGANIZATION_UNITS_ACTIVE === '1',
      collegeAdmin: workspace.collegeAdmin,
      faceSearchAllowed,
      // 公开演示口禁用付费模型，登录用户显式 smart=1 才调用；无论如何都有增强检索兜底。
      enableAi: Boolean(userId && smart && await allowAiSearchForUser(userId)),
      ...(stream ? { signal: stream.signal, onProgress: stream.send } : {}),
    });
    if (stream) {
      const { list, ...metadata } = result;
      await stream.send({ type: 'complete', data: metadata });
      stream.end();
    } else res.json(result);
    recordSearchTelemetry({ ...telemetryContext, result, durationMs: performance.now() - startedAt });
  } catch (err) {
    if (stream?.signal.aborted) return;
    if (!stream && sendWorkspaceError(res, err)) return;
    if (telemetryContext) recordSearchTelemetry({ ...telemetryContext,
      errorCode: /TIMEOUT|TIMEDOUT/.test(String(err?.code || '')) ? 'SEARCH_TIMEOUT' : 'SEARCH_FAILED',
      durationMs: performance.now() - startedAt });
    console.error('GET /api/photos/search error:', /^[A-Z0-9_]{1,40}$/.test(err?.code || '') ? err.code : 'SEARCH_FAILED');
    if (stream) {
      try {
        const status = err instanceof WorkspaceAccessError ? err.status : undefined;
        await stream.send({ type: 'error', status });
        stream.end();
      } catch { }
    } else res.status(500).json({ error: 'Internal server error' });
  } finally { stream?.dispose(); }
});

router.get('/album-transfer-targets', requirePermission('photos.view'), async (req, res) => {
  try {
    res.set('Cache-Control', 'private, no-store').json(await listPhotoTransferTargets(req));
  } catch (error) {
    if (sendWorkspaceError(res, error)) return;
    console.error('[album-transfer] list failed:', error.code || error.message);
    res.status(500).json({ error: 'ALBUM_TRANSFER_FAILED' });
  }
});

router.post('/album-transfer', requirePermission('photos.view'), async (req, res) => {
  try {
    res.json(await transferPhotos(req));
  } catch (error) {
    if (sendWorkspaceError(res, error)) return;
    console.error('[album-transfer] transfer failed:', error.code || error.message);
    res.status(500).json({ error: 'ALBUM_TRANSFER_FAILED' });
  }
});

// 照片删除
router.post('/delete', requirePermission('photos.delete'), async (req, res) => {
  let rows = [];
  let foundIds = [];
  let notFoundIds = [];
  try {
    let ids = req.body.photoIds;

    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'photoIds must be a non-empty array' });
    }

    if (ids.some(value => !['number', 'string'].includes(typeof value)
      || !/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0)) {
      return res.status(400).json({ error: 'INVALID_PHOTO_IDS' });
    }
    ids = ids.map(Number);

    ids = Array.from(new Set(ids));

    // debug log: who requested deletion and which ids
    try { console.log('[photos.delete] requested by user=%s ids=%o', req.user && req.user.id, ids); } catch (e) { }

    if (ids.length === 0) {
      return res.status(400).json({ error: 'no valid photo id' });
    }
    if (ids.length > MAX_DELETE_PHOTOS) {
      return res.status(413).json({ error: 'TOO_MANY_PHOTOS', maxPhotoIds: MAX_DELETE_PHOTOS });
    }
    await requirePhotosAccess(req, ids, 'delete');

    const orgId = req.user && (req.user.organization_id !== undefined && req.user.organization_id !== null) ? parseInt(req.user.organization_id, 10) : null;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      let selSql = 'SELECT id, project_id AS projectId, url, thumb_url AS thumbUrl, public_download_url AS publicDownloadUrl, playback_url AS playbackUrl, adjustments FROM photos WHERE id IN (?)';
      const selParams = [ids];
      if (orgId === null) {
        selSql += ' AND organization_id IS NULL';
      } else {
        selSql += ' AND organization_id = ?';
        selParams.push(orgId);
      }
      const selectedRows = await photosDao.lockRowsDynamic(conn, { sql: selSql, params: selParams });
      rows = selectedRows || [];

      if (rows.length === 0) {
        await conn.rollback();
        return res.json({ deletedIds: [], notFoundIds: ids });
      }

      // Recheck current ownership after locking, not just the earlier read.
      await requirePhotosAccess(req, ids, 'delete', conn);

      foundIds = rows.map((r) => r.id);
      notFoundIds = ids.filter((id) => !foundIds.includes(id));

      await assertNoActiveCopySource(conn, foundIds);

      await photosDao.deletePhotosByIds(conn, foundIds);

      const byProject = {};
      for (const r of rows) {
        if (!r.projectId) continue;
        byProject[r.projectId] = byProject[r.projectId] || [];
        byProject[r.projectId].push(r.id);
      }

      for (const [projIdStr, removedIds] of Object.entries(byProject)) {
        const projId = Number(projIdStr);
        const projRow = await photosDao.lockProjectPhotoIds(conn, projId);
        if (!projRow) continue;
        const arr = photosDao.parseProjectPhotoIds(projRow.photo_ids).filter((id) => !removedIds.includes(id));
        await photosDao.updateProjectPhotoIds(conn, projId, arr);
      }

      await conn.commit();
    } catch (err) {
      try { await conn.rollback(); } catch (e) { }
      throw err;
    } finally {
      try { conn.release(); } catch (e) { }
    }

    const cleanupRows = rows.slice();
    const cleanupContext = { userId: req.user && req.user.id, photoIds: foundIds.slice() };
    setImmediate(() => {
      cleanupDeletedPhotoRows(cleanupRows, cleanupContext).catch((err) => {
        console.error('[photos.delete.cleanup] failed:', err && err.stack ? err.stack : err);
      });
    });
    console.info('[photos.delete] user=%s deletedPhotoIds=%o cleanupQueued=1', req.user && req.user.id, foundIds);

    res.json({
      deletedIds: foundIds,
      notFoundIds,
      storageDeleteQueued: true,
    });
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('POST /api/photos/delete error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});


// POST /api/photos/assign-section
// 批量把照片移入/移出时间线环节。body: { photoIds: [1,2,3], timelineSectionId: 5 | null }
// timelineSectionId 为 null/空 表示移出（回落"未归类"）
router.post('/assign-section', requirePermission('photos.edit'), async (req, res) => {
  let conn;
  let committed = false;
  try {
    const submittedIds = req.body?.photoIds;
    if (!Array.isArray(submittedIds) || submittedIds.some(value => !['number', 'string'].includes(typeof value)
      || !/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0)) {
      return res.status(400).json({ error: 'INVALID_PHOTO_IDS' });
    }
    const ids = [...new Set(submittedIds.map(Number))];
    if (!ids.length) return res.status(400).json({ error: 'no valid photo id' });
    if (ids.length > 500) return res.status(413).json({ error: 'TOO_MANY_PHOTOS', maxPhotoIds: 500 });
    await requirePhotosAccess(req, ids, 'metadata');

    const rawSection = req.body ? (req.body.timelineSectionId ?? req.body.timeline_section_id ?? req.body.sectionId ?? null) : null;
    const sectionId = rawSection === null || rawSection === undefined || String(rawSection).trim() === ''
      ? null
      : Number(rawSection);
    if (sectionId !== null && (!/^\d+$/.test(String(rawSection)) || !Number.isSafeInteger(sectionId) || sectionId <= 0)) {
      return res.status(400).json({ error: 'INVALID_TIMELINE_SECTION' });
    }

    const orgId = req.user && (req.user.organization_id !== undefined && req.user.organization_id !== null) ? parseInt(req.user.organization_id, 10) : null;
    conn = await pool.getConnection();
    await conn.beginTransaction();

    let selSql = 'SELECT id, project_id AS projectId FROM photos WHERE id IN (?)';
    const selParams = [ids];
    if (orgId === null) selSql += ' AND organization_id IS NULL';
    else { selSql += ' AND organization_id = ?'; selParams.push(orgId); }
    const rows = await photosDao.lockRowsDynamic(conn, { sql: selSql, params: selParams });
    if (!rows || !rows.length) return res.status(404).json({ error: 'photos not found' });
    await requirePhotosAccess(req, ids, 'metadata', conn);

    if (sectionId !== null) {
      // 环节必须存在，且所有照片与环节属于同一项目（同 org 作用域）
      const section = await photosDao.findSectionWithProjectScope(conn, { sectionId, orgId });
      if (!section) return res.status(404).json({ error: 'Section not found' });
      const mismatched = rows.filter((r) => Number(r.projectId) !== Number(section.projectId));
      if (mismatched.length) {
        return res.status(400).json({ error: 'PHOTO_PROJECT_MISMATCH', photoIds: mismatched.map((r) => r.id) });
      }
    }

    const foundIds = rows.map((r) => r.id);
    let updSql = 'UPDATE photos SET timeline_section_id = ? WHERE id IN (?)';
    const updParams = [sectionId, foundIds];
    if (orgId === null) updSql += ' AND organization_id IS NULL';
    else { updSql += ' AND organization_id = ?'; updParams.push(orgId); }
    const result = await photosDao.executeDynamic(conn, { sql: updSql, params: updParams });
    await conn.commit();
    committed = true;

    return res.json({
      ok: true,
      updated: result.affectedRows || 0,
      timelineSectionId: sectionId,
      notFoundIds: ids.filter((id) => !foundIds.includes(id)),
    });
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('POST /api/photos/assign-section error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  } finally {
    if (conn) {
      if (!committed) await conn.rollback().catch(() => null);
      conn.release();
    }
  }
});

// POST /api/photos/group-rescue
// 合影救场：body { basePhotoId, referencePhotoIds?: [0-4张] }（参考可跨相册；无参考时自动从人脸库找替补）。
// 兼容旧版 body { photoIds: [..] }（自动选最高分为基底）。异步任务，返回 { jobId }
router.post('/group-rescue', requirePermission('photos.edit'), async (req, res) => {
  try {
    const workspace = await resolveWorkspace(req);
    if (workspace.enabled || workspace.ownPhotosOnly) {
      return res.status(403).json({ error: 'GROUP_RESCUE_UNAVAILABLE_IN_WORKSPACE' });
    }
    const body = req.body || {};
    const basePhotoId = body.basePhotoId !== undefined ? parseInt(body.basePhotoId, 10) : null;
    const referencePhotoIds = Array.isArray(body.referencePhotoIds)
      ? body.referencePhotoIds.map((v) => parseInt(v, 10)).filter((n) => Number.isFinite(n) && n > 0)
      : [];
    const legacyIds = Array.isArray(body.photoIds)
      ? body.photoIds.map((v) => parseInt(v, 10)).filter((n) => Number.isFinite(n) && n > 0)
      : [];

    let params = null;
    if (Number.isFinite(basePhotoId) && basePhotoId > 0) {
      if (referencePhotoIds.length > 4) return res.status(413).json({ error: 'TOO_MANY_REFERENCES', maxReferences: 4 });
      params = { basePhotoId, referencePhotoIds };
    } else if (legacyIds.length >= 2) {
      if (legacyIds.length > 5) return res.status(413).json({ error: 'TOO_MANY_PHOTOS', maxPhotoIds: 5 });
      params = { photoIds: legacyIds };
    } else {
      return res.status(400).json({ error: 'NEED_BASE_PHOTO' });
    }

    const orgId = req.user && (req.user.organization_id !== undefined && req.user.organization_id !== null) ? parseInt(req.user.organization_id, 10) : null;
    const jobId = require('../lib/group_rescue').startJob(params, orgId);
    return res.json({ ok: true, jobId });
  } catch (err) {
    console.error('POST /api/photos/group-rescue error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/photos/group-rescue/:jobId — 轮询任务进度
router.get('/group-rescue/:jobId', requirePermission('photos.edit'), async (req, res) => {
  if ((await resolveWorkspace(req)).ownPhotosOnly) {
    return res.status(403).json({ error: 'GROUP_RESCUE_UNAVAILABLE_IN_WORKSPACE' });
  }
  const job = require('../lib/group_rescue').getJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'JOB_NOT_FOUND' });
  return res.json(job);
});

for (const [endpoint, handler] of [['manifest', videoDownloads.manifest], ['source', videoDownloads.source], ['summary', videoDownloads.summary]]) {
  router.post(`/video-downloads/${endpoint}`, requirePermission('photos.view'), async (req, res) => {
    try { await handler(req, res); }
    catch (error) {
      if (sendWorkspaceError(res, error)) return;
      res.status(error.status || 500).json({ error: error.status ? error.message : 'VIDEO_DOWNLOAD_FAILED' });
    }
  });
}

function readZipIds(req, res) {
  try {
    return parseZipIds(req.body?.photoIds, MAX_ZIP_PHOTOS);
  } catch (error) {
    res.status(error.status).json({ error: error.message, ...(error.status === 413 ? { maxPhotoIds: MAX_ZIP_PHOTOS } : {}) });
    return null;
  }
}

router.post('/zip-ticket', requirePermission('photos.view'), async (req, res) => {
  const ids = readZipIds(req, res);
  if (!ids) return;
  try {
    await requirePhotosAccess(req, ids, 'read');
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    return res.status(500).json({ error: 'INTERNAL_ERROR' });
  }

  const now = Date.now();
  for (const [key, entry] of await zipDownloadTickets.entries()) {
    if (!entry || entry.expiresAt <= now) await zipDownloadTickets.delete(key);
  }
  const ticket = crypto.randomBytes(24).toString('base64url');
  await zipDownloadTickets.set(ticket, {
    issuedAt: now,
    expiresAt: now + ZIP_TICKET_TTL_MS,
    user: {
      id: req.user.id,
      role: req.user.role,
      organization_id: req.user.organization_id,
    },
    body: {
      photoIds: ids,
      zipName: req.body && req.body.zipName ? String(req.body.zipName) : undefined,
      videoOnly: req.body?.videoOnly === true,
    },
    unitId: downloadUnit(await resolveWorkspace(req)),
  });
  return res.json({ ticket, expiresInSeconds: Math.floor(ZIP_TICKET_TTL_MS / 1000) });
});

// 校园网 HTTP 页面可直接从对象存储下载。先在服务端流式生成临时 ZIP，再给浏览器一条短时
// 签名下载链接，避免最终下载回流经过 Mac mini 或堆积在浏览器内存。
router.post('/zip-direct', requirePermission('photos.view'), async (req, res) => {
  return directZipJobs.withLock('__create__', connection => createDirectZip(req, res, connection));
});

async function createDirectZip(req, res, lockConnection) {
  if (!canUseDirectStorage(req)) {
    return res.status(409).json({ error: 'DIRECT_STORAGE_UNAVAILABLE' });
  }
  const ids = readZipIds(req, res);
  if (!ids) return;
  let rows;
  try {
    rows = await videoDownloads.rowsFor(req, ids, false);
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'INTERNAL_ERROR' });
  }
  await cleanupDirectZipJobs();
  const workspace = await resolveWorkspace(req);
  const zipName = archiveName(rows, req.body.zipName);
  const selectionRevision = archiveRevision(rows, zipName);
  const jobs = await directZipJobs.values();
  const reusable = jobs.find(job => jobInWorkspace(job, workspace) && job.selectionRevision === selectionRevision
    && ['queued', 'packing', 'ready'].includes(job.status));
  if (reusable) {
    try {
      return res.json({ ...(await getDirectZipResponse(reusable, req)), reused: true });
    } catch (err) {
      if (sendWorkspaceError(res, err)) return;
      console.error('[photos.zip-direct] reuse response failed:', reusable.id, err && err.stack ? err.stack : err);
      return res.status(500).json({ error: 'DIRECT_ZIP_SIGN_FAILED' });
    }
  }
  const queuedCount = distributed() ? jobs.filter(job => ['queued', 'packing'].includes(job.status)).length
    : directZipQueue.length + activeDirectZipJobs;
  if (queuedCount >= 20) {
    return res.status(429).json({ error: 'DIRECT_ZIP_QUEUE_BUSY', retryAfterSeconds: 20 });
  }
  const job = {
    id: getDirectZipJobKey(),
    userId: req.user.id,
    organizationId: workspace.orgId,
    unitId: downloadUnit(workspace),
    selectionRevision,
    photoIds: ids,
    zipName,
    status: 'queued',
    totalBytes: 0,
    processedBytes: 0,
    uploadedBytes: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    readyAt: null,
    expiresAt: null,
    objectKey: null,
    error: null,
  };
  if (distributed()) {
    const connection = lockConnection;
    try {
      await connection.beginTransaction();
      await directZipJobs.set(job.id, job, { connection });
      await coordinator.enqueue('zip', job.id, { id: job.id }, { connection });
      await connection.commit();
    } catch (error) { await connection.rollback(); throw error; }
  } else {
    await directZipJobs.set(job.id, job);
    directZipQueue.push(job.id); await scheduleDirectZipJobs();
  }
  return res.status(202).json(await getDirectZipPublicState(job));
}

router.post('/zip-direct/:jobId/cancel', requirePermission('photos.view'), async (req, res) => {
  return directZipJobs.withLock(String(req.params.jobId || ''), async () => {
  const job = await directZipJobs.get(String(req.params.jobId || ''));
  if (!job) return res.status(404).json({ error: 'DIRECT_ZIP_JOB_NOT_FOUND' });
  if (!jobInWorkspace(job, await resolveWorkspace(req))) {
    return res.status(403).json({ error: 'DIRECT_ZIP_JOB_FORBIDDEN' });
  }
  const cancelled = await cancelDirectZipJob(job);
  if (cancelled) await scheduleDirectZipJobs();
  return res.json({ ...(await getDirectZipPublicState(job)), cancelled: job.status === 'cancelled' });
  });
});

// 刷新页面后由中转站自动接回当前用户的任务；任务仍在进程内，绝不因为页面刷新而重新排队。
router.get('/zip-direct', requirePermission('photos.view'), async (req, res) => {
  await cleanupDirectZipJobs();
  const workspace = await resolveWorkspace(req);
  const jobs = (await directZipJobs.values())
    .filter(job => jobInWorkspace(job, workspace) && ['queued', 'packing', 'ready'].includes(job.status))
    .sort((left, right) => Number(right.createdAt || 0) - Number(left.createdAt || 0));
  try {
    const states = await Promise.all(jobs.map(async job => {
      try {
        return { ...(await getDirectZipResponse(job, req)), fileCount: job.photoIds.length };
      } catch (error) {
        if (error instanceof WorkspaceAccessError && [403, 404].includes(error.status)) return null;
        throw error;
      }
    }));
    return res.json({ jobs: states.filter(Boolean) });
  } catch (err) {
    console.error('[photos.zip-direct] active list failed:', err && err.stack ? err.stack : err);
    return res.status(500).json({ error: 'DIRECT_ZIP_LIST_FAILED' });
  }
});

router.get('/zip-direct/:jobId', requirePermission('photos.view'), async (req, res) => {
  await cleanupDirectZipJobs();
  const job = await directZipJobs.get(String(req.params.jobId || ''));
  if (!job) return res.status(404).json({ error: 'DIRECT_ZIP_JOB_NOT_FOUND' });
  if (!jobInWorkspace(job, await resolveWorkspace(req))) {
    return res.status(403).json({ error: 'DIRECT_ZIP_JOB_FORBIDDEN' });
  }
  try {
    return res.json(await getDirectZipResponse(job, req));
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    console.error('[photos.zip-direct] sign download failed:', job.id, err && err.stack ? err.stack : err);
    return res.status(500).json({ error: 'DIRECT_ZIP_SIGN_FAILED' });
  }
});

// An authenticated client exchanges its short-lived ticket for a native download.
router.get('/zip', async (req, res, next) => {
  if (req.query?.shareCode) return res.status(403).json({ error: 'PUBLIC_BULK_DOWNLOAD_DISABLED' });
  const ticket = req.query && req.query.ticket ? String(req.query.ticket).trim() : '';
  const entry = ticket ? await zipDownloadTickets.consume(ticket) : null;
  if (!entry) return res.status(401).json({ error: 'DOWNLOAD_TICKET_REQUIRED' });
  if (entry.expiresAt <= Date.now()) return res.status(410).json({ error: 'DOWNLOAD_TICKET_EXPIRED' });
  const user = await currentMediaUser(entry.user.id, entry.issuedAt ?? entry.expiresAt - ZIP_TICKET_TTL_MS);
  if (!user || Number(user.organization_id) !== Number(entry.user.organization_id)) {
    return res.status(401).json({ error: 'DOWNLOAD_TICKET_EXPIRED' });
  }
  req.user = user;
  req.body = entry.body;
  if (entry.unitId) req.headers['x-mamage-unit-id'] = entry.unitId;
  return next();
}, requirePermission('photos.view'), handleZipRequest);

router.post('/zip', (req, res, next) => {
  if (req.body?.shareCode) return res.status(403).json({ error: 'PUBLIC_BULK_DOWNLOAD_DISABLED' });
  return requirePermission('photos.view')(req, res, next);
}, handleZipRequest);

async function handleZipRequest(req, res) {
  try {
    const ids = readZipIds(req, res);
    if (!ids) return;
    const videosOnly = req.body.videoOnly === true;
    const rows = await videoDownloads.rowsFor(req, ids, videosOnly);
    const zipName = archiveName(rows, req.body.zipName);
    if (req.body.selectionRevision && req.body.selectionRevision !== archiveRevision(rows, zipName)) {
      return res.status(409).json({ error: 'ZIP_SELECTION_CHANGED', message: '所选素材已有更新，请重新打包' });
    }
    const streamOriginals = cosStorage.isConfigured() && rows.every(row => row.key
      && (row.type === 'video' || getBakedEdit(row) || !hasMeaningfulPhotoAdjustments(parsePhotoAdjustments(row.adjustments))));
    if (videosOnly || streamOriginals) return await videoDownloads.streamRows(req, res, rows);
    if (res.destroyed) return;
    const releaseZip = videoDownloads.reserve();
    if (!releaseZip) { res.setHeader('Retry-After', '10'); return res.status(429).json({ error: 'VIDEO_DOWNLOAD_BUSY' }); }
    res.once('close', releaseZip);
    const archiver = require('archiver');

    const zipFolder = zipName.slice(0, -4);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(zipName)}"; filename*=UTF-8''${encodeURIComponent(zipName)}`);
    res.setHeader('X-Accel-Buffering', 'no');

    // Share bounded metadata/cache with the download summary; never label a partial sum as the full size.
    const metadataController = new AbortController();
    const abortMetadata = () => metadataController.abort();
    res.once('close', abortMetadata);
    try {
      if (cosStorage.isConfigured && cosStorage.isConfigured()) {
        const summary = await videoDownloads.estimateRows(rows, metadataController.signal);
        if (summary.unknownSizeCount === 0) {
          const estimate = summary.totalBytes + rows.length * 160 + 512;
          res.setHeader('X-Zip-Total-Bytes', String(estimate));
          res.setHeader('X-Zip-Sized-Files', `${rows.length}/${rows.length}`);
        }
      }
    } catch (e) {
      console.warn('[photos.zip] total size estimate failed:', e.message);
    } finally { res.removeListener('close', abortMetadata); }
    if (res.destroyed) return;

    const archive = archiver('zip', { store: true, zlib: { level: 0 } });
    const archiveController = new AbortController();
    let clientClosed = false;

    function stopArchive() {
      if (clientClosed) return;
      clientClosed = true;
      archive.unpipe(res);
      archiveController.abort();
      archive.abort();
    }
    function failArchive() {
      if (clientClosed) return;
      stopArchive();
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      for (const header of ['Content-Disposition', 'X-Zip-Total-Bytes', 'X-Zip-Sized-Files']) res.removeHeader(header);
      res.status(502).type('application/json').json({ error:'ZIP_INCOMPLETE', message:'有素材暂时无法打包，请重试。' });
    }
    res.once('close', () => { if (!res.writableFinished) stopArchive(); });
    archive.on('error', failArchive);
    archive.on('warning', failArchive);

    // pipe archive to response
    archive.pipe(res);

    // Finish only after every selected entry is queued. A saved edit must export its rendered pixels.
    try {
      for (const row of rows) {
        if (clientClosed) break;
        const baked = row.type === 'video' ? null : getBakedEdit(row);
        const source = String(baked?.url || row.url || '').trim();
        if (!source) throw new Error('ZIP_ENTRY_MISSING');
        const name = zipFolder + '/' + row.name;
        const adjustments = parsePhotoAdjustments(row.adjustments);
        const render = !baked && row.type !== 'video' && hasMeaningfulPhotoAdjustments(adjustments);
        const maxBytes = render ? ZIP_MAX_RENDER_SOURCE_BYTES : row.type === 'video' ? 100 * 1024 ** 3 : ZIP_MAX_REMOTE_BYTES;
        const input = await openZipMedia(source, { maxBytes, signal: archiveController.signal });
        if (render) {
          const rendered = await renderAdjustedPhotoBuffer(await bufferStream(input), adjustments);
          if (clientClosed) break;
          if (!rendered?.length) throw new Error('ZIP_RENDER_FAILED');
          archive.append(rendered, { name: name.replace(/\.[^/.]+$/, '.jpg'), store: true });
        } else {
          archive.append(input, { name, store: true });
          await finishedStream(input, { cleanup: true });
        }
      }
      if (!clientClosed) await archive.finalize();
    } catch { failArchive(); }
  } catch (err) {
    if (sendWorkspaceError(res, err)) return;
    if ([400, 404, 409, 413, 422].includes(err.status)) return res.status(err.status).json({ error: err.message });
    console.error('POST /api/photos/zip error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
}


// POST /api/photos/:id/rendered
// Render adjusted image bytes server-side from the original/thumbnail source.
router.post('/:id/rendered', requirePermission('photos.view'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'invalid id' });

    const row = await getScopedPhotoSourceRow(req, id);
    if (!row) return res.status(404).json({ error: 'photo not found' });

    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const variant = String(body.variant || req.query.variant || 'original').trim().toLowerCase();
    if (variant !== 'original' && variant !== 'thumb') {
      return res.status(400).json({ error: 'invalid variant' });
    }

    const format = normalizeRenderFormat(body.format || req.query.format || 'jpeg');
    if (!format) return res.status(400).json({ error: 'invalid format' });

    const defaultMaxSize = variant === 'thumb' ? 900 : 4096;
    const maxSize = clampNumber(body.maxSize || req.query.maxSize, 320, 4096, defaultMaxSize);
    const quality = clampNumber(body.quality || req.query.quality, 70, 98, format === 'webp' ? 92 : 96);
    const hasBodyAdjustments = Object.prototype.hasOwnProperty.call(body, 'adjustments');
    const rawAdjustments = hasBodyAdjustments ? body.adjustments : row.adjustments;
    let adjustments = normalizePhotoAdjustments(rawAdjustments);
    if (adjustments === undefined && rawAdjustments !== undefined && rawAdjustments !== null && rawAdjustments !== '') {
      return res.status(400).json({ error: 'invalid adjustments' });
    }
    if (!adjustments) adjustments = normalizePhotoAdjustments({});

    const baked = getBakedEdit(row);
    if (baked && photoTone.getToneAdjustmentKey(adjustments) === photoTone.getToneAdjustmentKey(row.adjustments)) {
      const key = variant === 'thumb' ? baked.thumbUrl : baked.url;
      const { buffer } = await fetchImageBufferFromUrl(resolvePhotoSourceTargetUrl(req, { ...row, url: key, thumbUrl: key }));
      res.setHeader('Content-Type', variant === 'thumb' ? 'image/webp' : 'image/jpeg');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Vary', 'Authorization');
      res.setHeader('X-MaMage-Tone-Engine', photoTone.ENGINE);
      res.setHeader('X-MaMage-Render-Variant', 'saved');
      return res.send(buffer);
    }

    const targetUrl = resolvePhotoSourceTargetUrl(req, row, variant);
    if (!targetUrl) return res.status(404).json({ error: 'photo source not found' });

    const { buffer } = await fetchImageBufferFromUrl(targetUrl, {
      timeoutMs: RENDER_SOURCE_TIMEOUT_MS,
      maxBytes: RENDER_MAX_SOURCE_BYTES,
    });
    const rendered = await renderAdjustedPhotoBuffer(buffer, adjustments, { maxSize, format, quality, fullResolution: variant === 'original' && body.fullResolution === true });

    res.setHeader('Content-Type', getRenderedContentType(format));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Authorization');
    res.setHeader('X-MaMage-Tone-Engine', adjustments.engine);
    res.setHeader('X-MaMage-Render-Variant', variant);
    return res.send(rendered);
  } catch (err) {
    const status = Number(err && err.status) || 500;
    console.error('POST /api/photos/:id/rendered error:', err && err.stack ? err.stack : err);
    return res.status(status).json({
      error: status === 500 ? 'Internal server error' : (err && err.message ? err.message : 'render failed'),
    });
  }
});


// GET /api/photos/:id/pixel-source
// Authenticated same-origin image bytes for front-end canvas analysis.
router.get('/:id/pixel-source', requirePermission('photos.view'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'invalid id' });

    const orgId = req.user && (req.user.organization_id !== undefined && req.user.organization_id !== null) ? parseInt(req.user.organization_id, 10) : null;
    let sql = 'SELECT id, url, thumb_url AS thumbUrl FROM photos WHERE id = ?';
    const params = [id];
    if (orgId === null) {
      sql += ' AND organization_id IS NULL';
    } else {
      sql += ' AND organization_id = ?';
      params.push(orgId);
    }
    sql += ' LIMIT 1';

    const rows = await photosDao.queryDynamic(pool, { sql, params });
    if (!rows || rows.length === 0) return res.status(404).json({ error: 'photo not found' });

    const row = rows[0];
    const variant = String(req.query.variant || 'thumb').toLowerCase();
    if (!['thumb', 'original', 'working'].includes(variant)) return res.status(400).json({ error: 'invalid variant' });
    if (variant === 'working') {
      const target = resolvePhotoSourceTargetUrl(req, row, 'original');
      if (!target) return res.status(404).json({ error: 'photo source not found' });
      const { buffer } = await fetchImageBufferFromUrl(target);
      const working = await renderPhotoToneWorkingCopy(buffer, clampNumber(req.query.maxSize, 320, 1600, 1280), req.query.full === '1');
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Vary', 'Authorization');
      res.setHeader('X-MaMage-Tone-Engine', photoTone.ENGINE);
      res.setHeader('X-MaMage-Source-Width', String(working.width));
      res.setHeader('X-MaMage-Source-Height', String(working.height));
      return res.send(working.buffer);
    }
    const raw = variant === 'original' ? (row.url || row.thumbUrl) : (row.thumbUrl || row.url);
    if (!raw) return res.status(404).json({ error: 'photo source not found' });

    const built = editableSourceUrl(/^https?:\/\//i.test(String(raw)) ? String(raw)
      : buildMediaUrl(raw, { userId: req.user && req.user.id, photoId: row.id }));
    const targetUrl = /^https?:\/\//i.test(built)
      ? built
      : `${req.protocol}://${req.get('host')}${String(built).startsWith('/') ? built : `/${built}`}`;
    const response = await fetch(buildInternalMediaUrl(targetUrl), {
      timeout: Math.max(1000, Number(process.env.PHOTO_PIXEL_SOURCE_TIMEOUT_MS || 15000)),
      headers: { 'User-Agent': 'MaMage pixel analyzer' },
    });

    if (!response.ok) {
      return res.status(502).json({ error: 'photo source unavailable', status: response.status });
    }

    const contentType = response.headers.get('content-type') || 'image/jpeg';
    if (!/^image\//i.test(contentType)) {
      return res.status(415).json({ error: 'photo source is not an image' });
    }

    const contentLength = response.headers.get('content-length');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, no-store');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    response.body.on('error', (err) => {
      console.error('pixel-source stream error:', err && err.message ? err.message : err);
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    response.body.pipe(res);
  } catch (err) {
    console.error('GET /api/photos/:id/pixel-source error:', err && err.stack ? err.stack : err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 内网对象存储直连：只在受控的 HTTP 校园网入口启用。公网 HTTPS 页面不能加载 HTTP
// 对象存储，继续走本站代理，避免浏览器 mixed-content 拦截。
router.get('/direct-status', requirePermission('photos.view'), (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.vary('Authorization');
  const eligible = canUseDirectStorage(req);
  return res.json({
    eligible,
    reason: eligible ? null : 'DIRECT_STORAGE_REQUIRES_INTERNAL_HTTP_ENTRY',
  });
});

router.get('/:id/direct-url', requirePermission('photos.view'), async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.vary('Authorization');
  try {
    if (!canUseDirectStorage(req)) {
      return res.status(409).json({ error: 'DIRECT_STORAGE_UNAVAILABLE' });
    }
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'invalid id' });
    const row = await getScopedPhotoSourceRow(req, id);
    if (!row) return res.status(404).json({ error: 'photo not found' });

    const variant = String(req.query.variant || 'original').trim().toLowerCase();
    if (!['original', 'thumb', 'public', 'playback'].includes(variant)) {
      return res.status(400).json({ error: 'invalid variant' });
    }
    const download = req.query.download === '1';
    const downloadVideo = download && getMediaKind(row) === 'video' && ['original', 'playback'].includes(variant);
    const preferPlayback = variant === 'playback' && row.playbackUrl && !isImageUrl(row.playbackUrl);
    const file = downloadVideo ? storedVideoFile(preferPlayback ? { ...row, url: null } : row) : null;
    if (downloadVideo && !file) return res.status(409).json({ error: 'VIDEO_SOURCE_UNAVAILABLE' });
    const displayRow = req.query.original === '1' ? row : displayPhotoRow(row);
    let raw = displayRow.url || displayRow.thumbUrl;
    if (file) raw = file.url;
    else if (variant === 'thumb') raw = displayRow.thumbUrl || displayRow.url;
    else if (variant === 'public' && !getBakedEdit(displayRow)) raw = row.publicDownloadUrl || row.url || row.thumbUrl;
    else if (variant === 'playback') raw = row.playbackUrl || row.url || row.thumbUrl;
    const key = cosStorage.keyFromUrlOrPath(raw);
    if (!key) return res.status(404).json({ error: 'photo source not found' });

    const fallbackName = file ? await videoDownloads.filename(req, id, file)
      : `${String(row.title || `photo-${id}`).replace(/[\\/:*?"<>|]/g, '_') || `photo-${id}`}${mediaFileExtension(key)}`;
    const signed = await cosStorage.signedGetUrl(key, {
      expires: /^(uploads\/units\/|uploads\/photo-edits\/)/.test(key)
        ? 60 : Math.max(60, Number(process.env.COS_SIGNED_READ_EXPIRES_SECONDS || 900)),
      downloadName: download ? fallbackName : undefined,
    });
    return res.json({
      url: signed.signedUrl,
      expiresIn: signed.expiresIn,
      variant,
    });
  } catch (err) {
    console.error('GET /api/photos/:id/direct-url error:', err && err.stack ? err.stack : err);
    return res.status(500).json({ error: 'DIRECT_STORAGE_FAILED' });
  }
});


// 获取单张照片（包含 photographerName）
// GET /api/photos/:id
router.get('/:id', requirePermission('photos.view'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'invalid id' });

    const orgId = req.user && (req.user.organization_id !== undefined && req.user.organization_id !== null) ? parseInt(req.user.organization_id, 10) : null;
    let sql = `
      SELECT
        p.id,
        p.uuid,
        p.project_id AS projectId,
        p.timeline_section_id AS timelineSectionId,
        pts.name AS timelineSectionName,
        pts.section_time AS timelineSectionTime,
        p.url,
        p.thumb_url AS thumbUrl,
        p.public_download_url AS publicDownloadUrl,
        p.playback_url AS playbackUrl,
        p.title,
        p.original_filename AS originalFilename,
        p.description,
        p.description_source AS descriptionSource,
        p.tags_source AS tagsSource,
        p.detailed_description AS detailedDescription,
        p.ocr_text AS ocrText,
        p.source_attribution AS sourceAttribution,
        p.adjustments,
        p.tags,
        p.ai_status AS aiStatus,
        p.ai_score AS aiScore,
        p.ai_quality AS aiQuality,
        p.ai_error AS aiError,
        p.ai_started_at AS aiStartedAt,
        p.ai_finished_at AS aiFinishedAt,
        pvs.analysis_json AS videoAnalysis,
        p.type,
        p.photographer_id AS photographerId,
        u.name AS photographerName,
        p.created_at AS createdAt,
        p.updated_at AS updatedAt
      FROM photos p
      LEFT JOIN users u ON p.photographer_id = u.id
      LEFT JOIN project_timeline_sections pts ON p.timeline_section_id = pts.id
      LEFT JOIN photo_video_semantics pvs ON pvs.photo_id = p.id
      WHERE p.id = ?`;

    // apply organization scoping for single photo
    const params = [id];
    if (orgId === null) {
      sql += ' AND p.organization_id IS NULL';
    } else {
      sql += ' AND p.organization_id = ?';
      params.push(orgId);
    }
    sql += ' LIMIT 1';

    const rows = await photosDao.queryDynamic(pool, { sql, params });
    if (!rows || rows.length === 0) return res.status(404).json({ error: 'photo not found' });

    const p = rows[0];

    function resolveUrl(raw) {
      if (!raw) return null;
      return buildMediaUrl(raw, { userId: req.user && req.user.id, photoId: p.id });
    }

    let sourceAttribution = null;
    try { sourceAttribution = typeof p.sourceAttribution === 'string' ? JSON.parse(p.sourceAttribution) : (p.sourceAttribution || null); }
    catch (_) { sourceAttribution = null; }
    if (sourceAttribution?.type === 'external_import' && sourceAttribution.sourceAlbumUrl) {
      try {
        await requireProjectAccess(req, p.projectId, 'metadata');
        if (Object.hasOwn(sourceAttribution, 'sourceUnitId')) {
          if (!sourceAttribution.sourceProjectId) throw new Error('SOURCE_ALBUM_UNKNOWN');
          if (Number(sourceAttribution.sourceProjectId) !== Number(p.projectId)) {
            await requireProjectAccess(req, sourceAttribution.sourceProjectId, 'metadata');
          }
        }
        if (!await hasPermissionForUserId(req.user.id, 'projects.update')) throw new Error('NOT_EDITOR');
      }
      catch (_) {
        sourceAttribution = { ...sourceAttribution };
        delete sourceAttribution.sourceAlbumUrl;
      }
    }

    let canEdit = false;
    try { await requirePhotoAccess(req, id, 'metadata'); canEdit = true; }
    catch (error) { if (!(error instanceof WorkspaceAccessError)) throw error; }

    const playbackUrl = resolveUrl(p.playbackUrl);
    const response = {
      id: p.id,
      canEdit,
      uuid: p.uuid,
      projectId: p.projectId,
      timelineSectionId: p.timelineSectionId || null,
      timelineSectionName: p.timelineSectionName || null,
      timelineSectionTime: p.timelineSectionTime || null,
      url: resolveUrl(p.url),
      thumbUrl: resolveUrl(p.thumbUrl),
      publicDownloadUrl: resolveUrl(p.publicDownloadUrl),
      playbackUrl,
      playback_url: playbackUrl,
      title: p.title,
      originalFilename: p.originalFilename || null,
      description: p.description || null,
      descriptionSource: p.descriptionSource || null,
      tagsSource: p.tagsSource || null,
      detailedDescription: p.detailedDescription || null,
      ocrText: p.ocrText || null,
      personObservationsEnabled: process.env.PHOTO_PERSON_OBSERVATIONS_ENABLED === '1',
      sourceAttribution,
      adjustments: parsePhotoAdjustments(p.adjustments, p.id),
      editRevision: editRevision(p),
      tags: photosDao.readPhotoTags(p.tags),
      aiStatus: p.aiStatus || null,
      aiScore: p.aiScore !== undefined && p.aiScore !== null ? p.aiScore : null,
      aiQuality: readAnalysisJson(p.aiQuality),
      aiError: p.aiError || null,
      aiStartedAt: p.aiStartedAt || null,
      aiFinishedAt: p.aiFinishedAt || null,
      videoAnalysis: readAnalysisJson(p.videoAnalysis),
      type: p.type,
      photographerId: p.photographerId || null,
      photographerName: p.photographerName || null,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt
    };
    const [result] = await attachVideoProcessingState([response], { db: pool });
    res.json(result);
  } catch (err) {
    console.error('GET /api/photos/:id error:', err && err.stack ? err.stack : err);
    res.status(500).json({ error: 'Internal server error' });
  }
});


// 更新单张照片的 description 与 tags
// PATCH /api/photos/:id
router.patch('/:id', requirePermission('photos.edit'), async (req, res) => {
  let prepared, committed = false;
  try {
    const id = Number(req.params.id);
    if (!/^\d+$/.test(String(req.params.id)) || !Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'invalid id' });

    const { description, tags, adjustments } = req.body || {};

    const updates = [];
    const params = [];

    if (typeof description !== 'undefined') {
      updates.push('description = ?');
      updates.push("description_source = 'editor'");
      params.push(description === null ? null : String(description));
    }

    if (typeof tags !== 'undefined') {
      if (tags !== null && !Array.isArray(tags) && typeof tags !== 'string') {
        return res.status(400).json({ error: 'tags must be a list, string or null' });
      }
      const values = typeof tags === 'string' ? photosDao.readPhotoTags(tags) ?? (tags.trim() ? [tags] : []) : tags;
      updates.push('tags = ?', "tags_source = 'editor'");
      params.push(values === null ? null : JSON.stringify(values));
    }

    const recommend = req.body?.recommend;
    if (recommend !== undefined && (recommend !== true || tags !== undefined)) {
      return res.status(400).json({ error: 'recommend must be true and used without tags' });
    }

    if (typeof adjustments !== 'undefined') {
      const normalizedAdjustments = normalizePhotoAdjustments(adjustments);
      if (adjustments !== null && !normalizedAdjustments) {
        return res.status(400).json({ error: 'invalid adjustments' });
      }
      const row = await getScopedPhotoSourceRow(req, id);
      if (!row) return res.status(404).json({ error: 'photo not found' });
      prepared = await preparePhotoEdit({ row, adjustments: normalizedAdjustments || {}, baseRevision: req.body.baseEditRevision,
        storage: cosStorage, loadOriginal: async source => (await fetchImageBufferFromUrl(resolvePhotoSourceTargetUrl(req, source))).buffer });
      updates.push('adjustments = ?');
      params.push(JSON.stringify(prepared.saved));
    }

    if (!recommend && updates.length === 0) return res.status(400).json({ error: 'nothing to update' });

    // enforce organization scoping: ensure photo belongs to user's organization
    const orgId = req.user && (req.user.organization_id !== undefined && req.user.organization_id !== null) ? parseInt(req.user.organization_id, 10) : null;
    let ownershipSql = 'SELECT id, url, adjustments, tags FROM photos WHERE id = ?';
    const ownershipParams = [id];
    if (orgId === null) {
      ownershipSql += ' AND organization_id IS NULL';
    } else {
      ownershipSql += ' AND organization_id = ?';
      ownershipParams.push(orgId);
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const ownRows = await photosDao.lockOwnershipRow(conn, { sql: ownershipSql, params: ownershipParams });
      if (!ownRows || ownRows.length === 0) {
        throw Object.assign(new Error('photo not found'), { status: 404 });
      }
      await requirePhotoAccess(req, id, 'metadata', conn);
      prepared?.assertCurrent(ownRows[0]);
      if (recommend) {
        const stored = ownRows[0].tags;
        const current = photosDao.readPhotoTags(stored) ?? (stored == null ? [] : [stored]);
        updates.push('tags = ?', "tags_source = 'editor'");
        params.push(JSON.stringify(current.includes('推荐') ? current : [...current, '推荐']));
      }
      await photosDao.updateDynamic(conn, {
        sql: `UPDATE photos SET ${updates.join(', ')} WHERE id = ?`, params: [...params, id],
      });
      await conn.commit();
      committed = true;
    } catch (error) {
      await conn.rollback().catch(() => null);
      throw error;
    } finally { conn.release(); }
    if (prepared) await prepared.committed().catch(error => console.warn('[photo-edit] retired artifact cleanup failed', id, error.name));

    const updatedRow = await photosDao.findPhotoDetail(pool, id);
    const rows = updatedRow ? [updatedRow] : [];
    if (!rows || rows.length === 0) return res.status(404).json({ error: 'photo not found' });

    const p = rows[0];
    res.json({
      id: p.id,
      projectId: p.projectId || null,
      timelineSectionId: p.timelineSectionId || null,
      timelineSectionName: p.timelineSectionName || null,
      timelineSectionTime: p.timelineSectionTime || null,
      url: buildMediaUrl(p.url, { userId: req.user.id, photoId: p.id }),
      thumbUrl: buildMediaUrl(p.thumbUrl, { userId: req.user.id, photoId: p.id }),
      publicDownloadUrl: p.publicDownloadUrl ? buildMediaUrl(p.publicDownloadUrl, { userId: req.user.id, photoId: p.id }) : null,
      playbackUrl: p.playbackUrl ? buildMediaUrl(p.playbackUrl, { userId: req.user.id, photoId: p.id }) : null,
      playback_url: p.playbackUrl ? buildMediaUrl(p.playbackUrl, { userId: req.user.id, photoId: p.id }) : null,
      title: p.title,
      originalFilename: p.originalFilename || null,
      description: p.description,
      descriptionSource: p.descriptionSource || null,
      tagsSource: p.tagsSource || null,
      adjustments: parsePhotoAdjustments(p.adjustments, p.id),
      editRevision: editRevision(p),
      tags: photosDao.readPhotoTags(p.tags),
      aiStatus: p.aiStatus || null,
      aiError: p.aiError || null,
      aiStartedAt: p.aiStartedAt || null,
      aiFinishedAt: p.aiFinishedAt || null
    });
  } catch (err) {
    if (prepared && !committed) await prepared.abort().catch(error => console.warn('[photo-edit] aborted artifact cleanup failed', req.params.id, error.name));
    if (sendWorkspaceError(res, err)) return;
    if (err.status >= 400 && err.status < 600) return res.status(err.status).json({ error: err.message });
    console.error('PATCH /api/photos/:id error:', err && err.stack ? err.stack : err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
coordinator.register('zip', 'zip', async ({ id }) => {
  const job = await directZipJobs.get(id);
  if (job && ['queued', 'packing'].includes(job.status)) await runDirectZipJob(job);
});
router.recoverSharedJobs = async () => {
  await cleanupDirectZipJobs();
  for (const job of await directZipJobs.values()) {
    if (['queued', 'packing'].includes(job.status)) await coordinator.enqueue('zip', job.id, { id: job.id });
  }
  if (!sharedZipCleanupTimer) {
    sharedZipCleanupTimer = setInterval(() => { void cleanupDirectZipJobs().catch(error => console.warn('[zip-cleanup]', error.message)); }, 60000);
    sharedZipCleanupTimer.unref();
  }
};
router.stopBackgroundTasks = async () => {
  zipStopping = true;
  clearInterval(sharedZipCleanupTimer);
  for (const timer of zipCleanupTimers) clearTimeout(timer);
  zipCleanupTimers.clear();
  await require('../lib/runtime_lifecycle').waitForIdle(() => activeDirectZipJobs === 0);
};
