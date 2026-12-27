const { mapConcurrent } = require('../lib/editor_shared/mapConcurrent.mjs');
const { trackClips, timelineDuration, renderLimitMessage } = require('../lib/editor_shared/videoTimeline.mjs');
const { createEditorDocument, validCreationKey } = require('../lib/queries/editor_creation');
const { findRequestUser } = require('../lib/queries/users');
const { readJsonColumn } = require('../lib/json_column');
const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const videoDao = require('../lib/queries/video_projects');
const { renderSourceAssetId, videoCutFingerprint } = require('../lib/editor_shared/videoCut.mjs');
const { publicationFingerprint, publicationId, publicationRevisionSelection, snapshotPublications } = require('../lib/video_publications');
const { isDeepStrictEqual } = require('node:util');
const { pool } = require('../db');
const { withTransaction } = require('../lib/db_transaction');
const { buildVideoRenderUrl } = require('../lib/media_access');
const { workspacePermission } = require('../lib/access_policy');
const { requirePermission } = require('../lib/permissions');
const { workspaceUnitScope, resolveWorkspace, requirePhotosAccess, sendWorkspaceError } = require('../lib/workspace_access');
const { probeVideo, renderProject, normalizeProjectClips } = require('../lib/video_render');
const { analyzeVideo } = require('../lib/video_analysis');
const videoStorage = require('../lib/video_editor_storage');
const cosStorage = require('../lib/cos_storage');
const { getMaxVideoUploadBytes, getMaxVideoApiFallbackBytes } = require('../config/video_upload_limits');

const router = express.Router();
router.use(require('./video_publications'));
const assetUploadDir = videoStorage.getUploadTempDir();
const MAX_VIDEO_UPLOAD_BYTES = getMaxVideoUploadBytes();
const MAX_VIDEO_API_FALLBACK_BYTES = getMaxVideoApiFallbackBytes();
const DIRECT_ASSET_UPLOAD_TTL_MS = Math.max(10 * 60 * 1000, Number(process.env.VIDEO_DIRECT_UPLOAD_TTL_MINUTES || 30) * 60 * 1000);
const DIRECT_ASSET_UPLOAD_EXPIRES_SECONDS = Math.max(60, Number(process.env.COS_SIGNED_UPLOAD_EXPIRES_SECONDS || 900));
const DIRECT_ASSET_UPLOAD_MAX_EXPIRES_SECONDS = Math.max(
  DIRECT_ASSET_UPLOAD_EXPIRES_SECONDS,
  Number(process.env.VIDEO_DIRECT_UPLOAD_MAX_EXPIRES_SECONDS || 48 * 60 * 60)
);
const DIRECT_ASSET_UPLOAD_ESTIMATED_BYTES_PER_SECOND = Math.max(
  128 * 1024,
  Number(process.env.VIDEO_DIRECT_UPLOAD_ESTIMATED_BYTES_PER_SECOND || 768 * 1024)
);
const DIRECT_ASSET_UPLOAD_FINISHING_BUFFER_SECONDS = 10 * 60;
const { createSharedStore } = require('../lib/shared_runtime_state');
const { coordinator, distributed } = require('../lib/distributed_runtime');
const directAssetUploads = createSharedStore('editor-upload');
let directAssetCleanupTimer = null;

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, assetUploadDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 12) || '.mp4';
      cb(null, `${Date.now()}-${crypto.randomUUID()}${ext}`);
    },
  }),
  // 该接口会先写入 Mac Mini 临时目录，只作为小文件兼容兜底。
  limits: { fileSize: MAX_VIDEO_API_FALLBACK_BYTES },
  fileFilter: (_req, file, cb) => {
    const accepted = String(file.mimetype || '').startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv|avi|ogv|ogg)$/i.test(file.originalname || '');
    cb(accepted ? null : new Error('仅支持视频文件'), accepted);
  },
});

const activeRenders = new Map();
const renderQueue = [];
let runningRenderCount = 0;
let resettingRenderQueue = false;
let backgroundStopping = false;
const renderConcurrency = Math.max(1, Math.min(4, Number(process.env.VIDEO_RENDER_CONCURRENCY) || 1));
const projectDuration = project => timelineDuration(normalizeProjectClips(project));

function normalizeVideoMime(value, filename) {
  const mime = String(value || '').trim().toLowerCase();
  if (mime.startsWith('video/')) return mime;
  const ext = path.extname(String(filename || '')).toLowerCase();
  const known = {
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
    '.ogv': 'video/ogg', '.ogg': 'video/ogg', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  };
  return known[ext] || '';
}

function normalizeDirectAssetMetadata(body = {}) {
  const name = String(body.fileName || body.name || '视频').trim().slice(0, 255) || '视频';
  const size = Number(body.fileSize || body.size);
  const mimeType = normalizeVideoMime(body.mimeType || body.type, name);
  if (!Number.isFinite(size) || size <= 0) {
    const error = new Error('INVALID_FILE_SIZE');
    error.status = 400;
    throw error;
  }
  if (size > MAX_VIDEO_UPLOAD_BYTES) {
    const error = new Error('VIDEO_FILE_TOO_LARGE');
    error.status = 413;
    error.maxFileBytes = MAX_VIDEO_UPLOAD_BYTES;
    throw error;
  }
  if (!mimeType) {
    const error = new Error('UNSUPPORTED_VIDEO_TYPE');
    error.status = 415;
    throw error;
  }
  const number = (value, min, max) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : min;
  };
  return {
    name,
    size: Math.floor(size),
    mimeType,
    duration: number(body.duration, 0, 4 * 60 * 60),
    width: Math.floor(number(body.width, 0, 16384)),
    height: Math.floor(number(body.height, 0, 16384)),
    hasAudio: Boolean(body.hasAudio),
  };
}

