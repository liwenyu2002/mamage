const express = require('express');
const router = express.Router();
const { pool } = require('../db');
const { LIVE_RECIPIENT_GRANT } = require('../lib/queries/internal_shares');
const facesDao = require('../lib/queries/faces');
const { findPublicFolderAccess, isPublicShareExpired } = require('../lib/queries/share_links');
const { buildMediaUrl } = require('../lib/media_access');
const { parseRecordId } = require('../lib/record_id');
const { requirePermission } = require('../lib/permissions');
const { requireFaceAccess } = require('../lib/face_access');
const {
  resolveWorkspace, requireProjectAccess, requirePhotoAccess, sendWorkspaceError,
} = require('../lib/workspace_access');
const { detectFacesForPhoto } = require('../lib/face_detector');
const { getFaceAvatarDataUrl } = require('../lib/face_avatar');
const { thumbnailRegion } = require('../lib/editor_shared/faceAvatarRegion.mjs');
const { CURRENT_FACE_REVISION, usableFaceSql, faceReviewReason } = require('../lib/face_result_policy');
const {
  hasProtectedFaces, recordIdentityFeedback, recordSeparation, remapMergedFeedback,
} = require('../lib/face_feedback');
const {
  getOrgFaceClusterConfig,
  MIN_THRESHOLD,
  MAX_THRESHOLD,
  isMissingConfigTableError,
} = require('../lib/face_cluster_config');

function toNumberOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseJsonMaybe(v) {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v) || (typeof v === 'object' && v !== null)) return v;
  try {
    return JSON.parse(String(v));
  } catch (e) {
    return null;
  }
}

