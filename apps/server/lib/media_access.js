const { getMediaKind, isImageUrl, mediaPath } = require('./editor_shared/mediaKind.mjs');
const { findRequestUser, findUserWithPermission } = require('./queries/users');
const crypto = require('crypto');
const { pool, buildUploadUrl, UPLOAD_BASE_URL } = require('../db');
const cosStorage = require('./cos_storage');
const { workspacePermission } = require('./access_policy');
const { requirePhotoAccess, resolveWorkspace } = require('./workspace_access');
const { getBakedEdit, editableSourceUrl } = require('./photo_tone/artifacts.cjs');

const SECRET = process.env.MEDIA_URL_SECRET || process.env.JWT_SECRET || '';
const TTL_SECONDS = Math.max(60, Math.min(24 * 3600,
  Number(process.env.WORKSPACE_MEDIA_URL_TTL_SECONDS) || 4 * 3600));

const pendingPrincipalQueries = new WeakMap();

// Only account and workspace lookups can share pending I/O. Each request still
// checks its own token, photo, and share. Remove results before any waiter resumes.
function principalQueryDb(db) {
  let pending = pendingPrincipalQueries.get(db);
  if (!pending) {
    pending = new Map();
    pendingPrincipalQueries.set(db, pending);
  }
  return {
    query(sql, params) {
      const key = JSON.stringify([sql, params]);
      let query = pending.get(key);
      if (!query) {
        query = Promise.resolve().then(() => db.query(sql, params)).finally(() => pending.delete(key));
        pending.set(key, query);
      }
      return query;
    },
  };
}

async function currentMediaUser(userId, issuedAt, db = pool, permission) {
  if (!await require('./iam_account_guard').allowMedia(userId, issuedAt, db)) return null;
  if (await require('./oidc_assignment_guard').isOidcAssignmentPending(userId, { db })) return null;
  return permission ? findUserWithPermission(db, { userId, permission }) : findRequestUser(db, userId);
}

function unitIdFromKey(key) {
  const match = /^uploads\/units\/(\d+)\//.exec(String(key || ''));
  return match ? Number(match[1]) : null;
}