function directAssetUploadExpiresSeconds(size) {
  // Give large files enough time on a modest campus/public connection. The signed
  // form is still restricted to one object key and its declared max size.
  const estimatedSeconds = Math.ceil(Number(size || 0) / DIRECT_ASSET_UPLOAD_ESTIMATED_BYTES_PER_SECOND)
    + DIRECT_ASSET_UPLOAD_FINISHING_BUFFER_SECONDS;
  return Math.min(
    DIRECT_ASSET_UPLOAD_MAX_EXPIRES_SECONDS,
    Math.max(DIRECT_ASSET_UPLOAD_EXPIRES_SECONDS, estimatedSeconds)
  );
}

function scheduleDirectAssetCleanup() {
  if (directAssetCleanupTimer) return;
  directAssetCleanupTimer = setTimeout(async () => {
    directAssetCleanupTimer = null;
    const now = Date.now();
    try {
      const expired = (await directAssetUploads.values()).filter(session => session.expiresAt <= now);
      for (const session of expired) await directAssetUploads.withLock(session.id, async () => {
        const committed = await videoDao.findCommittedAssetByPath(pool, { storagePath: session.key });
        if (!committed) await cosStorage.deleteObjects([session.key]);
        await directAssetUploads.delete(session.id);
      });
    } catch (error) { console.warn('[asset-cleanup]', error.message); }
    if (!backgroundStopping) scheduleDirectAssetCleanup();
  }, Math.min(DIRECT_ASSET_UPLOAD_TTL_MS, 5 * 60 * 1000));
  if (typeof directAssetCleanupTimer.unref === 'function') directAssetCleanupTimer.unref();
}

async function getDirectAssetSession(req, sessionId) {
  const session = await directAssetUploads.get(String(sessionId || ''));
  if (!session || session.userId !== req.user.id || session.expiresAt <= Date.now()) return null;
  return session;
}

async function createAssetRecord({ user, unitId, metadata, key, db = pool }) {
  return videoDao.insertAssetAndRead(db, { userId: user.id, orgId: user.organization_id, unitId, metadata, key });
}
const assetDto = (row) => ({
  id: String(row.id), assetId: String(row.id), name: row.name, url: videoStorage.mediaProxyUrl(row.storage_path) || row.public_url,
  type: row.mime_type, size: Number(row.file_size) || 0, duration: Number(row.duration_seconds) || 0,
  width: Number(row.width) || 0, height: Number(row.height) || 0, hasAudio: Boolean(row.has_audio),
  analysis: readJsonColumn(row.analysis_json, null), createdAt: row.created_at,
});
const projectDto = (row, detail = false) => ({
  id: String(row.id), name: row.name, aspectRatio: row.aspect_ratio, duration: Number(row.duration_seconds) || 0,
  version: Number(row.version) || 1, createdAt: row.created_at, updatedAt: row.updated_at,
  ...(detail ? { project: readJsonColumn(row.project_json, {}) } : {}),
});
const renderDto = (row, outputUrl = null) => ({
  id: String(row.id), projectId: String(row.project_id), status: row.status, progress: Number(row.progress) || 0,
  stage: row.stage, outputUrl,
  error: row.error_text, options: readJsonColumn(row.render_options, {}),
  createdAt: row.created_at, startedAt: row.started_at, finishedAt: row.finished_at,
});

function galleryVideoPaths(photo) {
  return {
    storage_path: photo?.url || photo?.playback_url,
    usesPlaybackProxy: !photo?.url,
    playbackPath: photo?.url && photo.playback_url !== photo.url ? photo.playback_url : null,
  };
}

function isMissingVideoObject(error) {
  return error?.name === 'NoSuchKey' || error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404;
}

async function probeAssetAudio(asset, timeout) {
  const input = await videoStorage.analysisInput(asset, { expires: 60 });
  const metadata = await probeVideo(input, { timeout });
  if (!metadata.width || !metadata.height) throw new Error('VIDEO_TRACK_UNVERIFIED');
  return metadata.hasAudio;
}

async function probeGalleryAudio(asset) {
  if (!asset.playbackPath) return probeAssetAudio(asset, 8000);
  try {
    return await probeAssetAudio(asset, 4000);
  } catch (error) {
    // Only inspect the proxy when the original is confirmed missing, just like export.
    if (path.isAbsolute(asset.storage_path) && fs.existsSync(asset.storage_path)) throw error;
    let missing = isMissingVideoObject(error);
    if (!missing) {
      try {
        await cosStorage.headObject(asset.storage_path, { signal: AbortSignal.timeout(1200) });
      } catch (headError) {
        missing = isMissingVideoObject(headError);
      }
    }
    if (!missing) throw error;
    return probeAssetAudio({ ...asset, storage_path: asset.playbackPath }, 4000);
  }
}

router.get('/assets', requirePermission('ai.generate'), async (req, res) => {
  try {
    const workspace = await resolveWorkspace(req);
    const scope = workspaceUnitScope(workspace);
    const { probeAudioFor, probeGalleryAudioFor } = req.query;
    if (probeAudioFor !== undefined || probeGalleryAudioFor !== undefined) {
      const gallery = probeGalleryAudioFor !== undefined;
      const id = gallery ? probeGalleryAudioFor : probeAudioFor;
      if (typeof id !== 'string' || !/^\d{1,20}$/.test(id) ||
        (gallery && (probeAudioFor !== undefined || !Number.isSafeInteger(Number(id)) || Number(id) < 1))) {
        return res.status(400).json({ error: 'INVALID_VIDEO_ASSET_ID' });
      }
      let asset;
      if (gallery) {
        const photoIds = [Number(id)];
        await requirePhotosAccess(req, photoIds, 'read');
        const [photo] = await videoDao.findProductionVideoSources(pool, { photoIds, orgId: workspace.orgId });
        asset = { id, ...galleryVideoPaths(photo) };
      } else {
        asset = await videoDao.findAsset(pool, { id, userId: req.user.id, scope });
      }
      if (!asset?.storage_path) return res.status(404).json({ error: 'VIDEO_ASSET_NOT_FOUND' });
      try {
        const hasAudio = gallery ? await probeGalleryAudio(asset) : await probeAssetAudio(asset, 8000);
        return res.json({ hasAudio });
      } catch {
        // A failed or timed-out probe is not evidence that the file is silent.
      }
      return res.status(422).json({ error: 'VIDEO_AUDIO_UNVERIFIED', message: '暂时无法确认此素材的音轨，请稍后重试' });
    }
    const rows = await videoDao.listAssets(pool, { userId: req.user.id, scope, limit: 300 });
    res.json({ assets: rows.map(assetDto) });
  } catch (err) { if (!sendWorkspaceError(res, err)) throw err; }
});