function getOrgIdFromReq(req) {
  const raw = req && req.user ? req.user.organization_id : null;
  if (raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

router.use((req, res, next) => {
  if (!/^\/(?:faces(?:\/|$)|persons(?:\/|$)|photos\/\d+\/faces(?:\/|$))/.test(req.path)) return next();
  if (req.path === '/faces/find-me' || req.path === '/faces/find-me/share') return next();
  return requirePermission('photos.view')(req, res, async () => {
    try {
      const mutates = req.method !== 'GET' || ['1', 'true'].includes(String(req.query.detect));
      const { workspace } = await requireFaceAccess(req, mutates ? 'manage' : 'search');
      const photoId = Number(req.params?.photoId || req.query?.photoId || req.body?.photoId);
      if (Number.isSafeInteger(photoId) && photoId > 0) await requirePhotoAccess(req, photoId, req.method === 'GET' ? 'read' : 'edit');
      await facesDao.insertAccessAudit(pool, { orgId: workspace.orgId, unitId: workspace.unitId,
        userId: workspace.userId, photoId });
      next();
    } catch (err) {
      if (!sendWorkspaceError(res, err)) next(err);
    }
  });
});

router.param('photoId', async (req, res, next, value) => {
  try {
    const action = req.method === 'GET' && !['1', 'true'].includes(String(req.query.detect)) ? 'read' : 'edit';
    await requirePhotoAccess(req, Number(value), action);
    next();
  } catch (error) {
    if (!sendWorkspaceError(res, error)) next(error);
  }
});

const safeJsonArray = value => {
  if (!value) return [];
  try { const data = typeof value === 'string' ? JSON.parse(value) : value; return Array.isArray(data) ? data : []; } catch { return []; }
};
const safeJsonObject = value => {
  if (!value) return null;
  try { const data = typeof value === 'string' ? JSON.parse(value) : value; return data && typeof data === 'object' ? data : null; } catch { return null; }
};

function appendOrgScope(sqlBase, alias, orgId, params) {
  if (orgId === null) {
    return `${sqlBase} AND ${alias}.organization_id IS NULL`;
  }
  params.push(orgId);
  return `${sqlBase} AND ${alias}.organization_id = ?`;
}

function appendVisiblePhotoScope(sql, workspace, params) {
  if (!workspace?.enabled) return sql;
  if (!workspace.unitId) return `${sql} AND COALESCE(pr.unit_id, p.unit_id) IS NULL`;
  if (!workspace.collegeAdmin) {
    sql += ' AND (pr.restricted_to_user_id IS NULL OR pr.restricted_to_user_id = ?)';
    params.push(workspace.userId);
  }
  params.push(workspace.unitId, workspace.orgId, workspace.unitId, workspace.userId);
  return `${sql} AND (
    COALESCE(pr.unit_id, p.unit_id) IS NULL
    OR COALESCE(pr.unit_id, p.unit_id) = ?
    OR EXISTS (
      SELECT 1 FROM internal_shares s
      WHERE s.organization_id = ? AND s.target_unit_id = ?
        AND (s.target_user_id IS NULL OR s.target_user_id = ?)
        AND s.mode IN ('read', 'collaborate') AND ${LIVE_RECIPIENT_GRANT}
        AND ((s.share_type = 'album' AND s.project_id = p.project_id)
          OR (s.share_type = 'collection' AND EXISTS (
            SELECT 1 FROM internal_share_items si
            WHERE si.share_id = s.id AND si.photo_id = p.id)))
    )
  )`;
}

function schemaErrorResponse(res, err, endpointTag) {
  const code = err && err.code;
  if (code === 'ER_NO_SUCH_TABLE' || code === 'ER_BAD_FIELD_ERROR') {
    return res.status(503).json({
      error: 'FACE_SCHEMA_NOT_READY',
      message: 'Face schema is not ready. Please run database migrations first.',
      endpoint: endpointTag,
      detail: err && err.message ? err.message : String(err),
    });
  }
  return null;
}

function detectorErrorResponse(res, err, endpointTag) {
  if (err?.status === 409) return res.status(409).json({ error: err.message });
  const code = err && err.code ? String(err.code) : '';
  if (!code.startsWith('FACE_')) return null;
  return res.status(503).json({
    error: code || 'FACE_DETECT_FAILED',
    message: err && err.message ? err.message : 'Face detector is unavailable',
    endpoint: endpointTag,
    detail: err && err.detail ? err.detail : null,
    installHint: err && err.installHint ? err.installHint : null,
  });
}

function recordIds(input) {
  const values = input == null ? [] : Array.isArray(input) ? input : [input];
  const ids = values.map(parseRecordId);
  if (ids.includes(null)) throw Object.assign(new Error('记录编号须为正整数，请重新选择'), { status: 400 });
  return [...new Set(ids)];
}

function faceColumns(compact) {
  if (!compact) return 'pf.*';
  return `pf.id, pf.face_no, pf.photo_id, pf.project_id, pf.person_id, pf.bbox_x, pf.bbox_y, pf.bbox_w, pf.bbox_h,
    pf.bbox_unit, pf.image_width, pf.image_height, pf.detection_score, pf.quality_score, pf.model_name,
    pf.model_version, pf.status, pf.created_at, pf.updated_at, pf.organization_id,
    JSON_UNQUOTE(JSON_EXTRACT(pf.extra, '$.clusterDecision')) AS cluster_decision`;
}

function mapFaceRow(row, compact = false) {
  const left = toNumberOrNull(row.bbox_x) || 0;
  const top = toNumberOrNull(row.bbox_y) || 0;
  const width = toNumberOrNull(row.bbox_w) || 0;
  const height = toNumberOrNull(row.bbox_h) || 0;
  const unit = ['pixel', 'px'].includes(row.bbox_unit) ? 'pixel' : 'ratio';
  const faceNo = Number(row.face_no) || 1;
  const personId = row.person_id === null || row.person_id === undefined ? null : String(row.person_id);
  const personName = row.person_name ? String(row.person_name) : null;

  return {
    faceId: String(row.id),
    id: String(row.id),
    faceNo,
    photoId: row.photo_id,
    projectId: row.project_id,
    personId,
    personName,
    label: personName || (personId ? `人物#${personId}` : `人脸#${faceNo}`),
    bbox: {
      left,
      top,
      width,
      height,
      normalized: unit === 'ratio',
      unit,
    },
    left,
    top,
    width,
    height,
    unit,
    imageWidth: row.image_width || null,
    imageHeight: row.image_height || null,
    score: toNumberOrNull(row.detection_score),
    qualityScore: toNumberOrNull(row.quality_score),
    modelName: row.model_name || null,
    modelVersion: row.model_version || null,
    status: row.status || 'detected',
    ...(compact ? { reviewReason: faceReviewReason(row.status, row.person_id, row.cluster_decision) }
      : { embedding: parseJsonMaybe(row.embedding), normalizedEmbedding: parseJsonMaybe(row.normalized_embedding) }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRelatedPhoto(row, userId = null) {
  return {
    id: String(row.id),
    photoId: String(row.id),
    projectId: row.projectId || null,
    projectName: row.projectName || null,
    url: row.url ? buildMediaUrl(row.url, { userId, photoId: row.id }) : null,
    thumbUrl: row.thumbUrl ? buildMediaUrl(row.thumbUrl, { userId, photoId: row.id })
      : (row.url ? buildMediaUrl(row.url, { userId, photoId: row.id }) : null),
    title: row.title || row.description || null,
    description: row.description || null,
  };
}

async function listFacesByPhotoId(photoId, orgId, db = pool, compact = false) {
  const params = [photoId];
  let sql = `
    SELECT
      ${faceColumns(compact)},
      fp.name AS person_name
    FROM photo_faces pf
    LEFT JOIN face_persons fp ON pf.person_id = fp.id
    WHERE pf.photo_id = ? AND ${usableFaceSql('pf')}
  `;
  sql = appendOrgScope(sql, 'pf', orgId, params);
  sql += ' ORDER BY pf.face_no ASC, pf.id ASC';
  const rows = await facesDao.queryRows(db, { sql, params });
  return (rows || []).map(row => mapFaceRow(row, compact));
}

async function getFaceWithPerson(faceId, orgId, workspace = null, compact = false, reviewCandidates = false) {
  const params = [faceId];
  let sql = `
    SELECT
      ${faceColumns(compact)},
      ${reviewCandidates && compact ? "CASE WHEN pf.status='suspect' AND pf.person_id IS NULL THEN JSON_EXTRACT(pf.extra,'$.clusterCandidates') END AS review_candidates," : ''}
      fp.name AS person_name,
      fp.note AS person_note,
      fp.person_no AS person_no,
      p.url AS photo_url,
      p.thumb_url AS photo_thumb_url,
      p.title AS photo_title,
      p.description AS photo_description
    FROM photo_faces pf
    LEFT JOIN face_persons fp ON pf.person_id = fp.id
    JOIN photos p ON p.id = pf.photo_id
    LEFT JOIN projects pr ON pr.id = p.project_id
    WHERE pf.id = ? AND ${usableFaceSql('pf')}
  `;
  sql = appendOrgScope(sql, 'pf', orgId, params);
  sql = appendVisiblePhotoScope(sql, workspace, params);
  sql += ' LIMIT 1';
  const rows = await facesDao.queryRows(pool, { sql, params });
  return rows && rows.length ? rows[0] : null;
}

function personFaceScope(personId, orgId, workspace) {
  const params = [personId];
  let sql = `FROM photo_faces pf
    JOIN photos p ON pf.photo_id = p.id
    LEFT JOIN projects pr ON p.project_id = pr.id
    WHERE pf.person_id ${Array.isArray(personId) ? 'IN (?)' : '= ?'} AND ${usableFaceSql('pf')}`;
  sql = appendOrgScope(sql, 'pf', orgId, params);
  sql = appendVisiblePhotoScope(sql, workspace, params);
  return { sql, params };
}

async function visibleReviewCandidates(db, face, orgId, workspace) {
  if (face?.status !== 'suspect' || face.person_id != null) return [];
  const ranked = safeJsonArray(face.review_candidates ?? safeJsonObject(face.extra)?.clusterCandidates);
  const ids = [...new Set(ranked.slice(0, 2).map(candidate => parseRecordId(candidate?.personId)).filter(Boolean))];
  if (!ids.length) return [];
  return facesDao.listReviewCandidates(db, ids, orgId, personFaceScope(ids, orgId, workspace));
}

async function listRelatedPhotosByPersonId(personId, orgId, limit = null, userId = null, workspace = null, offset = null) {
  const hasLimit = Number.isFinite(Number(limit)) && Number(limit) > 0;
  const safeLimit = hasLimit ? Math.max(1, Math.min(5000, Number(limit))) : null;
  const scope = personFaceScope(personId, orgId, workspace);
  const params = [...scope.params];
  let sql = `
    SELECT DISTINCT
      p.id,
      p.project_id AS projectId,
      pr.name AS projectName,
      p.url,
      p.thumb_url AS thumbUrl,
      p.title,
      p.description,
      p.created_at AS createdAt
    ${scope.sql}
  `;
  sql += ' ORDER BY p.created_at DESC, p.id DESC';
  if (safeLimit) {
    sql += ' LIMIT ?';
    params.push(safeLimit);
    if (offset !== null) { sql += ' OFFSET ?'; params.push(offset); }
  }
  const rows = await facesDao.queryRows(pool, { sql, params });
  return (rows || []).map((row) => mapRelatedPhoto(row, userId));
}

function profileReadOptions(req) {
  const compact = String(req.query.compact || '') === '1';
  const page = Math.max(1, Math.min(1000000, Math.floor(Number(req.query.page) || 1)));
  const pageSize = Math.max(1, Math.min(72, Math.floor(Number(req.query.pageSize) || 24)));
  return { compact, page, pageSize, includeAvatar: compact ? String(req.query.includeAvatar || '') === '1' : String(req.query.includeAvatar || '') !== '0' };
}

async function relatedPhotosPage(personId, orgId, userId, workspace, page, pageSize) {
  const scope = personFaceScope(personId, orgId, workspace);
  const [photos, total] = await Promise.all([
    listRelatedPhotosByPersonId(personId, orgId, pageSize, userId, workspace, (page - 1) * pageSize),
    facesDao.countRelatedPhotos(pool, scope),
  ]);
  return { photos, total, page, pageSize, hasMore: page * pageSize < total };
}

function normalizeIncomingFace(face, idx) {
  const source = face && typeof face === 'object' ? face : {};
  const box = source.bbox || source.box || source.rect || source.region || source.faceBox || source.location || {};

  let left = toNumberOrNull(box.left ?? box.x ?? box.x1 ?? source.left ?? source.x ?? source.x1);
  let top = toNumberOrNull(box.top ?? box.y ?? box.y1 ?? source.top ?? source.y ?? source.y1);
  let width = toNumberOrNull(box.width ?? box.w ?? source.width ?? source.w);
  let height = toNumberOrNull(box.height ?? box.h ?? source.height ?? source.h);
  const right = toNumberOrNull(box.right ?? box.x2 ?? source.right ?? source.x2);
  const bottom = toNumberOrNull(box.bottom ?? box.y2 ?? source.bottom ?? source.y2);

  if ((left === null || top === null || width === null || height === null) && Array.isArray(box) && box.length >= 4) {
    left = left ?? toNumberOrNull(box[0]);
    top = top ?? toNumberOrNull(box[1]);
    width = width ?? toNumberOrNull(box[2]);
    height = height ?? toNumberOrNull(box[3]);
  }

  if (width === null && left !== null && right !== null) width = right - left;
  if (height === null && top !== null && bottom !== null) height = bottom - top;

  if (left === null || top === null || width === null || height === null || width <= 0 || height <= 0) {
    return null;
  }

  const explicitUnit = String(source.unit || source.bboxUnit || box.unit || '').toLowerCase();
  const normalizedHint = Boolean(source.normalized ?? box.normalized);
  const looksRatio = Math.abs(left) <= 1.1 && Math.abs(top) <= 1.1 && Math.abs(width) <= 1.2 && Math.abs(height) <= 1.2;
  const unit = explicitUnit === 'pixel'
    ? 'pixel'
    : ((explicitUnit === 'ratio' || normalizedHint || looksRatio) ? 'ratio' : 'pixel');

  const faceNo = Number(source.faceNo || source.faceNumber || source.no || (idx + 1)) || (idx + 1);
  const personId = source.personId !== undefined && source.personId !== null && String(source.personId).trim() !== ''
    ? Number(source.personId)
    : null;

  return {
    faceNo,
    personId: Number.isFinite(personId) ? personId : null,
    left,
    top,
    width,
    height,
    unit,
    imageWidth: toNumberOrNull(source.imageWidth ?? source.image_width ?? box.imageWidth),
    imageHeight: toNumberOrNull(source.imageHeight ?? source.image_height ?? box.imageHeight),
    detectionScore: toNumberOrNull(source.score ?? source.confidence ?? source.detectionScore),
    qualityScore: toNumberOrNull(source.qualityScore ?? source.quality_score),
    embedding: Array.isArray(source.embedding) ? source.embedding : null,
    normalizedEmbedding: Array.isArray(source.normalizedEmbedding)
      ? source.normalizedEmbedding
      : (Array.isArray(source.normalized_embedding) ? source.normalized_embedding : null),
    modelName: source.modelName || source.model || 'mobilefacenet_arcface',
    modelVersion: source.modelVersion || source.model_version || null,
    status: source.status || 'detected',
    faceHash: source.faceHash || source.face_hash || null,
    extra: source.extra && typeof source.extra === 'object' ? source.extra : null,
  };
}

async function upsertFacesForPhoto({ photoId, orgId, incomingFaces, force }) {
  const photo = await facesDao.readFacePhoto(pool, photoId, { orgId });
  if (!photo) return { notFound: true };
  if (await hasProtectedFaces(pool, photoId, orgId)) {
    return { notFound: false, photo, faces: await listFacesByPhotoId(photoId, orgId),
      detectApplied: false, detectorMeta: null, message: '已保留人工纠正的人脸，请通过标注或拆分修改归属' };
  }

  const incomingProvided = Array.isArray(incomingFaces);
  const hasIncoming = incomingProvided && incomingFaces.length > 0;
  let facesToSave = incomingProvided ? incomingFaces : null;
  let detectApplied = hasIncoming;
  let detectorMeta = null;

  if (!incomingProvided) {
    const cachedFaces = await listFacesByPhotoId(photoId, orgId);
    if (cachedFaces.length > 0 && !force) {
      return {
        notFound: false,
        photo,
        faces: cachedFaces,
        detectApplied: false,
        detectorMeta: null,
        message: 'faces loaded from cache',
      };
    }

    const detected = await detectFacesForPhoto(photo);
    detectApplied = true;
    detectorMeta = detected && detected.meta ? detected.meta : null;
    facesToSave = Array.isArray(detected && detected.faces) ? detected.faces : [];
  }

  if (incomingProvided || detectApplied || force) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const current = await facesDao.readFacePhoto(conn, photoId, { lock: true });
      if (!current) { await conn.rollback(); return { notFound: true }; }
      if (Number(current.projectId) !== Number(photo.projectId) || Number(current.unitId) !== Number(photo.unitId)
        || Number(current.organizationId) !== Number(photo.organizationId)) {
        throw Object.assign(new Error('识别期间照片的位置已变更，请重新打开照片'), { status: 409 });
      }
      if (!facesDao.sameFaceMedia(photo, current)) {
        throw Object.assign(new Error('识别期间照片文件已变更，请刷新后重试'), { status: 409 });
      }
      if (!incomingProvided && !force && await facesDao.countUsablePhotoFaces(conn, photoId, { lock: true })) {
        const faces = await listFacesByPhotoId(photoId, orgId, conn);
        await conn.rollback();
        return { notFound: false, photo, faces, detectApplied: false, detectorMeta: null, message: 'faces loaded from cache' };
      }
      await facesDao.deleteFacesOfPhoto(conn, { photoId, orgId });
      if (await hasProtectedFaces(conn, photoId, orgId)) {
        throw Object.assign(new Error('已保留人工纠正的人脸，请刷新后重试'), { status: 409 });
      }

      if (Array.isArray(facesToSave) && facesToSave.length > 0) {
        const normalizedFaces = facesToSave
          .map((f, i) => normalizeIncomingFace(f, i))
          .filter(Boolean)
          .sort((a, b) => a.faceNo - b.faceNo);

        for (let i = 0; i < normalizedFaces.length; i++) {
          const face = normalizedFaces[i];
          const personId = Number.isFinite(face.personId) ? face.personId : null;
          await facesDao.insertDetectedFace(conn, { photoId, projectId: photo.projectId, orgId, personId,
            faceNo: face.faceNo || (i + 1), left: face.left, top: face.top, width: face.width, height: face.height,
            unit: face.unit, imageWidth: face.imageWidth, imageHeight: face.imageHeight,
            detectionScore: face.detectionScore, qualityScore: face.qualityScore, embedding: face.embedding,
            normalizedEmbedding: face.normalizedEmbedding, modelName: face.modelName, modelVersion: face.modelVersion,
            status: face.status, faceHash: face.faceHash,
            extra: { ...face.extra, recognitionRevision: CURRENT_FACE_REVISION } });
        }
      }

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  const faces = await listFacesByPhotoId(photoId, orgId);
  return {
    notFound: false,
    photo,
    faces,
    detectApplied,
    detectorMeta,
    message: incomingProvided
      ? (hasIncoming ? 'faces saved' : 'faces cleared')
      : (faces.length > 0
        ? `faces detected${detectorMeta && detectorMeta.backend ? ` by ${detectorMeta.backend}` : ''}`
        : `no faces detected${detectorMeta && detectorMeta.backend ? ` by ${detectorMeta.backend}` : ''}`),
  };
}

// Profile decoration runs after the write has committed. Its availability must not change the write receipt.
async function readCommittedProfile(req, orgId, identity) {
  if (req.body?.includeProfiles === false) return undefined;
  try {
    return await buildFaceProfile({ ...identity, orgId, userId: req.user.id, workspace: req.workspace,
      ...profileReadOptions(req) });
  } catch (error) {
    console.warn('[faces] committed profile read unavailable', error.code || error.name);
    return null;
  }
}

async function buildFaceProfile({ faceId, personId, orgId, userId = null, workspace = null, compact = false, reviewCandidates = false, includeAvatar = true, page = 1, pageSize = 24 }) {
  let faceRow = null;
  let targetPersonId = Number.isFinite(Number(personId)) && Number(personId) > 0 ? Number(personId) : null;

  if (parseRecordId(faceId)) {
    faceRow = await getFaceWithPerson(Number(faceId), orgId, workspace, compact, reviewCandidates);
    if (!faceRow) return null;
    targetPersonId = faceRow.person_id ? Number(faceRow.person_id) : null;
  }

  let person = null;
  let relatedPhotos = [];
  let photoPage = null;

  if (targetPersonId) {
    const pParams = [targetPersonId];
    let pSql = `
      SELECT
        id,
        organization_id AS organizationId,
        person_no AS personNo,
        name,
        note,
        alias,
        employee_no AS employeeNo,
        department,
        title,
        email,
        phone,
        tags,
        profile,
        summary,
        importance,
        status,
        merged_into AS mergedInto,
        CASE WHEN EXISTS (SELECT 1 FROM photo_faces cover
          WHERE cover.id = face_persons.cover_face_id AND cover.person_id = face_persons.id
            AND ${usableFaceSql('cover')}) THEN cover_face_id ELSE NULL END AS coverFaceId,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM face_persons
      WHERE id = ?
    `;
    pSql = appendOrgScope(pSql, 'face_persons', orgId, pParams);
    pSql += ' LIMIT 1';
    const pRows = await facesDao.queryRows(pool, { sql: pSql, params: pParams });

    if (pRows && pRows.length) {
      const p = pRows[0];
      person = {
        id: String(p.id),
        personId: String(p.id),
        personNo: p.personNo,
        name: p.name || null,
        personName: p.name || null,
        note: p.note || null,
        alias: p.alias || null,
        employeeNo: p.employeeNo || null,
        department: p.department || null,
        title: p.title || null,
        email: p.email || null,
        phone: p.phone || null,
        tags: safeJsonArray(p.tags),
        profile: safeJsonObject(p.profile),
        summary: p.summary || null,
        importance: Number(p.importance) || 0,
        status: p.status || 'active',
        mergedInto: p.mergedInto ? String(p.mergedInto) : null,
        displayName: [p.name || null, p.department || p.title].filter(Boolean).join(' · ') || null,
        coverFaceId: p.coverFaceId ? String(p.coverFaceId) : null,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      };
      if (compact) {
        photoPage = await relatedPhotosPage(targetPersonId, orgId, userId, workspace, page, pageSize);
        relatedPhotos = photoPage.photos;
      } else {
        relatedPhotos = await listRelatedPhotosByPersonId(targetPersonId, orgId, null, userId, workspace);
      }
    }
  }

  if (!person) {
    if (!faceRow) return null;

    const faceNo = faceRow ? (Number(faceRow.face_no) || 1) : 1;
    person = {
      id: null,
      personId: null,
      personNo: null,
      name: null,
      personName: null,
      note: null,
      displayName: `人脸#${faceNo}`,
    };

    if (faceRow) {
      relatedPhotos = [mapRelatedPhoto({
        id: faceRow.photo_id,
        projectId: faceRow.project_id,
        projectName: null,
        url: faceRow.photo_url,
        thumbUrl: faceRow.photo_thumb_url,
        title: faceRow.photo_title,
        description: faceRow.photo_description,
      }, userId)];
    }
  }

  const face = faceRow ? mapFaceRow(faceRow, compact) : null;
  if (compact && !photoPage) {
    const total = relatedPhotos.length;
    if (page > 1) relatedPhotos = [];
    photoPage = { total, page, pageSize, hasMore: false };
  }
  const displayName = person && person.name
    ? person.name
    : (face ? `人脸#${face.faceNo}` : (person && person.displayName ? person.displayName : '未标注人物'));

  // 人物主图：服务端按 bbox 裁好内联返回，前端直接当头像用（不再下原图 + CSS 缩放）。
  // 优先用人物封面脸；没有则用当前这张脸。失败返回 null，前端回退旧渲染路径。
  let avatarFaceRow = faceRow;
  const coverId = person && person.coverFaceId ? Number(person.coverFaceId) : null;
  if (coverId && (!faceRow || Number(faceRow.id) !== coverId)) {
    const coverRow = await getFaceWithPerson(coverId, orgId, workspace, true);
    if (coverRow) avatarFaceRow = coverRow;
  }
  const avatarDataUrl = includeAvatar && avatarFaceRow ? await getFaceAvatarDataUrl(avatarFaceRow) : null;

  return {
    face,
    ...(reviewCandidates ? { reviewCandidates: await visibleReviewCandidates(pool, faceRow, orgId, workspace) } : {}),
    person: {
      ...(person || {}),
      displayName,
      name: person && person.name ? person.name : null,
      personName: person && person.personName ? person.personName : null,
      personId: person && person.personId ? person.personId : null,
    },
    avatarDataUrl,
    avatarFaceId: avatarFaceRow ? String(avatarFaceRow.id) : null,
    relatedPhotos,
    ...(compact ? { total: photoPage.total, page, pageSize, hasMore: photoPage.hasMore } : { photos: relatedPhotos }),
  };
}

async function sendPhotoFaces(req, res, photoId, orgId) {
  const photo = await facesDao.readFacePhoto(pool, photoId, { orgId });
  if (!photo) return res.status(404).json({ error: 'photo not found' });
  const compact = req.query.compact === '1';
  const faces = await listFacesByPhotoId(photoId, orgId, pool, compact);
  return res.json({ photoId, projectId: photo.projectId || null, faces, total: faces.length, ...(compact ? {} : { list: faces }) });
}

router.get('/faces', requirePermission('photos.view'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    const photoId = req.query.photoId ? Number(req.query.photoId) : null;
    const personId = req.query.personId ? Number(req.query.personId) : null;

    if (photoId && Number.isFinite(photoId) && photoId > 0) {
      return await sendPhotoFaces(req, res, photoId, orgId);
    }

    if (personId && Number.isFinite(personId) && personId > 0) {
      const params = [personId];
      let sql = `
        SELECT pf.*, fp.name AS person_name
        FROM photo_faces pf
        LEFT JOIN face_persons fp ON pf.person_id = fp.id
        JOIN photos p ON p.id = pf.photo_id
        LEFT JOIN projects pr ON pr.id = p.project_id
        WHERE pf.person_id = ? AND ${usableFaceSql('pf')}
      `;
      sql = appendOrgScope(sql, 'pf', orgId, params);
      sql = appendVisiblePhotoScope(sql, req.workspace, params);
      sql += ' ORDER BY pf.created_at DESC, pf.id DESC LIMIT 500';
      const rows = await facesDao.queryRows(pool, { sql, params });
      const faces = (rows || []).map(row => mapFaceRow(row));
      return res.json({ personId: String(personId), faces, list: faces, total: faces.length });
    }

    return res.status(400).json({ error: 'photoId or personId is required' });
  } catch (err) {
    console.error('GET /api/faces error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'GET /api/faces')) return;
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/faces/detect', requirePermission('photos.view'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    const photoId = Number(req.body && req.body.photoId);
    const incomingFaces = Array.isArray(req.body && req.body.faces) ? req.body.faces : null;
    const force = Boolean(req.body && (req.body.force === 1 || req.body.force === true || req.body.force === '1' || req.body.force === 'true'));

    if (!Number.isFinite(photoId) || photoId <= 0) {
      return res.status(400).json({ error: 'photoId is required' });
    }

    const result = await upsertFacesForPhoto({ photoId, orgId, incomingFaces, force });
    if (result.notFound) return res.status(404).json({ error: 'photo not found' });

    return res.json({
      photoId,
      projectId: result.photo.projectId || null,
      faces: result.faces,
      list: result.faces,
      total: result.faces.length,
      detectApplied: result.detectApplied,
      detector: result.detectorMeta || null,
      message: result.message,
    });
  } catch (err) {
    console.error('POST /api/faces/detect error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'POST /api/faces/detect')) return;
    if (detectorErrorResponse(res, err, 'POST /api/faces/detect')) return;
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/faces/label', requirePermission('photos.view'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    const faceId = Number(req.body && req.body.faceId);
    const personIdRaw = req.body && req.body.personId;
    const personNameRaw = req.body && req.body.personName;
    const personName = personNameRaw === undefined || personNameRaw === null ? '' : String(personNameRaw).trim();

    if (!Number.isFinite(faceId) || faceId <= 0) return res.status(400).json({ error: 'faceId is required' });

    const faceRow = await getFaceWithPerson(faceId, orgId, req.workspace, true);
    if (!faceRow) return res.status(404).json({ error: 'face not found' });

    let targetPersonId = null;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const lockedFaces = await facesDao.lockFaceById(conn, { faceId, orgId });
      if (!lockedFaces.length) throw new Error('face not found');
      const reviewing = req.body?.reviewCandidate === true;
      if (reviewing) {
        const candidates = await visibleReviewCandidates(conn, lockedFaces[0], orgId, req.workspace);
        if (!candidates.some(person => person.personId === String(personIdRaw))) {
          await conn.rollback();
          return res.status(409).json({ error: 'FACE_REVIEW_CHANGED', message: '人物归属或候选档案已变更，请重新核对。' });
        }
      }
      if (personIdRaw !== undefined && personIdRaw !== null && String(personIdRaw).trim() !== '') {
        const pid = Number(personIdRaw);
        if (!parseRecordId(personIdRaw)) { await conn.rollback(); return res.status(400).json({error: 'invalid personId'}); }

        const personRow = await facesDao.findPersonIdForLabel(conn, { personId: pid, orgId, appendOrgScope, activeOnly: reviewing });
        if (!personRow) { await conn.rollback(); return res.status(404).json({error: 'person not found'}); }
        targetPersonId = pid;
      } else if (personName) {
        const candidates = await facesDao.findLabelCandidates(conn, { name: personName, orgId });
        if (candidates.length > 1) {
          await conn.rollback();
          return res.status(409).json({ error: 'AMBIGUOUS_PERSON_NAME', message: '找到多份同名人物档案，请先核对要关联的人物。', candidates });
        }
        if (candidates.length) {
          targetPersonId = Number(candidates[0].personId);
        } else {
          const nextNo = await facesDao.nextPersonNoScoped(conn, { orgId, appendOrgScope });
          const ins = await facesDao.insertFacePersonSimple(conn, { orgId, personNo: nextNo, name: personName,
            createdBy: req.user && req.user.id ? Number(req.user.id) : null });
          targetPersonId = ins.insertId;
        }
      }

      await facesDao.setFacePersonStatus(conn, { faceId, personId: targetPersonId,
        status: targetPersonId ? 'confirmed' : 'detected' });
      await recordIdentityFeedback(conn, { orgId, userId: req.user.id, action: 'label',
        assignments: [{ face: lockedFaces[0], personId: targetPersonId, kind: 'explicit' }] });
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }

    const profile = await readCommittedProfile(req, orgId, { faceId });
    return res.json(profile || { ok: true, faceId: String(faceId), personId: targetPersonId == null ? null : String(targetPersonId), profilePending: true });
  } catch (err) {
    console.error('POST /api/faces/label error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'POST /api/faces/label')) return;
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/faces/cluster/config', requirePermission('photos.view'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    if (!Number.isFinite(orgId) || orgId <= 0) {
      return res.status(400).json({ error: 'organization_id is required' });
    }

    const cfg = await getOrgFaceClusterConfig(orgId);
    return res.json({
      organizationId: orgId,
      matchThreshold: cfg && Number.isFinite(Number(cfg.matchThreshold)) ? Number(cfg.matchThreshold) : null,
      source: cfg && cfg.source ? cfg.source : 'env',
      updatedAt: cfg && cfg.updatedAt ? cfg.updatedAt : null,
      minThreshold: MIN_THRESHOLD,
      maxThreshold: MAX_THRESHOLD,
    });
  } catch (err) {
    console.error('GET /api/faces/cluster/config error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'GET /api/faces/cluster/config')) return;
    if (isMissingConfigTableError(err)) {
      return res.status(503).json({
        error: 'FACE_CONFIG_SCHEMA_NOT_READY',
        message: 'Face cluster config schema is not ready. Please run database migrations first.',
      });
    }
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/faces/:faceId/avatar', requirePermission('photos.view'), async (req, res) => {
  try {
    const faceId = Number(req.params.faceId);
    if (!Number.isSafeInteger(faceId) || faceId <= 0) return res.status(400).json({ error: 'invalid faceId' });
    const row = await getFaceWithPerson(faceId, getOrgIdFromReq(req), req.workspace, true);
    if (!row) return res.status(404).json({ error: 'face not found' });
    res.set('Cache-Control', 'private, no-store');
    return res.json({ faceId: String(faceId), avatarDataUrl: await getFaceAvatarDataUrl(row) });
  } catch (err) {
    if (schemaErrorResponse(res, err, 'GET /api/faces/:faceId/avatar')) return;
    return res.status(500).json({ error: 'Internal server error' });
  }
});

async function readFaceProfile(req, res) {
  try {
    const rawFaceId = req.params.faceId ?? req.query.faceId;
    const faceId = parseRecordId(rawFaceId);
    if (rawFaceId != null && !faceId) return res.status(400).json({error:'invalid faceId'});
    const personId = faceId ? null : parseRecordId(req.query.personId);
    if (!faceId && !personId) return res.status(400).json({error:'faceId or personId is required'});
    const reviewCandidates = Boolean(faceId && req.facePermissions?.manage && req.query.reviewCandidates === '1');
    const profile = await buildFaceProfile({ faceId, personId, orgId:getOrgIdFromReq(req), reviewCandidates,
      userId:req.user.id, workspace:req.workspace, ...profileReadOptions(req) });
    if (!profile) return res.status(404).json({error: faceId ? 'face not found' : 'person not found'});
    return res.json(profile);
  } catch (err) {
    console.error('GET face profile error:', err);
    if (schemaErrorResponse(res, err, 'GET face profile')) return;
    return res.status(500).json({error:'Internal server error'});
  }
}

router.get('/faces/person', requirePermission('photos.view'), readFaceProfile);
router.get('/faces/profile', requirePermission('photos.view'), readFaceProfile);
router.get('/faces/:faceId/person', requirePermission('photos.view'), readFaceProfile);
router.get('/faces/:faceId', requirePermission('photos.view'), readFaceProfile);

router.get('/persons', requirePermission('faces.view'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    if (!Number.isFinite(orgId) || orgId <= 0) {
      return res.json({ list: [], total: 0, page: 1, pageSize: 20, hasMore: false });
    }

    let page = Number(req.query.page || 1);
    let pageSize = Number(req.query.pageSize || req.query.limit || 20);
    if (!Number.isFinite(page) || page <= 0) page = 1;
    if (!Number.isFinite(pageSize) || pageSize <= 0) pageSize = 20;
    pageSize = Math.max(1, Math.min(100, Math.floor(pageSize)));
    const offset = (Math.floor(page) - 1) * pageSize;

    const q = req.query.q ? String(req.query.q).trim() : '';
    const where = ['fp.organization_id = ?', `EXISTS (SELECT 1 FROM photo_faces active
      WHERE active.person_id = fp.id AND ${usableFaceSql('active')})`];
    const params = [orgId];
    if (q) {
      const like = `%${q}%`;
      where.push(`(fp.name LIKE ? OR fp.note LIKE ? OR fp.alias LIKE ? OR fp.employee_no LIKE ?
        OR fp.department LIKE ? OR fp.title LIKE ? OR CAST(fp.id AS CHAR) LIKE ? OR CAST(fp.person_no AS CHAR) LIKE ?)`);
      params.push(like, like, like, like, like, like, like, like);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const countRows = await facesDao.queryRows(pool, { sql: `SELECT COUNT(*) AS total FROM face_persons fp ${whereSql}`, params });
    const total = countRows && countRows[0] ? Number(countRows[0].total) || 0 : 0;

    const rows = await facesDao.queryRows(pool, { sql:
      `SELECT
         fp.id,
         fp.person_no AS personNo,
         fp.name,
         fp.note,
         fp.alias,
         fp.employee_no AS employeeNo,
         fp.department,
         fp.title,
         fp.importance,
         fp.status,
         fp.tags,
         fp.summary,
         CASE WHEN EXISTS (SELECT 1 FROM photo_faces cover
           WHERE cover.id = fp.cover_face_id AND cover.person_id = fp.id AND ${usableFaceSql('cover')})
           THEN fp.cover_face_id ELSE NULL END AS coverFaceId,
         fp.created_at AS createdAt,
         fp.updated_at AS updatedAt,
         (SELECT COUNT(*) FROM photo_faces pf WHERE pf.person_id = fp.id AND ${usableFaceSql('pf')}) AS faceCount
       FROM face_persons fp
       ${whereSql}
       ORDER BY fp.updated_at DESC, fp.id DESC
       LIMIT ? OFFSET ?`,
      params: [...params, pageSize, offset] });

    const list = (rows || []).map((r) => ({
      id: String(r.id),
      personId: String(r.id),
      personNo: r.personNo || null,
      name: r.name || null,
      note: r.note || null,
      alias: r.alias || null,
      employeeNo: r.employeeNo || null,
      department: r.department || null,
      title: r.title || null,
      importance: Number(r.importance) || 0,
      status: r.status || 'active',
      tags: safeJsonArray(r.tags),
      summary: r.summary || null,
      displayName: [r.name, r.department || r.title].filter(Boolean).join(' · ') || null,
      coverFaceId: r.coverFaceId ? String(r.coverFaceId) : null,
      faceCount: Number(r.faceCount) || 0,
      createdAt: r.createdAt || null,
      updatedAt: r.updatedAt || null,
    }));

    return res.json({
      list,
      persons: list,
      total,
      page,
      pageSize,
      hasMore: offset + list.length < total,
      q,
    });
  } catch (err) {
    console.error('GET /api/persons error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'GET /api/persons')) return;
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/persons/merge', requirePermission('faces.merge'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    if (!Number.isFinite(orgId) || orgId <= 0) return res.status(400).json({ error: 'organization_id is required' });

    const body = req.body || {};
    const targetPersonId = parseRecordId(body.targetPersonId ?? body.toPersonId);
    if (!Number.isFinite(targetPersonId) || targetPersonId <= 0) {
      return res.status(400).json({ error: 'targetPersonId is required' });
    }

    const rawSources = body.sourcePersonIds ?? body.fromPersonIds ?? body.sourcePersonId ?? body.fromPersonId;
    const sourcePersonIds = recordIds(rawSources)
      .filter((id) => id !== targetPersonId);
    if (!sourcePersonIds.length) {
      return res.status(400).json({ error: 'at least one source person id is required' });
    }

    const conn = await pool.getConnection();
    let movedFaces = 0;
    let deletedPersons = 0;
    try {
      await conn.beginTransaction();

      const target = await facesDao.lockPerson(conn, { orgId, personId: targetPersonId });
      if (!target) throw new Error('target person not found');

      const sourceRows = await facesDao.lockPersons(conn, { orgId, personIds: sourcePersonIds });
      const foundSources = new Set(sourceRows.map((x) => Number(x.id)));
      const missing = sourcePersonIds.filter((id) => !foundSources.has(id));
      if (missing.length) {
        throw new Error(`source person not found: ${missing.join(',')}`);
      }

      const feedbackFaces = await facesDao.lockFacesOfPersons(conn, { orgId,
        personIds: [targetPersonId, ...sourcePersonIds] });
      const referenceIds = new Set(recordIds(body.referenceFaceIds || []));
      const ownedIds = new Set(feedbackFaces.map((face) => Number(face.id)));
      if ([...referenceIds].some((id) => !ownedIds.has(id))) {
        throw Object.assign(new Error('reference face does not belong to merged persons'), { status: 400 });
      }

      movedFaces = await facesDao.moveFacesToPerson(conn, { orgId, targetPersonId, sourcePersonIds });
      await remapMergedFeedback(conn, orgId, targetPersonId, sourcePersonIds);
      await recordIdentityFeedback(conn, { orgId, userId: req.user.id, action: 'merge',
        details: { targetPersonId, sourcePersonIds,
          ...(body.referenceSelection === 'manual' ? { referenceSelection: 'manual' } : {}) },
        assignments: feedbackFaces.map((face) => ({ face, personId: targetPersonId,
          kind: body.referenceSelection === 'manual' && referenceIds.has(Number(face.id)) ? 'explicit' : 'group' })),
      });

      const mergedName = target.name || ((sourceRows || []).map((r) => (r.name ? String(r.name).trim() : '')).find(Boolean) || null);
      const mergedNoteParts = [];
      if (target.note) mergedNoteParts.push(String(target.note).trim());
      mergedNoteParts.push(`merged from: ${sourcePersonIds.join(',')}`);
      const mergedNote = mergedNoteParts.filter(Boolean).join(' | ').slice(0, 2000) || null;

      let coverFaceId = ownedIds.has(Number(target.coverFaceId)) ? Number(target.coverFaceId) : null;
      if (!Number.isFinite(coverFaceId) || coverFaceId <= 0) {
        const sourceCover = (sourceRows || []).map((r) => Number(r.coverFaceId)).find((n) => ownedIds.has(n));
        if (sourceCover) coverFaceId = sourceCover;
      }
      if (!Number.isFinite(coverFaceId) || coverFaceId <= 0) {
        const candidateId = await facesDao.pickBestFaceId(conn, targetPersonId, orgId);
        coverFaceId = candidateId ? Number(candidateId) : null;
      }

      await facesDao.updatePersonMeta(conn, { orgId, personId: targetPersonId, name: mergedName,
        note: mergedNote, coverFaceId });
      deletedPersons = await facesDao.deletePersons(conn, { orgId, personIds: sourcePersonIds });

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    const profile = await readCommittedProfile(req, orgId, { personId: targetPersonId });
    return res.json({
      ok: true,
      organizationId: orgId,
      targetPersonId: String(targetPersonId),
      sourcePersonIds: sourcePersonIds.map(String),
      movedFaces,
      deletedPersons,
      profile,
    });
  } catch (err) {
    console.error('POST /api/persons/merge error:', err && err.stack ? err.stack : err);
    if (err.status === 400) return res.status(400).json({ error: err.message });
    if (schemaErrorResponse(res, err, 'POST /api/persons/merge')) return;
    if (err && err.message && (String(err.message).includes('person not found'))) {
      return res.status(404).json({ error: err.message });
    }
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------------------------------------------------------------------------
// 系统认错人了？——人物拆分。两个人被聚簇误判成同一个 face_persons 时，
// 用户标出"不是这个人"的种子脸，后端用 embedding 把该人物名下所有脸
// 重新二分：贴近种子的搬去新人物，其余留下。preview 只算不写，split 落库。
// ---------------------------------------------------------------------------
const { splitFacesBySeeds } = require('../lib/face_person_split');

const SPLIT_GRID_AVATAR_SIZE = 112;      // 选择器/预览网格用小头像，省流量
const SPLIT_MAX_PREVIEW_AVATARS = 240;   // 预览最多现场裁多少张头像，超出的回退照片缩略图
const SPLIT_AVATAR_CONCURRENCY = 6;

const SPLIT_PREVIEW_LIMIT = 5000;

async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  const workers = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
    while (idx < items.length) {
      const i = idx++;
      try {
        out[i] = await fn(items[i], i);
      } catch (e) {
        out[i] = null;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

// 网格头像优先用缩略图裁（省下载），缩略图缺失才回退原图
async function splitGridAvatar(row) {
  if (!row) return null;
  const preferThumb = { ...row, photo_url: row.photo_thumb_url || row.photo_url };
  return getFaceAvatarDataUrl(preferThumb, SPLIT_GRID_AVATAR_SIZE);
}

function toSplitFaceItem(row, score, userId = null) {
  const item = {
    faceId: String(row.id),
    photoId: row.photo_id,
    photoTitle: row.photo_title || row.photo_description || null,
    projectId: row.photo_project_id || row.project_id || null,
    projectName: row.project_name || null,
    thumbUrl: row.photo_thumb_url ? buildMediaUrl(row.photo_thumb_url, { userId, photoId: row.photo_id })
      : (row.photo_url ? buildMediaUrl(row.photo_url, { userId, photoId: row.photo_id }) : null),
    status: row.status || 'detected',
    createdAt: row.created_at || null,
    avatarDataUrl: null,
    thumbnailRegion: thumbnailRegion(row),
  };
  if (score) {
    item.scoreSeed = Number(Number(score.scoreSeed).toFixed(4));
    item.scoreKeep = Number(Number(score.scoreKeep).toFixed(4));
    item.isSeed = Boolean(score.isSeed);
    item.hasEmbedding = Boolean(score.hasEmbedding);
  }
  return item;
}

async function attachAvatars(items, rowsById, budget) {
  let remaining = Math.max(0, Number(budget) || 0);
  const need = items.filter((it) => rowsById.has(Number(it.faceId)) && remaining-- > 0);
  const avatars = await mapWithConcurrency(need, SPLIT_AVATAR_CONCURRENCY, async (it) => {
    const av = await splitGridAvatar(rowsById.get(Number(it.faceId)));
    it.avatarDataUrl = av;
    return av;
  });
  return avatars.filter(Boolean).length;
}

async function getPersonRow(connOrPool, personId, orgId, lock = false) {
  const params = [personId];
  let sql = 'SELECT id, person_no, name, note, cover_face_id FROM face_persons WHERE id = ?';
  sql = appendOrgScope(sql, 'face_persons', orgId, params);
  sql += ' LIMIT 1';
  if (lock) sql += ' FOR UPDATE';
  const [rows] = await connOrPool.query(sql, params);
  return rows && rows.length ? rows[0] : null;
}

// 拆分选择器：该人物名下所有脸（分页 + 服务端裁好的头像），用于人工勾种子
router.get('/persons/:personId/faces', requirePermission('faces.view'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    const personId = parseRecordId(req.params.personId);
    if (!Number.isFinite(personId) || personId <= 0) return res.status(400).json({ error: 'invalid personId' });

    const compact = req.query.compact === '1';
    const page = Math.min(parseRecordId(req.query.page) || 1, 1000000);
    const pageSize = Math.max(compact ? 1 : 12, Math.min(120, parseRecordId(req.query.pageSize) || 48));
    const offset = (page - 1) * pageSize;
    const scope = personFaceScope(personId, orgId, req.workspace);
    const [pageRows, total] = await Promise.all([
      facesDao.listPersonFacePage(pool, scope, pageSize, offset, req.query.order),
      facesDao.countPersonFaces(pool, scope),
    ]);
    const items = pageRows.map((row) => toSplitFaceItem(row, null, req.user.id));
    await attachAvatars(items, new Map(pageRows.map((r) => [Number(r.id), r])), pageSize);

    return res.json({
      personId: String(personId),
      page: Math.floor(page),
      pageSize,
      total,
      hasMore: offset + items.length < total,
      faces: items,
      ...(compact ? {} : { list: items }),
    });
  } catch (err) {
    console.error('GET /api/persons/:personId/faces error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'GET /api/persons/:personId/faces')) return;
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// 拆分预览（不落库）：种子脸 vs 其余脸各建 profile，逐脸判"跟谁走"
router.post('/persons/:personId/split-preview', requirePermission('faces.merge'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    const personId = parseRecordId(req.params.personId);
    if (!Number.isFinite(personId) || personId <= 0) return res.status(400).json({ error: 'invalid personId' });

    const person = await getPersonRow(pool, personId, orgId);
    if (!person) return res.status(404).json({ error: 'person not found' });

    const seedFaceIds = recordIds(req.body && req.body.seedFaceIds);
    if (!seedFaceIds.length) return res.status(400).json({ error: 'seedFaceIds is required' });

    if (seedFaceIds.length >= SPLIT_PREVIEW_LIMIT) return res.status(400).json({ error: '单次拆分预览最多可选择 4999 张种子人脸' });
    const scope = personFaceScope(personId, orgId, req.workspace);
    const [rows, visibleTotal] = await Promise.all([
      facesDao.listSplitPreviewFaces(pool, scope, seedFaceIds, SPLIT_PREVIEW_LIMIT),
      facesDao.countPersonFaces(pool, scope),
    ]);
    if (rows.length < 2) return res.status(400).json({ error: '该人物脸太少，无法拆分' });

    const ownedIds = new Set(rows.map((r) => Number(r.id)));
    const foreign = seedFaceIds.filter((id) => !ownedIds.has(id));
    if (foreign.length) {
      return res.status(400).json({ error: `these faces do not belong to person ${personId}: ${foreign.join(',')}` });
    }
    if (seedFaceIds.length >= rows.length) {
      return res.status(400).json({ error: '不能把该人物所有脸都标为认错，至少留一张' });
    }

    const result = splitFacesBySeeds(rows, seedFaceIds);
    const moveItems = result.move.map((r) => toSplitFaceItem(r, result.scoreOf.get(Number(r.id)), req.user.id));
    const keepItems = result.keep.map((r) => toSplitFaceItem(r, result.scoreOf.get(Number(r.id)), req.user.id));
    const undecidedItems = result.undecided.map((r) => toSplitFaceItem(r, result.scoreOf.get(Number(r.id)), req.user.id));

    // 头像预算：优先种子+搬走组（用户重点核对），其次判不了的，最后保留组
    await attachAvatars(
      [...moveItems, ...undecidedItems, ...keepItems],
      result.rowsById,
      SPLIT_MAX_PREVIEW_AVATARS
    );

    return res.json({
      ok: true,
      personId: String(personId),
      margin: result.margin,
      stats: {
        totalFaces: rows.length,
        visibleTotal,
        seedCount: result.seeds.length,
        moveCount: moveItems.length,
        keepCount: keepItems.length,
        undecidedCount: undecidedItems.length,
      },
      moveFaces: moveItems,
      keepFaces: keepItems,
      undecidedFaces: undecidedItems,
    });
  } catch (err) {
    if (err?.status === 400) return res.status(400).json({error:err.message});
    console.error('POST /api/persons/:personId/split-preview error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'POST /api/persons/:personId/split-preview')) return;
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// 执行拆分：moveFaceIds 搬去新建人物，原人物保留身份/姓名
router.post('/persons/:personId/split', requirePermission('faces.merge'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    if (!Number.isFinite(orgId) || orgId <= 0) return res.status(400).json({ error: 'organization_id is required' });
    const personId = parseRecordId(req.params.personId);
    if (!Number.isFinite(personId) || personId <= 0) return res.status(400).json({ error: 'invalid personId' });

    const body = req.body || {};
    const moveFaceIds = recordIds(body.moveFaceIds);
    if (!moveFaceIds.length) return res.status(400).json({ error: 'moveFaceIds is required' });
    const movedIdSet = new Set(moveFaceIds);
    const seedFaceIds = recordIds(body.seedFaceIds || []);
    if (seedFaceIds.some((id) => !movedIdSet.has(id))) {
      return res.status(400).json({ error: 'seed faces must be included in moved faces' });
    }
    const keepIds = recordIds(body.keepFaceIds || []);
    const adjustedFaceIds = recordIds(body.adjustedFaceIds || []);
    const keepSet = new Set(keepIds);
    if (adjustedFaceIds.some(id => !movedIdSet.has(id) && !keepSet.has(id))) {
      return res.status(400).json({ error: '手动调整的人脸必须在此次拆分分组内' });
    }
    if (keepIds.some(id => movedIdSet.has(id)) || moveFaceIds.length + keepIds.length > SPLIT_PREVIEW_LIMIT) {
      return res.status(400).json({ error: '拆分分组无效，请重新预览' });
    }
    const newPersonName = body.newPersonName !== undefined && body.newPersonName !== null
      ? String(body.newPersonName).trim().slice(0, 80)
      : '';
    if (newPersonName) {
      const dupParams = [newPersonName, personId];
      let dupSql = `SELECT id FROM face_persons WHERE name = ? AND id <> ?
        AND EXISTS (SELECT 1 FROM photo_faces active
          WHERE active.person_id = face_persons.id AND ${usableFaceSql('active')})`;
      dupSql = appendOrgScope(dupSql, 'face_persons', orgId, dupParams);
      dupSql += ' LIMIT 1';
      const dupRows = await facesDao.queryRows(pool, { sql: dupSql, params: dupParams });
      if (dupRows && dupRows.length) return res.status(409).json({
        error: 'person name already exists',
        message: '该姓名已被其他有效人物使用，请先搜索并确认是否需要合并人物。',
        existingPersonId: String(dupRows[0].id),
      });
    }

    const conn = await pool.getConnection();
    let newPersonId = null;
    let movedFaces = 0;
    try {
      await conn.beginTransaction();

      const person = await getPersonRow(conn, personId, orgId, true);
      if (!person) throw Object.assign(new Error('person not found'), { status: 404 });

      const scope = personFaceScope(personId, orgId, req.workspace);
      const rows = await facesDao.lockSplitAssignments(conn, scope, [...moveFaceIds, ...keepIds]);
      const ownedIds = new Set((rows || []).map((r) => Number(r.id)));
      const foreign = moveFaceIds.filter((id) => !ownedIds.has(id));
      if (foreign.length) {
        throw Object.assign(new Error(`these faces do not belong to person ${personId}: ${foreign.join(',')}`), { status: 400 });
      }
      if (keepIds.some(id => !ownedIds.has(id))) {
        throw Object.assign(new Error('部分人物归属已变更，请重新预览'), { status: 409 });
      }
      if (!keepIds.length && moveFaceIds.length >= await facesDao.countPersonFaces(conn, scope)) {
        throw Object.assign(new Error('至少保留一张脸给原人物；如果想整体改名请用重命名'), { status: 400 });
      }

      const nextNo = await facesDao.nextPersonNo(conn, orgId);
      const ins = await facesDao.insertFacePerson(conn, { orgId, personNo: nextNo, name: newPersonName,
        note: `split from #${personId}`, createdBy: req.user && req.user.id ? Number(req.user.id) : null });
      newPersonId = ins.insertId;

      // 逐脸合并 extra（记录拆分来源，方便审计/回滚定位）
      for (const mr of rows) {
        if (!movedIdSet.has(Number(mr.id))) continue;
        const extra = parseJsonMaybe(mr.extra);
        const mergedExtra = JSON.stringify({
          ...(extra && typeof extra === 'object' ? extra : {}),
          splitFromPersonId: personId,
          splitToPersonId: newPersonId,
          splitAt: new Date().toISOString(),
        });
        movedFaces += await facesDao.reassignFace(conn, { faceId: mr.id, fromPersonId: personId,
          toPersonId: newPersonId, orgId, extra: mergedExtra });
      }
      const explicitMoves = new Set([...seedFaceIds, ...adjustedFaceIds.filter(id => movedIdSet.has(id))]);
      const feedbackEventId = await recordIdentityFeedback(conn, { orgId, userId: req.user.id, action: 'split',
        details: { originalPersonId: personId, newPersonId, seedFaceIds, adjustedFaceIds },
        assignments: rows.map((face) => ({ face,
          personId: movedIdSet.has(Number(face.id)) ? newPersonId : personId,
          kind: explicitMoves.has(Number(face.id)) ? 'explicit' : 'group' })),
      });
      await recordSeparation(conn, orgId, personId, newPersonId, feedbackEventId);

      // 封面：新人物取搬走组里检测分最高的一张；原人物封面若被搬走则用剩余最好的一张补上
      const newCoverId = await facesDao.pickBestFaceId(conn, newPersonId, orgId);
      if (newCoverId) await facesDao.setPersonCover(conn, newPersonId, newCoverId);

      const oldCoverId = person.cover_face_id ? Number(person.cover_face_id) : null;
      if (oldCoverId && movedIdSet.has(oldCoverId)) {
        const replacementId = await facesDao.pickBestFaceId(conn, personId, orgId);
        await facesDao.setPersonCover(conn, personId, replacementId);
      }

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    const [originalProfile, newPersonProfile] = await Promise.all([
      readCommittedProfile(req, orgId, { personId }),
      readCommittedProfile(req, orgId, { personId: newPersonId }),
    ]);

    return res.json({
      ok: true,
      organizationId: orgId,
      originalPersonId: String(personId),
      newPersonId: String(newPersonId),
      movedFaces,
      original: originalProfile,
      newPerson: newPersonProfile,
    });
  } catch (err) {
    console.error('POST /api/persons/:personId/split error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'POST /api/persons/:personId/split')) return;
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.patch('/persons/:personId', requirePermission('faces.label'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    const personId = parseRecordId(req.params.personId);
    if (!Number.isFinite(personId) || personId <= 0) return res.status(400).json({ error: 'invalid personId' });

    const body = req.body || {};
    const text = (value, max) => {
      if (value === undefined) return undefined;
      const out = value === null ? '' : String(value).trim();
      if (out.length > max) throw Object.assign(new Error(`字段过长（最多 ${max} 字）`), { status: 400 });
      return out;
    };
    const personName = text(body.personName, 120);
    if (personName !== undefined && !personName) return res.status(400).json({ error: 'personName is required' });
    const employeeNo = text(body.employeeNo, 64);
    const department = text(body.department, 120);
    const title = text(body.title, 120);
    const alias = text(body.alias, 255);
    const email = text(body.email, 255);
    const phone = text(body.phone, 64);
    const summary = text(body.summary, 4000);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: '邮箱格式不正确' });
    const importance = body.importance === undefined ? undefined : Number(body.importance);
    if (importance !== undefined && (!Number.isInteger(importance) || importance < 0 || importance > 3)) {
      return res.status(400).json({ error: 'importance 取值 0-3' });
    }
    const cleanJson = (value, label) => {
      if (value === undefined) return undefined;
      if (value === null || value === '') return null;
      const data = typeof value === 'string' ? (() => { try { return JSON.parse(value); } catch { return null; } })() : value;
      if (data === null || typeof data !== 'object') throw Object.assign(new Error(label + '需要是 JSON'), { status: 400 });
      return JSON.stringify(data);
    };
    const tags = body.tags === undefined ? undefined
      : Array.isArray(body.tags) ? JSON.stringify(body.tags.map(t => String(t).trim()).filter(Boolean).slice(0, 20))
        : cleanJson(body.tags, 'tags');
    const profileJson = cleanJson(body.profile, 'profile');

    const fields = { name: personName, employee_no: employeeNo, department, title, alias, email, phone, summary,
      tags, profile: profileJson, importance, note: text(body.note, 4000) };
    if (Object.values(fields).every(value => value === undefined)) {
      return res.status(400).json({ error: '没有可更新的字段' });
    }
    const updated = await facesDao.updatePersonProfile(pool, { personId, orgId, userId: req.user.id, fields });
    if (updated.missing) return res.status(404).json({ error: 'person not found' });
    if (updated.conflictId) {
      return res.status(409).json({ error: 'person identity already exists', existingPersonId: String(updated.conflictId),
        message: '已有同名档案，现有学工号或部门无法区分。请核对人物，或补充不同的学工号或部门。' });
    }

    const profile = await readCommittedProfile(req, orgId, { personId });
    return res.json(profile || { ok: true, personId: String(personId), profilePending: true });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    if (err.code === 'ER_LOCK_DEADLOCK' || err.code === 'ER_LOCK_WAIT_TIMEOUT') {
      return res.status(409).json({ error: 'PROFILE_EDIT_CONFLICT', message: '人物资料正在被其他编辑更新，请重试。' });
    }
    console.error('PATCH /api/persons/:personId error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'PATCH /api/persons/:personId')) return;
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/persons/:personId', requirePermission('photos.view'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    const personId = parseRecordId(req.params.personId);
    if (!Number.isFinite(personId) || personId <= 0) return res.status(400).json({ error: 'invalid personId' });

    const profile = await buildFaceProfile({ faceId: null, personId, orgId, userId: req.user.id, workspace: req.workspace, ...profileReadOptions(req) });
    if (!profile) return res.status(404).json({ error: 'person not found' });
    return res.json(profile);
  } catch (err) {
    console.error('GET /api/persons/:personId error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'GET /api/persons/:personId')) return;
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/persons/:personId/photos', requirePermission('photos.view'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    const personId = parseRecordId(req.params.personId);
    const all = String(req.query.all || '').trim().toLowerCase();
    const useAll = all === '1' || all === 'true' || all === 'yes' || all === 'y';
    const limit = useAll ? null : (req.query.limit ? Number(req.query.limit) : 200);
    if (!Number.isFinite(personId) || personId <= 0) return res.status(400).json({ error: 'invalid personId' });

    if (req.query.page !== undefined || req.query.pageSize !== undefined) {
      const { page, pageSize } = profileReadOptions(req);
      const result = await relatedPhotosPage(personId, orgId, req.user.id, req.workspace, page, pageSize);
      return res.json({ personId: String(personId), ...result });
    }

    const photos = await listRelatedPhotosByPersonId(personId, orgId, limit, req.user.id, req.workspace);
    return res.json({ personId: String(personId), photos, list: photos, total: photos.length });
  } catch (err) {
    console.error('GET /api/persons/:personId/photos error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'GET /api/persons/:personId/photos')) return;
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Aliases for current frontend detection calls.
// This path inherits the same photo access, face-search grant and audit checks as face records.
router.get('/photos/:photoId/faces/observations', requirePermission('photos.view'), async (req, res) => {
  try {
    const profiles = require('../lib/photo_person_observations');
    if (!profiles.enabled()) return res.json({ status: 'disabled', people: [] });
    const photoId = Number(req.params.photoId);
    const faces = await profiles.loadPhotoFaces([photoId], pool, getOrgIdFromReq(req));
    const observations = await profiles.readObservations(faces);
    return res.json({ photoId, status: observations.size < faces.length ? 'incomplete' : 'done',
      people: profiles.presentPeople(faces, observations) });
  } catch (err) {
    if (schemaErrorResponse(res, err, 'GET /api/photos/:photoId/faces/observations')) return;
    return res.status(500).json({ error: 'PERSON_OBSERVATIONS_UNAVAILABLE' });
  }
});

router.get('/photos/:photoId/faces', requirePermission('photos.view'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    const photoId = Number(req.params.photoId);
    if (!Number.isFinite(photoId) || photoId <= 0) return res.status(400).json({ error: 'invalid photoId' });

    if (String(req.query.detect || '') === '1' || String(req.query.detect || '').toLowerCase() === 'true') {
      const result = await upsertFacesForPhoto({ photoId, orgId, incomingFaces: null, force: false });
      if (result.notFound) return res.status(404).json({ error: 'photo not found' });
      return res.json({
        photoId,
        projectId: result.photo.projectId || null,
        faces: result.faces,
        list: result.faces,
        total: result.faces.length,
        detectApplied: result.detectApplied,
        detector: result.detectorMeta || null,
        message: result.message,
      });
    }

    return await sendPhotoFaces(req, res, photoId, orgId);
  } catch (err) {
    console.error('GET /api/photos/:photoId/faces error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'GET /api/photos/:photoId/faces')) return;
    if (detectorErrorResponse(res, err, 'GET /api/photos/:photoId/faces')) return;
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/photos/:photoId/faces/detect', requirePermission('photos.view'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    const photoId = Number(req.params.photoId);
    const incomingFaces = Array.isArray(req.body && req.body.faces) ? req.body.faces : null;
    const force = Boolean(req.body && (req.body.force === 1 || req.body.force === true || req.body.force === '1' || req.body.force === 'true'));

    if (!Number.isFinite(photoId) || photoId <= 0) {
      return res.status(400).json({ error: 'photoId is required' });
    }

    const result = await upsertFacesForPhoto({ photoId, orgId, incomingFaces, force });
    if (result.notFound) return res.status(404).json({ error: 'photo not found' });

    return res.json({
      photoId,
      projectId: result.photo.projectId || null,
      faces: result.faces,
      list: result.faces,
      total: result.faces.length,
      detectApplied: result.detectApplied,
      detector: result.detectorMeta || null,
      message: result.message,
    });
  } catch (err) {
    console.error('POST /api/photos/:photoId/faces/detect error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'POST /api/photos/:photoId/faces/detect')) return;
    if (detectorErrorResponse(res, err, 'POST /api/photos/:photoId/faces/detect')) return;
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/photos/:photoId/faces', requirePermission('photos.view'), async (req, res) => {
  try {
    const orgId = getOrgIdFromReq(req);
    const photoId = Number(req.params.photoId);
    const incomingFaces = Array.isArray(req.body && req.body.faces) ? req.body.faces : null;
    const force = Boolean(req.body && (req.body.force === 1 || req.body.force === true || req.body.force === '1' || req.body.force === 'true'));

    if (!Number.isFinite(photoId) || photoId <= 0) {
      return res.status(400).json({ error: 'photoId is required' });
    }

    const result = await upsertFacesForPhoto({ photoId, orgId, incomingFaces, force });
    if (result.notFound) return res.status(404).json({ error: 'photo not found' });

    return res.json({
      photoId,
      projectId: result.photo.projectId || null,
      faces: result.faces,
      list: result.faces,
      total: result.faces.length,
      detectApplied: result.detectApplied,
      detector: result.detectorMeta || null,
      message: result.message,
    });
  } catch (err) {
    console.error('POST /api/photos/:photoId/faces error:', err && err.stack ? err.stack : err);
    if (schemaErrorResponse(res, err, 'POST /api/photos/:photoId/faces')) return;
    if (detectorErrorResponse(res, err, 'POST /api/photos/:photoId/faces')) return;
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// ---------------------------------------------------------------------------
// 拍照找我：上传单人照 → 检测 → 在相册/分享范围内按人脸相似度找本人照片。
// 自拍只在内存中解码，随后交给已配置的模型服务。
// ---------------------------------------------------------------------------
const multer = require('multer');
const { findMe, FindMeError, checkRateLimit } = require('../lib/find_me');
const findMeUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }).single('photo');

function findMeErrorResponse(res, err) {
  if (sendWorkspaceError(res, err)) return res;
  if (err instanceof FindMeError) {
    return res.status(err.status).json({ error: err.code, ...(err.extra || {}) });
  }
  console.error('[find-me] error:', err && err.stack ? err.stack : err);
  return res.status(500).json({ error: 'Internal server error' });
}

async function requireFindMeShare(code, projectId) {
  const share = await facesDao.findShareLinkByCode(pool, code);
  if (!share) throw new FindMeError(404, 'NOT_FOUND');
  if (share.revoked_at) throw new FindMeError(410, 'REVOKED');
  if (isPublicShareExpired(share)) throw new FindMeError(410, 'EXPIRED');

  if (share.folder_share_id) {
    const folder = await findPublicFolderAccess(pool, share, projectId);
    if (!folder) throw new FindMeError(404, 'NOT_FOUND');
    if (folder.revoked_at) throw new FindMeError(410, 'REVOKED');
    if (Number(folder.expired)) throw new FindMeError(410, 'EXPIRED');
    if (!Number(folder.albumAvailable)) throw new FindMeError(404, 'NOT_FOUND');
  } else if (!['collection', 'project'].includes(share.share_type)) {
    throw new FindMeError(400, 'UNSUPPORTED_SHARE_TYPE');
  } else if (share.share_type === 'project' && projectId != null && projectId !== Number(share.project_id)) {
    throw new FindMeError(404, 'NOT_FOUND');
  }
  return share;
}

// 登录态：在指定相册里找我
router.post('/faces/find-me', requirePermission('photos.view'), (req, res) => {
  findMeUpload(req, res, async (mErr) => {
    if (mErr) return res.status(400).json({ error: mErr.code === 'LIMIT_FILE_SIZE' ? 'FILE_TOO_LARGE' : 'UPLOAD_FAILED' });
    try {
      if (!await checkRateLimit(req.ip)) return res.status(429).json({ error: 'RATE_LIMITED' });
      const projectId = Number(req.body && req.body.projectId);
      if (!Number.isFinite(projectId) || projectId <= 0) return res.status(400).json({ error: 'projectId is required' });
      const project = await requireProjectAccess(req, projectId, 'read');
      const workspace = await resolveWorkspace(req);
      const orgId = getOrgIdFromReq(req);
      const recheckAccess = async () => {
        // Workspace state is cached on the request. Resolve it fresh after inference.
        const currentRequest = { user: req.user, get: req.get.bind(req) };
        const currentProject = await requireProjectAccess(currentRequest, projectId, 'read').catch(error => {
          if (error.code === 'UNIT_FORBIDDEN') throw new FindMeError(404, 'PROJECT_NOT_FOUND');
          throw error;
        });
        const currentWorkspace = await resolveWorkspace(currentRequest);
        if (currentProject.unit_id !== project.unit_id || currentWorkspace.unitId !== workspace.unitId
          || currentWorkspace.ownPhotosOnly !== workspace.ownPhotosOnly || currentWorkspace.enabled !== workspace.enabled) {
          throw new FindMeError(404, 'PROJECT_NOT_FOUND');
        }
      };
      const result = await findMe(req.file && req.file.buffer,
        { projectId, orgId, unitId: project.unit_id || null,
          photographerId: workspace.ownPhotosOnly ? workspace.userId : null,
          mediaContext: { userId: req.user.id }, includePersonName: !workspace.enabled }, recheckAccess);
      await recheckAccess();
      return res.json(result);
    } catch (err) {
      return findMeErrorResponse(res, err);
    }
  });
});

// 公开分享页：用分享码鉴权，范围钉死在该分享的照片内（无登录态）
router.post('/faces/find-me/share', (req, res) => {
  findMeUpload(req, res, async (mErr) => {
    if (mErr) return res.status(400).json({ error: mErr.code === 'LIMIT_FILE_SIZE' ? 'FILE_TOO_LARGE' : 'UPLOAD_FAILED' });
    try {
      if (!await checkRateLimit(req.ip)) return res.status(429).json({ error: 'RATE_LIMITED' });
      const code = String((req.body && req.body.shareCode) || '').trim();
      if (!code) return res.status(400).json({ error: 'shareCode is required' });

      const projectId = parseRecordId(req.body.projectId);
      if (req.body.projectId != null && !projectId) return res.status(400).json({ error: 'INVALID_PROJECT' });
      const share = await requireFindMeShare(code, projectId);
      const recheckAccess = async () => {
        const current = await requireFindMeShare(code, projectId);
        if (['id', 'project_id', 'share_type', 'sync_mode', 'folder_share_id', 'organization_id', 'unit_id']
          .some(field => share[field] !== current[field])) throw new FindMeError(404, 'NOT_FOUND');
      };
      const result = await findMe(req.file && req.file.buffer, {
        share, projectId, orgId: share.organization_id, mediaContext: { shareId: share.id }, includePersonName: false,
      }, recheckAccess);
      await recheckAccess();
      return res.json(result);
    } catch (err) {
      return findMeErrorResponse(res, err);
    }
  });
});

module.exports = router;