function signPayload(payload) {
  if (!SECRET) throw new Error('MEDIA_URL_SECRET is required for private media');
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', SECRET).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

function verifyPayload(token) {
  if (!SECRET || typeof token !== 'string' || token.length > 1024) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = crypto.createHmac('sha256', SECRET).update(parts[0]).digest('base64url');
  const left = Buffer.from(parts[1]);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); }
  catch (_) { return null; }
  if (payload.v !== 1 || !Number.isSafeInteger(payload.e) || payload.e < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

function buildMediaUrl(path, context = null) {
  if (!path || !Number(context?.photoId)) return buildUploadUrl(path);
  const key = cosStorage.keyFromUrlOrPath(mediaPath(path));
  const unitId = unitIdFromKey(key);
  if (!key || !key.startsWith('uploads/')) return buildUploadUrl(path);
  const proxyBase = String(UPLOAD_BASE_URL || '').replace(/\/+$/, '');
  if (!/\/api\/image$/i.test(proxyBase)) {
    throw new Error('UPLOAD_BASE_URL must use /api/image for private media');
  }
  const payload = {
    v: 1, k: key, w: unitId || 0, p: Number(context.photoId),
    e: Math.floor(Date.now() / 1000) + TTL_SECONDS,
  };
  if (context.shareId) {
    payload.t = 'share';
    payload.sh = Number(context.shareId);
  } else if (context.userId) {
    payload.t = 'user';
    payload.u = Number(context.userId);
    payload.i = Date.now();
    if (context.workspaceId !== undefined) {
      payload.workspaceId = context.workspaceId;
    }
    if (context.maxAgeSeconds) {
      payload.e = Math.min(payload.e, Math.floor(payload.i / 1000) + context.maxAgeSeconds);
    }
  } else {
    return buildUploadUrl(path);
  }
  const proxyUrl = buildUploadUrl(`/${key}`);
  const separator = proxyUrl.includes('?') ? '&' : '?';
  return `${proxyUrl}${separator}ma=${signPayload(payload)}`;
}

function buildShareOriginalUrl(path, context) {
  if (!context?.shareId || !context?.photoId) return null;
  const key = cosStorage.keyFromUrlOrPath(mediaPath(path));
  if (!key || !key.startsWith('uploads/') || !cosStorage.isSafeKey(key)) return null;
  return editableSourceUrl(buildMediaUrl(`/${key}`, context));
}

function publicPhotoMedia(photo, shareId) {
  const context = { shareId, photoId: photo.id };
  const signed = path => path ? buildMediaUrl(path, context) : null;
  const video = getMediaKind(photo) === 'video';
  const thumbUrl = signed(photo.thumbUrl);
  const playbackUrl = video && isImageUrl(photo.playbackUrl) ? null : signed(photo.playbackUrl);
  const publicDownloadUrl = video ? null : signed(photo.publicDownloadUrl);
  const originalUrl = video ? null : buildShareOriginalUrl(photo.url, context);
  const url = video ? playbackUrl : originalUrl || publicDownloadUrl || thumbUrl;
  const keyFor = value => cosStorage.keyFromUrlOrPath(mediaPath(value));
  const thumbnailKey = keyFor(photo.thumbUrl);
  const originalKey = video ? null : keyFor(photo.url);
  const renditionKey = video ? null : keyFor(photo.publicDownloadUrl);
  const original = originalUrl && originalKey !== thumbnailKey ? originalUrl : null;
  const highQuality = renditionKey && renditionKey !== thumbnailKey && renditionKey !== originalKey
    && renditionKey.startsWith('uploads/') && cosStorage.isSafeKey(renditionKey) ? publicDownloadUrl : null;
  const playback = playbackUrl && playbackUrl !== thumbUrl ? playbackUrl : null;
  return { ...(video ? { type: 'video' } : {}), url, thumbUrl, publicDownloadUrl, playbackUrl, playback_url: playbackUrl,
    downloadAvailable: Boolean(video ? playback : original || (!photo.url && highQuality)) };
}

function buildVideoRenderUrl(url, key, { userId, orgId, unitId, jobId }) {
  if (!url) return null;
  const issuedAt = Date.now();
  const token = signPayload({
    v: 1, t: 'video-render', k: key, w: 0, u: Number(userId), i: issuedAt,
    orgId, unitId: unitId ?? null, jobId: String(jobId), e: Math.floor(issuedAt / 1000) + TTL_SECONDS,
  });
  return url + (url.includes('?') ? '&' : '?') + 'ma=' + token;
}

async function authorizeVideoRender(key, payload, db, context) {
  const { publicationId } = require('./video_publications');
  if (!Number.isSafeInteger(payload.u) || !publicationId(payload.jobId)) return false;
  const principalDb = context?.coalescePrincipal ? principalQueryDb(db) : db;
  const user = await currentMediaUser(payload.u, payload.i, principalDb);
  if (!user || user.organization_id !== payload.orgId) return false;
  let workspace;
  try {
    workspace = await resolveWorkspace({ user, get: name => name === 'x-mamage-unit-id'
      ? String(payload.unitId ?? 'legacy') : undefined }, principalDb);
  } catch (error) {
    if (error.status < 500) return false;
    throw error;
  }
  if (String(workspace.unitId) !== String(payload.unitId) || !workspacePermission(workspace, 'ai.generate', false)) return false;
  const { findOwnedRenderJob } = require('./queries/video_projects');
  const job = await findOwnedRenderJob(db, { id: payload.jobId, userId: user.id,
    orgId: workspace.orgId, unitId: workspace.unitId });
  if (job?.status !== 'completed') return false;
  const { verifiedRenderOutputKey } = require('./video_editor_storage');
  return verifiedRenderOutputKey({ orgId: workspace.orgId, userId: user.id, projectId: job.project_id, jobId: job.id },
    job.output_path?.trim() || job.output_url) === key;
}

async function authorizeMediaKey(key, token, db = pool, context = null) {
  const unitId = unitIdFromKey(key);
  const payload = verifyPayload(token);
  if (!payload) return !unitId && /^uploads\/(?:wechat|avatars)\//.test(key);
  if (payload.k !== key || payload.w !== (unitId || 0)) return false;
  if (key.startsWith('uploads/video-editor/renders/')) {
    return payload.t === 'video-render' && authorizeVideoRender(key, payload, db, context);
  }
  if (payload.t === 'service') return true;
  if (!Number.isSafeInteger(payload.p)) return false;
  const [rows] = await db.query(
    `SELECT id, organization_id, unit_id, project_id, type,
            url, thumb_url, public_download_url, playback_url, adjustments
     FROM photos WHERE id = ? LIMIT 1`, [payload.p]
  );
  const photo = rows[0];
  if (!photo || (unitId && Number(photo.unit_id) !== unitId)) return false;
  const baked = getBakedEdit(photo);
  const matchingField = ['url', 'thumb_url', 'public_download_url', 'playback_url']
    .find((field) => photo[field] && cosStorage.keyFromUrlOrPath(mediaPath(photo[field])) === key)
    || (baked && [baked.url, baked.thumbUrl].includes(key) ? 'edited' : null);
  if (!matchingField) return false;
  // The caller may only use this context after authorization returns true.
  if (context) context.photo = photo;

  if (payload.t === 'user' && Number.isSafeInteger(payload.u)) {
    const workspaceBound = payload.workspaceId !== undefined;
    const principalDb = context?.coalescePrincipal ? principalQueryDb(db) : db;
    const user = await currentMediaUser(payload.u, payload.i, principalDb, workspaceBound ? 'photos.view' : undefined);
    if (!user || Number(user.organization_id) !== Number(photo.organization_id)) return false;
    // Bound links must recheck the tab's workspace even if the user's default changed.
    const workspace = payload.workspaceId === null ? 'legacy' : payload.workspaceId;
    const req = { user, get(name) {
      return name === 'x-mamage-unit-id' && workspace !== undefined ? String(workspace) : undefined;
    } };
    try {
      if (principalDb !== db) await resolveWorkspace(req, principalDb);
      await requirePhotoAccess(req, payload.p, 'read', db);
      return !workspaceBound || req.workspace?.unitId === payload.workspaceId;
    }
    catch (_) { return false; }
  }

  if (payload.t === 'share' && Number.isSafeInteger(payload.sh)) {
    if (getMediaKind(photo) === 'video' && !['thumb_url', 'playback_url'].includes(matchingField)) return false;
    const [shares] = await db.query(
      `SELECT id, share_type, project_id, sync_mode, folder_share_id, organization_id, unit_id FROM share_links
       WHERE id = ? AND organization_id = ? AND unit_id <=> ?
         AND revoked_at IS NULL AND (expires_at > NOW() OR (unit_id IS NULL AND expires_at IS NULL)) LIMIT 1`,
      [payload.sh, photo.organization_id, photo.unit_id]
    );
    const share = shares[0];
    if (!share) return false;
    if (!share.folder_share_id && share.share_type === 'project' && (!share.unit_id || share.sync_mode === 'automatic')) {
      return Number(share.project_id) === Number(photo.project_id);
    }
    const { from, where, params } = require('./queries/share_links').publicPhotoSelection(share, { photoId: photo.id });
    const [items] = await db.query(`SELECT 1 FROM ${from} WHERE ${where} LIMIT 1`, params);
    return items.length > 0;
  }
  return false;
}

module.exports = { currentMediaUser, unitIdFromKey, buildMediaUrl, buildVideoRenderUrl, buildShareOriginalUrl, publicPhotoMedia, authorizeMediaKey, verifyPayload };