router.post('/assets', requirePermission('ai.generate'), async (req, res) => {
  let workspace;
  try { workspace = await resolveWorkspace(req); }
  catch (err) { if (sendWorkspaceError(res, err)) return; throw err; }
  if (workspace.enabled && !workspace.unitId) return res.status(403).json({ error: 'ACTIVE_UNIT_REQUIRED' });
  const contentLength = Number(req.headers && req.headers['content-length']);
  if (Number.isFinite(contentLength)
    && contentLength > MAX_VIDEO_API_FALLBACK_BYTES + 32 * 1024 * 1024) {
    return res.status(413).json({
      error: 'VIDEO_UPLOAD_FAILED',
      message: '超过 5GB 的视频必须直传对象存储',
      maxFileBytes: MAX_VIDEO_API_FALLBACK_BYTES,
      directUploadRequiredAboveBytes: MAX_VIDEO_API_FALLBACK_BYTES,
    });
  }
  upload.single('file')(req, res, async (uploadError) => {
    if (uploadError) {
      const status = uploadError && uploadError.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return res.status(status).json({
        error: 'VIDEO_UPLOAD_FAILED',
        message: uploadError.message,
        maxFileBytes: MAX_VIDEO_API_FALLBACK_BYTES,
        directUploadRequiredAboveBytes: MAX_VIDEO_API_FALLBACK_BYTES,
      });
    }
    if (!req.file) return res.status(400).json({ error: 'VIDEO_REQUIRED', message: '请选择视频文件' });
    try {
      const metadata = await probeVideo(req.file.path);
      if (!metadata.duration || !metadata.width || !metadata.height) throw new Error('无法识别视频轨道');
      const stored = await videoStorage.uploadAsset(req.file.path, {
        orgId: req.user.organization_id,
        userId: req.user.id,
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
      });
      try {
        const asset = await createAssetRecord({
          user: req.user,
          unitId: workspace.enabled ? workspace.unitId : null,
          key: stored.key,
          metadata: {
            name: String(req.file.originalname || '视频').slice(0, 255),
            size: req.file.size || 0,
            mimeType: normalizeVideoMime(req.file.mimetype, req.file.originalname) || req.file.mimetype || 'video/mp4',
            duration: metadata.duration,
            width: metadata.width,
            height: metadata.height,
            hasAudio: metadata.hasAudio,
          },
        });
        res.status(201).json({ asset: assetDto(asset) });
      } catch (dbError) {
        await videoStorage.deleteObject(stored.key).catch(() => null);
        throw dbError;
      }
    } catch (error) {
      const status = error.status || (error.code === 'VIDEO_STORAGE_NOT_CONFIGURED' ? 503 : 400);
      res.status(status).json({ error: error.code || 'INVALID_VIDEO', message: error.message || '无法读取视频' });
    } finally {
      if (req.file && req.file.path) fs.unlink(req.file.path, () => {});
    }
  });
});

// 浏览器只得到一次性 S3 POST 表单；对象存储密钥始终留在服务端。
// 失败时前端会降级到上面的 /assets 接口，兼容对象存储 CORS 不可用的网络环境。
router.post('/assets/direct/init', requirePermission('ai.generate'), async (req, res) => {
  try {
    const workspace = await resolveWorkspace(req);
    if (workspace.enabled && !workspace.unitId) return res.status(403).json({ error: 'ACTIVE_UNIT_REQUIRED' });
    videoStorage.assertObjectStorage();
    const metadata = normalizeDirectAssetMetadata(req.body || {});
    const expiresIn = directAssetUploadExpiresSeconds(metadata.size);
    const key = videoStorage.assetObjectKey({
      orgId: req.user.organization_id,
      userId: req.user.id,
      originalName: metadata.name,
      mimeType: metadata.mimeType,
    });
    const post = await cosStorage.signedPost(key, {
      expires: expiresIn,
      contentType: metadata.mimeType,
      cacheControl: 'private, max-age=0, no-store',
      maxBytes: metadata.size,
    });
    const id = crypto.randomUUID();
    await directAssetUploads.set(id, {
      id,
      userId: req.user.id,
      unitId: workspace.enabled ? workspace.unitId : null,
      key,
      metadata,
      expiresAt: Date.now() + Math.max(
        DIRECT_ASSET_UPLOAD_TTL_MS,
        (expiresIn + DIRECT_ASSET_UPLOAD_FINISHING_BUFFER_SECONDS) * 1000
      ),
    });
    scheduleDirectAssetCleanup();
    return res.json({
      uploadMode: 'direct-post',
      sessionId: id,
      expiresIn,
      maxFileBytes: MAX_VIDEO_UPLOAD_BYTES,
      upload: { uploadUrl: post.postUrl, formFields: post.fields },
    });
  } catch (error) {
    if (sendWorkspaceError(res, error)) return;
    return res.status(error.status || (error.code === 'VIDEO_STORAGE_NOT_CONFIGURED' ? 503 : 500)).json({
      error: error.code || error.message || 'DIRECT_VIDEO_INIT_FAILED',
      maxFileBytes: error.maxFileBytes,
    });
  }
});

router.post('/assets/direct/complete', requirePermission('ai.generate'), async (req, res) => {
  return directAssetUploads.withLock(String(req.body?.sessionId || ''), connection => completeDirectAsset(req, res, connection));
});

async function completeDirectAsset(req, res, connection) {
  let session = null;
  try {
    session = await getDirectAssetSession(req, req.body && req.body.sessionId);
    if (!session) return res.status(404).json({ error: 'DIRECT_VIDEO_SESSION_NOT_FOUND' });
    const workspace = await resolveWorkspace(req);
    if (workspace.enabled && workspace.unitId !== session.unitId) {
      return res.status(403).json({ error: 'VIDEO_ASSET_UNIT_CHANGED' });
    }
    const existing = await videoDao.findAssetByPath(pool, { storagePath: session.key, userId: req.user.id });
    if (existing) return res.status(201).json({ asset: { ...assetDto(existing), hasAudio: null } });
    const head = await cosStorage.headObject(session.key);
    if (!head || Number(head.ContentLength) !== Number(session.metadata.size)) {
      const error = new Error('DIRECT_VIDEO_SIZE_MISMATCH');
      error.status = 400;
      throw error;
    }
    const asset = await createAssetRecord({ user: req.user, unitId: session.unitId, metadata: session.metadata, key: session.key, db: connection || pool });
    session.committed = true;
    await directAssetUploads.set(session.id, session);
    return res.status(201).json({ asset: { ...assetDto(asset), hasAudio: null } });
  } catch (error) {
    if (sendWorkspaceError(res, error)) return;
    return res.status(error.status || 500).json({ error: error.code || error.message || 'DIRECT_VIDEO_COMPLETE_FAILED' });
  }
}

router.post('/assets/direct/abort', requirePermission('ai.generate'), async (req, res) => {
  return directAssetUploads.withLock(String(req.body?.sessionId || ''), async () => {
  const session = await getDirectAssetSession(req, req.body && req.body.sessionId);
  if (!session) return res.json({ ok: true });
  const committed = await videoDao.findCommittedAssetByPath(pool, { storagePath: session.key, userId: req.user.id });
  if (committed) return res.json({ ok: true, committed: true });
  await directAssetUploads.delete(session.id);
  await cosStorage.deleteObjects([session.key]).catch(() => null);
  return res.json({ ok: true });
  });
});

router.post('/assets/:assetId/analyze', requirePermission('ai.generate'), async (req, res) => {
  const scope = workspaceUnitScope(await resolveWorkspace(req));
  const assetRow = await videoDao.findAsset(pool, { id: req.params.assetId, userId: req.user.id, scope });
  if (!assetRow) return res.status(404).json({ error: 'VIDEO_ASSET_NOT_FOUND' });
  let workDir = null;
  try {
    let input = await videoStorage.analysisInput(assetRow);
    let metadata;
    try {
      metadata = await probeVideo(input);
    } catch (probeError) {
      // Legacy/non-faststart assets may not be seekable over the storage gateway.
      // Materialize only those exceptional files and clean them immediately after.
      workDir = await videoStorage.createJobWorkDir(`analyze-${assetRow.id}`);
      input = await videoStorage.materializeAsset(assetRow, workDir);
      metadata = await probeVideo(input);
    }
    if (!metadata.duration || !metadata.width || !metadata.height) throw new Error('无法识别视频轨道');
    await videoDao.setAssetProbe(pool, { id: assetRow.id, userId: req.user.id, metadata });
    const analysis = await analyzeVideo(input, metadata.duration, {
      workDir, hasAudio: metadata.hasAudio,
      onProgress: ({ phase, completed, total }) => {
        if (phase === 'visual') console.log(`[video-projects] asset ${assetRow.id} temporal segment ${completed + 1}/${total}`);
      },
    });
    await videoDao.setAssetAnalysis(pool, { id: assetRow.id, userId: req.user.id, analysis });
    res.json({ analysis });
  } catch (error) {
    res.status(500).json({ error: 'VIDEO_ANALYSIS_FAILED', message: error.message || '视频分析失败' });
  } finally {
    await videoStorage.removeWorkDir(workDir).catch(() => null);
  }
});

async function projectAccess(req) {
  const { orgId, unitId } = await resolveWorkspace(req);
  return { userId: req.user.id, orgId: orgId ?? null, unitId: unitId ?? null };
}

router.get('/', requirePermission('ai.generate'), async (req, res) => {
  try {
    const rows = await videoDao.listProjects(pool, await projectAccess(req));
    res.json({ projects: rows.map((row) => projectDto(row, false)) });
  } catch (err) { if (!sendWorkspaceError(res, err)) throw err; }
});

router.post('/', requirePermission('ai.generate'), async (req, res) => {
  const workspace = await resolveWorkspace(req);
  if (workspace.enabled && !workspace.unitId) return res.status(403).json({ error: 'ACTIVE_UNIT_REQUIRED' });
  const project = req.body && req.body.project;
  if (!project || typeof project !== 'object') return res.status(400).json({ error: 'VIDEO_PROJECT_REQUIRED' });
  const name = String(req.body.name || project.name || '未命名视频工程').trim().slice(0, 160) || '未命名视频工程';
  const ratio = String(req.body.aspectRatio || project.aspectRatio || (project.canvas && project.canvas.aspectRatio) || '16:9').slice(0, 16);
  const requestId = req.body.clientRequestId;
  if (!validCreationKey(requestId)) return res.status(400).json({ error: 'INVALID_CREATE_REQUEST_ID' });
  const row = { ...await projectAccess(req), name, aspectRatio: ratio, project, durationSeconds: projectDuration(project) };
  const saved = await createEditorDocument(pool, { kind: 'video', row, requestId,
    exists: (db, id) => videoDao.findOwnedProject(db, { id, userId: row.userId, orgId: row.orgId, unitId: row.unitId }),
    create: async db => {
      const result = await videoDao.insertProject(db, row);
      return projectDto(await videoDao.findProjectById(db, result.insertId));
    },
  });
  const { creationStatus, ...receipt } = saved;
  if (creationStatus === 'unavailable') return res.status(404).json({ error: 'VIDEO_PROJECT_NOT_FOUND' });
  if (creationStatus === 'deleted') return res.status(410).json({ error: 'CREATED_DOCUMENT_DELETED' });
  if (creationStatus === 'changed') return res.status(409).json({ error: 'CREATE_REQUEST_CHANGED', receipt });
  res.status(201).json({ project: { ...receipt, project } });
});

const RENDER_HISTORY_PAGE_SIZE = 30;

function isRenderHistoryId(value) {
  return typeof value === 'string' && Boolean(publicationId(value));
}

function renderOutputUrl(row, access) {
  if (row.status !== 'completed') return null;
  const key = videoStorage.verifiedRenderOutputKey({ ...access, projectId: row.project_id, jobId: row.id },
    row.output_path?.trim() || row.output_url);
  return key ? buildVideoRenderUrl(videoStorage.mediaProxyUrl(key), key, { ...access, jobId: row.id }) : null;
}

async function completedRenderHistory({ project, userId, orgId, unitId, beforeId }) {
  const rows = await videoDao.listCompletedProjectRenders(pool, {
    projectId: String(project.id), userId, orgId, unitId, beforeId, limit: RENDER_HISTORY_PAGE_SIZE + 1,
  });
  const page = rows.slice(0, RENDER_HISTORY_PAGE_SIZE);
  const jobs = [];
  for (const row of page) {
    const outputUrl = renderOutputUrl(row, { orgId, userId, unitId });
    if (!outputUrl) continue;
    const job = renderDto(row, outputUrl);
    const version = job.options?.projectVersion;
    jobs.push({ ...job, projectVersion: Number.isSafeInteger(version) && version > 0 ? version : null });
  }
  return { jobs, nextBeforeId: rows.length > page.length ? String(page.at(-1).id) : null };
}

router.get('/:id', requirePermission('ai.generate'), async (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next();
  if (!isRenderHistoryId(req.params.id)) return res.status(404).json({ error: 'VIDEO_PROJECT_NOT_FOUND' });
  const includeHistory = req.query.includeRenderHistory === '1';
  const beforeId = req.query.renderBeforeId;
  if (includeHistory) {
    res.set('Cache-Control', 'private, no-store');
    if (beforeId !== undefined && !isRenderHistoryId(beforeId)) {
      return res.status(400).json({ error: 'INVALID_VIDEO_RENDER_CURSOR' });
    }
  }
  const access = await projectAccess(req);
  const row = await videoDao.findOwnedProject(pool, { ...access, id: req.params.id });
  if (!row) return res.status(404).json({ error: 'VIDEO_PROJECT_NOT_FOUND' });
  const response = { project: projectDto(row, true) };
  if (includeHistory) response.renderHistory = await completedRenderHistory({ ...access, project: row, beforeId });
  res.json(response);
});

router.put('/:id', requirePermission('ai.generate'), async (req, res) => {
  if (!isRenderHistoryId(req.params.id)) return res.status(404).json({ error: 'VIDEO_PROJECT_NOT_FOUND' });
  const project = req.body && req.body.project;
  if (!project || typeof project !== 'object') return res.status(400).json({ error: 'VIDEO_PROJECT_REQUIRED' });
  const name = String(req.body.name || project.name || '未命名视频工程').trim().slice(0, 160) || '未命名视频工程';
  const ratio = String(req.body.aspectRatio || project.aspectRatio || (project.canvas && project.canvas.aspectRatio) || '16:9').slice(0, 16);
  const { expectedVersion } = req.body;
  if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) {
    return res.status(400).json({ error: 'INVALID_PROJECT_VERSION' });
  }
  const owner = { ...await projectAccess(req), id: req.params.id };
  const { affected, row } = await withTransaction(pool, async conn => {
    const affected = await videoDao.updateProject(conn, { ...owner, name, aspectRatio: ratio,
      project, durationSeconds: projectDuration(project), expectedVersion });
    const row = await videoDao.findOwnedProject(conn, owner);
    return { affected, row };
  });
  if (!row) return res.status(404).json({ error: 'VIDEO_PROJECT_NOT_FOUND' });
  if (!affected) return res.status(409).json({ error: 'VIDEO_PROJECT_CHANGED' });
  res.json({ project: projectDto(row, true) });
});

router.delete('/:id', requirePermission('ai.generate'), async (req, res) => {
  if (!isRenderHistoryId(req.params.id)) return res.status(404).json({ error: 'VIDEO_PROJECT_NOT_FOUND' });
  const affected = await videoDao.deleteProject(pool, { ...await projectAccess(req), id: req.params.id });
  if (!affected) return res.status(404).json({ error: 'VIDEO_PROJECT_NOT_FOUND' });
  res.json({ ok: true });
});

function referencedSourceIds(project) {
  const result = new Set();
  [...normalizeProjectClips(project), ...trackClips(project, 'audio')].forEach((clip) => {
    if (!clip || clip.kind === 'blank') return;
    const id = clip.sourceId || clip.assetId || clip.asset_id;
    if (id !== undefined && id !== null && String(id).trim()) result.add(String(id));
  });
  return result;
}

async function loadProductionRenderAssets(project, projectRow, userId) {
  const sourceIds = referencedSourceIds(project);
  const sources = (Array.isArray(project.sources) ? project.sources : [])
    .filter((source) => source && sourceIds.has(String(source.id)) && /^\d+$/.test(String(source.productionPhotoId || '')));
  if (!sources.length) return [];

  const photoIds = [...new Set(sources.map((source) => Number(source.productionPhotoId)))];
  if (process.env.ORGANIZATION_UNITS_ACTIVE === '1') {
    const user = await findRequestUser(pool, userId);
    if (!user) throw new Error('RENDER_USER_NOT_FOUND');
    await requirePhotosAccess({
      user,
      get(name) { return String(name).toLowerCase() === 'x-mamage-unit-id'
        ? (projectRow.unit_id ? String(projectRow.unit_id) : 'legacy') : undefined; },
    }, photoIds, 'read');
  }
  const orgId = projectRow.org_id === null || projectRow.org_id === undefined ? null : Number(projectRow.org_id);
  const rows = await videoDao.findProductionVideoSources(pool, { photoIds, orgId });
  const byId = new Map(rows.map((row) => [String(row.id), row]));
  const assets = [];
  for (const source of sources) {
    const photo = byId.get(String(source.productionPhotoId));
    if (!photo || !(photo.playback_url || photo.url)) {
      const error = new Error(`图库素材「${String(source.name || source.productionPhotoId)}」不存在或无访问权限`);
      error.code = 'PRODUCTION_VIDEO_NOT_AVAILABLE';
      throw error;
    }
    // Only the trusted database path is used during export. Never trust a saved client URL.
    assets.push({
      id: String(source.id),
      name: String(photo.title || source.name || `视频 ${photo.id}`).slice(0, 255),
      ...galleryVideoPaths(photo),
      mime_type: normalizeVideoMime(source.type, photo.title) || 'video/mp4',
      file_size: Number(source.size) || 0,
      duration_seconds: Number(source.duration) || 0,
      width: Number(source.width) || 0,
      height: Number(source.height) || 0,
      has_audio: 1,
      source_kind: 'production',
    });
  }
  return assets;
}

async function materializeRenderAssets(assets, workDir, userId, signalRef) {
  return mapConcurrent(assets, 3, async asset => {
    if (signalRef.canceled) throw new Error('导出已取消');
    let usesPlaybackProxy = asset.usesPlaybackProxy;
    let localPath;
    try {
      localPath = await videoStorage.materializeAsset(asset, workDir);
    } catch (error) {
      if (signalRef.canceled || !isMissingVideoObject(error) || !asset.playbackPath || usesPlaybackProxy) throw error;
      localPath = await videoStorage.materializeAsset({ ...asset, id: `proxy-${asset.id}`, storage_path: asset.playbackPath }, workDir);
      usesPlaybackProxy = true;
    }
    const metadata = await probeVideo(localPath);
    if (!metadata.duration || !metadata.width || !metadata.height) {
      throw new Error(`素材「${asset.name || asset.id}」无法识别视频轨道`);
    }
    if (asset.source_kind !== 'production') {
      await videoDao.setAssetProbe(pool, { id: asset.id, userId, metadata });
    }
    return {
      ...asset,
      usesPlaybackProxy,
      storage_path: localPath,
      duration_seconds: metadata.duration,
      width: metadata.width,
      height: metadata.height,
      has_audio: metadata.hasAudio ? 1 : 0,
    };
  });
}

async function runRender({ jobId, userId, projectRow, projectId, options }) {
  let claimed = false;
  const signalRef = { child: null, canceled: false };
  let workDir = null;
  activeRenders.set(String(jobId), signalRef);
  let cancelPolling = false, pollFailed = false;
  const cancelTimer = distributed() ? setInterval(async () => {
    if (!claimed || cancelPolling) return;
    cancelPolling = true;
    try {
      const status = await videoDao.findRenderJobStatus(pool, jobId);
      pollFailed = false;
      if (status !== 'running') {
        signalRef.canceled = true;
        signalRef.child?.kill('SIGTERM');
      }
    } catch (error) {
      if (!pollFailed) console.warn('[video-render] checking cancellation will retry:', error.code || error.name);
      pollFailed = true;
    } finally { cancelPolling = false; }
  }, 1000) : null;
  try {
    claimed = Boolean(await videoDao.claimRenderJob(pool, jobId));
    if (!claimed) return;
    if (!projectRow) projectRow = await videoDao.findProjectById(pool, projectId);
    if (!projectRow || String(projectRow.user_id) !== String(userId)) throw new Error('导出工程已不存在');
    if (options?.projectVersion != null && Number(projectRow.version) !== options.projectVersion) {
      throw new Error('排队时的工程版本已变更，请从当前工程重新导出');
    }
    const orgId = projectRow.org_id ?? null;
    const unitId = projectRow.unit_id ?? null;
    const user = await findRequestUser(pool, userId);
    if (!user || user.organization_id !== orgId) throw new Error('导出工程已不可用');
    const workspace = await resolveWorkspace({ user, get: name => name === 'x-mamage-unit-id' ? String(unitId ?? 'legacy') : undefined });
    if (String(workspace.unitId) !== String(unitId) || !workspacePermission(workspace, 'ai.generate', false)) {
      throw new Error('导出工作空间已不可用');
    }
    const currentJob = await videoDao.findOwnedRenderJob(pool, { id: jobId, userId, orgId, unitId });
    if (currentJob?.project_id !== String(projectRow.id)) throw new Error('导出工程已不可用');
    const project = readJsonColumn(projectRow.project_json, {});
    const sourceIds = referencedSourceIds(project);
    const renderSources = (Array.isArray(project.sources) ? project.sources : [])
      .filter((source) => source && sourceIds.has(String(source.id)));
    const ids = [...new Set(renderSources.map((source) => String(renderSourceAssetId(source) || '')).filter((id) => /^\d+$/.test(id)))];
    const hasBlankClip = normalizeProjectClips(project).some((clip) => clip && clip.kind === 'blank');
    const hasProductionSource = renderSources.some((source) => /^\d+$/.test(String(source.productionPhotoId || '')));
    if (!ids.length && !hasProductionSource && !hasBlankClip) throw new Error('工程素材尚未上传到服务端');
    const assets = ids.length
      ? await videoDao.findAssetsByIdsScoped(pool, { userId, ids, orgId, unitId })
      : [];
    if (assets.length !== ids.length) throw new Error('工程包含无权访问或已经不存在的素材');
    const productionAssets = await loadProductionRenderAssets(project, projectRow, userId);
    workDir = await videoStorage.createJobWorkDir(jobId);
    const localAssets = await materializeRenderAssets([...assets, ...productionAssets], workDir, userId, signalRef);
    const outputPath = path.join(workDir, 'output.mp4');
    const render = await renderProject({
      project, assetRows: localAssets, outputPath, options, signalRef,
      onProgress: (progress, stage) => videoDao.updateRenderProgress(pool, { jobId, progress, stage }).catch(() => {}),
    });
    if (signalRef.canceled) return;
    if (!await videoDao.finishRenderUpload(pool, jobId)) return;
    const stored = await videoStorage.uploadRender(outputPath, {
      orgId: projectRow.org_id,
      userId,
      projectId: projectRow.id,
      jobId,
    });
    if (signalRef.canceled) {
      await videoStorage.deleteObject(stored.key).catch(() => null);
      return;
    }
    const stage = ['导出完成',
      localAssets.some(asset => asset.usesPlaybackProxy) && '部分原片不可用，使用播放代理',
      render.silentGalleryAudioClips > 0 && `已跳过 ${render.silentGalleryAudioClips} 段无声相册 A1`,
      render.captionWarning || (render.captionsBurned && '字幕已烧录，可选字幕轨已保留'),
    ].filter(Boolean).join(' · ');
    const completed = await videoDao.completeRenderJob(pool, { jobId, status: 'completed', stage, outputPath: stored.key });
    if (!completed) await videoStorage.deleteObject(stored.key).catch(() => null);
  } catch (error) {
    if (!claimed) throw error;
    const status = signalRef.canceled ? 'canceled' : 'failed';
    await videoDao.completeRenderJob(pool, { jobId, status, stage: status === 'canceled' ? '已取消' : '导出失败',
      errorText: String(error.message || error).slice(0, 4000) });
  } finally {
    activeRenders.delete(String(jobId));
    clearInterval(cancelTimer);
    await videoStorage.removeWorkDir(workDir).catch(() => null);
  }
}

function drainRenderQueue() {
  while (!resettingRenderQueue && !backgroundStopping && runningRenderCount < renderConcurrency && renderQueue.length) {
    const task = renderQueue.shift();
    runningRenderCount += 1;
    runRender(task)
      .catch((error) => console.error('[video-render] queue task failed:', error && error.stack ? error.stack : error))
      .finally(() => {
        runningRenderCount = Math.max(0, runningRenderCount - 1);
        drainRenderQueue();
      });
  }
}

function enqueueRender(task) {
  if (backgroundStopping) return;
  if (distributed()) return coordinator.enqueue('video-render', task.jobId, task);
  const id = String(task.jobId);
  if (activeRenders.has(id) || renderQueue.some((queued) => String(queued.jobId) === id)) return;
  renderQueue.push(task);
  drainRenderQueue();
}

async function recoverInterruptedRenders() {
  const cluster = distributed();
  resettingRenderQueue = true;
  let lastId;
  try {
    lastId = await videoDao.lastRenderJobId(pool);
    await videoDao.requeueInterruptedRenders(pool, { cluster, lastId, active: [...activeRenders.keys()] });
  } finally {
    resettingRenderQueue = false;
    drainRenderQueue();
  }
  const limit = 100;
  let afterId = 0, recovered = 0;
  while (!backgroundStopping) {
    const rows = await videoDao.listQueuedRenderJobs(pool, { afterId, lastId, cluster, limit });
    for (const row of rows) {
      const task = { jobId: row.job_id, userId: row.job_user_id, projectId: row.project_id, options: readJsonColumn(row.render_options, {}) };
      // Older cluster workers expect a snapshot. The standalone queue can read one project when it starts.
      if (cluster) task.projectRow = await videoDao.findProjectById(pool, task.projectId);
      await enqueueRender(task);
    }
    recovered += rows.length;
    if (rows.length < limit) break;
    afterId = rows.at(-1).job_id;
  }
  if (recovered) console.log('[video-render] recovered ' + recovered + ' queued job(s)');
}

router.post('/:id/render', requirePermission('ai.generate'), async (req, res) => {
  if (!isRenderHistoryId(req.params.id)) return res.status(404).json({ error: 'VIDEO_PROJECT_NOT_FOUND' });
  res.set('Cache-Control', 'private, no-store');
  const { expectedVersion, clientRequestId, publicationCutFingerprint: fingerprint, publicationRevisions, ...renderOptions } = req.body || {};
  const revisions = publicationRevisionSelection(publicationRevisions);
  if (!revisions) return res.status(400).json({ error: 'INVALID_PUBLICATION_REVISIONS' });
  if (!validCreationKey(clientRequestId)) return res.status(400).json({ error: 'INVALID_RENDER_REQUEST_ID' });
  const bindDrafts = Object.keys(revisions).length > 0;
  if ((bindDrafts || fingerprint !== undefined) && !publicationFingerprint(fingerprint)) {
    return res.status(400).json({ error: 'INVALID_PUBLICATION_CUT' });
  }
  if ((clientRequestId || bindDrafts || expectedVersion !== undefined) &&
      (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) {
    return res.status(400).json({ error: 'INVALID_PROJECT_VERSION' });
  }

  const access = await projectAccess(req);
  const { userId } = access;
  const submitted = await withTransaction(pool, async connection => {
    // The publication writer locks the same project first. A concurrent editor can land
    // before this export or after it, never between checking the cut and binding its copy.
    const projectRow = await videoDao.findOwnedProject(connection, {
      ...access, id: req.params.id, lock: true,
    });
    if (!projectRow) return { status: 404, error: 'VIDEO_PROJECT_NOT_FOUND' };
    // The project lock serializes receipt lookup, enqueue and publication snapshot.
    // A lost acknowledgement can be recovered even after a later edit to the project.
    delete renderOptions.submission;
    delete renderOptions.publicationCount;
    delete renderOptions.projectVersion;
    if (clientRequestId) {
      renderOptions.submission = { clientRequestId, cut: fingerprint ?? null,
        ...(bindDrafts ? { publicationRevisions: revisions } : {}) };
      const previous = await videoDao.findSubmittedRender(connection, projectRow.id, userId, clientRequestId);
      if (previous) {
        const saved = readJsonColumn(previous.render_options, {});
        delete saved.publicationCount;
        if (!isDeepStrictEqual(saved, { ...renderOptions, projectVersion: expectedVersion })) {
          return { status: 409, error: 'VIDEO_RENDER_REQUEST_CHANGED' };
        }
        return { job: previous, replayed: true };
      }
    }
    const projectVersion = Number(projectRow.version);
    if (expectedVersion !== undefined && expectedVersion !== projectVersion) {
      return { status: 409, error: 'VIDEO_PROJECT_CHANGED' };
    }
    const project = readJsonColumn(projectRow.project_json, {});
    // A legacy timeline can export video. A paired export must match the persisted cut.
    if (bindDrafts && (!['clips', 'audioClips', 'captions', 'sources'].every(key => Array.isArray(project[key]))
      || videoCutFingerprint(project) !== fingerprint)) {
      return { status: 409, error: 'VIDEO_PUBLICATION_CHANGED' };
    }
    const limit = renderLimitMessage(project);
    if (limit) return { status: 422, error: 'VIDEO_RENDER_LIMIT', message: limit };
    // Only old jobs lack a count. A new MP4-only export explicitly binds no copy.
    const options = { ...renderOptions, projectVersion, publicationCount: 0 };
    const task = { userId, projectRow, options };
    const projectId = projectRow.id;
    const { insertId: jobId } = await videoDao.insertRenderJob(connection, { ...task, projectId });
    if (bindDrafts) {
      const count = await snapshotPublications(connection, { projectId, jobId, fingerprint, revisions });
      await videoDao.setRenderPublicationCount(connection, jobId, count);
      options.publicationCount = count;
    }
    videoStorage.assertObjectStorage();
    if (distributed()) await coordinator.enqueue('video-render', jobId, { ...task, jobId }, { connection });
    return { job: await videoDao.findRenderJob(connection, jobId), task };
  }).catch(error => {
    if (error.code === 'VIDEO_PUBLICATION_CHANGED') return { status: 409, error: error.code };
    if (error.code === 'VIDEO_STORAGE_NOT_CONFIGURED') {
      return { status: error.status || 503, error: error.code, message: error.message };
    }
    throw error;
  });
  if (submitted.error) {
    const { status, ...body } = submitted;
    return res.status(status).json(body);
  }
  const { job, task } = submitted;
  if (submitted.replayed) return res.status(202).json({ job: renderDto(job, renderOutputUrl(job, access)), replayed: true });
  if (!distributed()) await enqueueRender({ ...task, jobId: job.id });
  res.status(202).json({ job: renderDto(job) });
});

router.get('/renders/:jobId', requirePermission('ai.generate'), async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const id = publicationId(req.params.jobId);
  const access = await projectAccess(req);
  const job = id && await videoDao.findOwnedRenderJob(pool, { ...access, id });
  if (!job) return res.status(404).json({ error: 'VIDEO_RENDER_NOT_FOUND' });
  res.json({ job: renderDto(job, renderOutputUrl(job, access)) });
});

router.post('/renders/:jobId/cancel', requirePermission('ai.generate'), async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const id = publicationId(req.params.jobId);
  if (!id) return res.status(404).json({ error: 'VIDEO_RENDER_NOT_FOUND' });
  const access = await projectAccess(req);
  const canceled = await videoDao.cancelRenderJob(pool, { ...access, id });
  if (canceled) {
    const running = activeRenders.get(id);
    if (running) { running.canceled = true; running.child?.kill('SIGTERM'); }
    const queuedIndex = renderQueue.findIndex(task => String(task.jobId) === id);
    if (queuedIndex >= 0) renderQueue.splice(queuedIndex, 1);
  }
  const job = await videoDao.findOwnedRenderJob(pool, { ...access, id });
  if (!job) return res.status(404).json({ error: 'VIDEO_RENDER_NOT_FOUND' });
  res.json({ ok: true, job: renderDto(job, renderOutputUrl(job, access)) });
});

router.use((error, _req, res, _next) => {
  if (sendWorkspaceError(res, error)) return;
  console.error('[video-projects]', error && error.stack ? error.stack : error);
  res.status(500).json({ error: 'VIDEO_EDITOR_SERVER_ERROR', message: error.message || '视频编辑服务异常' });
});

router.stopBackgroundTasks = async () => {
  backgroundStopping = true;
  clearTimeout(directAssetCleanupTimer);
  await require('../lib/runtime_lifecycle').waitForIdle(() => runningRenderCount === 0);
};
module.exports = router;
coordinator.register('video-render', 'render', runRender);
router.recoverInterruptedRenders = recoverInterruptedRenders;
router.startSharedCleanup = async () => {
  await videoStorage.sweepStaleWorkDirs();
  scheduleDirectAssetCleanup();
};

if (!distributed() && String(process.env.VIDEO_RENDER_RECOVER_ON_BOOT || '1') !== '0') {
  const recoveryTimer = setTimeout(() => recoverInterruptedRenders().catch((error) => {
    console.warn('[video-render] startup recovery skipped:', error.message || error);
  }), 3000);
  if (typeof recoveryTimer.unref === 'function') recoveryTimer.unref();
}
