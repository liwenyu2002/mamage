// 上传落库相关 dao（photos 插入后的读取/回写、相册 photo_ids 追加、语义分析开关）。
// 权限与文件系统操作留在 routes/upload.js。
const { requested: iamGuardEnabled } = require('../iam_config');

async function lockActiveUploadAccount(conn, userId) {
  // Account merge and IAM retirement both take the users row before changing
  // IAM state. Hold it through the photo transaction and any receipt write.
  const [[user]] = await conn.query('SELECT id, student_no FROM users WHERE id = ? FOR SHARE', [userId]);
  if (!user || user.student_no === `merged-${user.id}`) return false;
  try {
    // This is the first consistent read, after waiting for any retirement.
    const [[state]] = await conn.query('SELECT disabled FROM iam_user_state WHERE user_id = ?', [userId]);
    return !Number(state?.disabled);
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE' && !iamGuardEnabled()) return true;
    throw error;
  }
}

async function findProjectPhotoIdsForUpdate(conn, projectId, photoId) {
  const [rows] = await conn.query(
    'SELECT p.photo_ids FROM photos ph JOIN projects p ON p.id = ph.project_id WHERE ph.id = ? AND p.id = ? FOR UPDATE',
    [photoId, projectId]);
  return rows && rows.length ? rows[0] : null;
}

// Legacy CSV and string IDs use the locked compatibility path. Canonical
// arrays can be appended atomically without transferring the old list.
async function appendCanonicalProjectPhotoId(conn, projectId, photoId) {
  const [result] = await conn.query(
    `UPDATE projects p JOIN photos ph ON ph.project_id = p.id AND ph.id = ?
        SET p.photo_ids = CASE
          WHEN JSON_CONTAINS(COALESCE(p.photo_ids, JSON_ARRAY()), CAST(? AS JSON)) THEN p.photo_ids
          ELSE JSON_ARRAY_APPEND(COALESCE(p.photo_ids, JSON_ARRAY()), '$', CAST(? AS UNSIGNED))
        END
      WHERE p.id = ? AND CASE
        WHEN p.photo_ids IS NULL THEN TRUE
        WHEN JSON_VALID(p.photo_ids) THEN JSON_SCHEMA_VALID(
          '{"type":"array","items":{"type":"integer","minimum":1,"maximum":9007199254740991}}', p.photo_ids)
        ELSE FALSE END`,
    [photoId, String(photoId), photoId, projectId]);
  return result.affectedRows > 0;
}

async function findProjectUnitId(conn, projectId) {
  const [rows] = await conn.query('SELECT unit_id FROM projects WHERE id = ? LIMIT 1', [projectId]);
  return rows && rows.length ? rows[0].unit_id : null;
}

async function findPhotographerName(db, userId) {
  const [rows] = await db.query('SELECT name FROM users WHERE id = ? LIMIT 1', [userId]);
  return rows && rows.length ? rows[0].name || null : null;
}

async function findVideoAiStatus(db, photoId) {
  const [rows] = await db.query("SELECT ai_status FROM photos WHERE id = ? AND type = 'video'", [photoId]);
  return rows && rows.length ? rows[0] : null;
}

async function findSemanticTaskStatus(db, dedupeKey) {
  const [rows] = await db.query("SELECT status FROM runtime_tasks WHERE kind = 'semantic' AND dedupe_key = ?", [String(dedupeKey)]);
  return rows && rows.length ? rows[0] : null;
}

async function markVideoSemanticPending(db, photoId) {
  const [result] = await db.query(
    `UPDATE photos
        SET ai_status = 'pending', ai_error = NULL, ai_started_at = NULL, ai_finished_at = NULL
      WHERE id = ? AND type = 'video'`, [photoId]);
  return Number(result && result.affectedRows) || 0;
}

module.exports = {
  findProjectPhotoIdsForUpdate, appendCanonicalProjectPhotoId, findProjectUnitId,
  findPhotographerName, findVideoAiStatus, findSemanticTaskStatus, markVideoSemanticPending,
};

// ---- 上传后处理（公共下载副本 / 视频封面与转码地址）----
async function findCommittedPhotoByUrl(db, url) {
  const [rows] = await db.query('SELECT id FROM photos WHERE url = ? LIMIT 1', [url]);
  return rows && rows.length ? rows[0] : null;
}

async function setPublicDownloadIfEmpty(db, { photoId, url }) {
  const [result] = await db.query(
    "UPDATE photos SET public_download_url = ? WHERE id = ? AND (public_download_url IS NULL OR public_download_url = '')",
    [url, photoId]);
  return Number(result && result.affectedRows) || 0;
}

async function findPublicDownloadUrl(db, photoId) {
  const [rows] = await db.query('SELECT public_download_url AS publicDownloadUrl FROM photos WHERE id = ? LIMIT 1', [photoId]);
  return rows && rows.length ? rows[0].publicDownloadUrl : null;
}

async function setPlaybackUrl(db, { photoId, url }) {
  const [result] = await db.query('UPDATE photos SET playback_url = ? WHERE id = ?', [url, photoId]);
  return Number(result && result.affectedRows) || 0;
}

async function findPlaybackUrl(db, photoId) {
  const [rows] = await db.query('SELECT playback_url FROM photos WHERE id = ?', [photoId]);
  return rows && rows.length ? rows[0].playback_url : null;
}

async function setThumbUrl(db, { photoId, url }) {
  const [result] = await db.query('UPDATE photos SET thumb_url = ? WHERE id = ?', [url, photoId]);
  return Number(result && result.affectedRows) || 0;
}

async function findThumbUrl(db, photoId) {
  const [rows] = await db.query('SELECT thumb_url FROM photos WHERE id = ?', [photoId]);
  return rows && rows.length ? rows[0].thumb_url : null;
}

async function findLivePhoto(db, { photoId, url }) {
  const [rows] = await db.query('SELECT id FROM photos WHERE id = ? AND url = ? LIMIT 1', [photoId, url]);
  return rows && rows.length ? rows[0] : null;
}

module.exports.findCommittedPhotoByUrl = findCommittedPhotoByUrl;
module.exports.setPublicDownloadIfEmpty = setPublicDownloadIfEmpty;
module.exports.findPublicDownloadUrl = findPublicDownloadUrl;
module.exports.setPlaybackUrl = setPlaybackUrl;
module.exports.findPlaybackUrl = findPlaybackUrl;
module.exports.setThumbUrl = setThumbUrl;
module.exports.findThumbUrl = findThumbUrl;
module.exports.findLivePhoto = findLivePhoto;

/** 仅在为空时写入播放/封面地址（并发上传不覆盖已有值） */
async function setPlaybackIfEmpty(db, { photoId, url }) {
  const [result] = await db.query(
    "UPDATE photos SET playback_url = ? WHERE id = ? AND (playback_url IS NULL OR playback_url = '')", [url, photoId]);
  return Number(result && result.affectedRows) || 0;
}

async function setThumbIfEmpty(db, { photoId, url }) {
  const [result] = await db.query(
    "UPDATE photos SET thumb_url = ? WHERE id = ? AND (thumb_url IS NULL OR thumb_url = '')", [url, photoId]);
  return Number(result && result.affectedRows) || 0;
}

module.exports.setPlaybackIfEmpty = setPlaybackIfEmpty;
module.exports.setThumbIfEmpty = setThumbIfEmpty;

/** 落库照片（三档 schema 降级由调用方决定走哪个） */
async function insertPhotoFull(conn, row) {
  const [result] = await conn.query(
    `INSERT INTO photos
      (uuid, project_id, timeline_section_id, url, thumb_url, playback_url, title, description, tags, ai_status, ai_error, type, photographer_id, organization_id, unit_id, original_filename)
     VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
    [row.projectId || null, row.timelineSectionId || null, row.relPath, row.thumbRel, row.playbackRel || null,
      row.title, row.description, row.tags ? JSON.stringify(row.tags) : null, row.aiStatus || 'pending',
      row.type, row.photographerId || null, row.orgId, row.unitId, row.originalFilename]);
  return result;
}

async function insertPhotoWithoutPlayback(conn, row) {
  const [result] = await conn.query(
    `INSERT INTO photos
      (uuid, project_id, timeline_section_id, url, thumb_url, title, description, tags, ai_status, ai_error, type, photographer_id, organization_id, unit_id, original_filename)
     VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
    [row.projectId || null, row.timelineSectionId || null, row.relPath, row.thumbRel, row.title, row.description,
      row.tags ? JSON.stringify(row.tags) : null, row.aiStatus || 'pending', row.type,
      row.photographerId || null, row.orgId, row.unitId, row.originalFilename]);
  return result;
}

async function insertPhotoLegacy(conn, row) {
  const [result] = await conn.query(
    `INSERT INTO photos
      (uuid, project_id, url, thumb_url, title, description, tags, type, photographer_id, original_filename)
     VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.projectId || null, row.relPath, row.thumbRel, row.title, row.description,
      row.tags ? JSON.stringify(row.tags) : null, row.type, row.photographerId || null, row.originalFilename]);
  return result;
}

/** 按 url + 组织查已落库照片（直传 abort 幂等判断） */
async function findCommittedPhotoScoped(db, { url, orgId }) {
  const [rows] = await db.query('SELECT id FROM photos WHERE url = ? AND organization_id <=> ? LIMIT 1', [url, orgId]);
  return rows && rows.length ? rows[0] : null;
}

module.exports.insertPhotoFull = insertPhotoFull;
module.exports.insertPhotoWithoutPlayback = insertPhotoWithoutPlayback;
module.exports.insertPhotoLegacy = insertPhotoLegacy;
module.exports.findCommittedPhotoScoped = findCommittedPhotoScoped;

// Legacy installations without projects.organization_id still check that the project exists.
async function findUploadProjectInOrganization(db, { projectId, orgId }) {
  const hasOrg = orgId !== null;
  try {
    const [rows] = await db.query(
      `SELECT id FROM projects WHERE id = ? AND organization_id ${hasOrg ? '= ?' : 'IS NULL'}`,
      hasOrg ? [projectId, orgId] : [projectId]);
    return { project: rows?.[0] || null, degraded: false };
  } catch (err) {
    if (err?.code !== 'ER_BAD_FIELD_ERROR' && !String(err?.message || '').includes('Unknown column')) throw err;
    const [rows] = await db.query('SELECT id FROM projects WHERE id = ?', [projectId]);
    return { project: rows?.[0] || null, degraded: true };
  }
}

async function findUploadTimelineSection(db, { projectId, orgId, timelineSectionId }) {
  const hasOrg = orgId !== null;
  const [rows] = await db.query(
    `SELECT pts.id, pts.name, pts.section_time AS sectionTime
       FROM project_timeline_sections pts
       INNER JOIN projects p ON pts.project_id = p.id
      WHERE pts.id = ? AND pts.project_id = ? AND p.organization_id ${hasOrg ? '= ?' : 'IS NULL'}`,
    hasOrg ? [timelineSectionId, projectId, orgId] : [timelineSectionId, projectId]);
  return rows?.[0] || null;
}

/** 直传完成时的照片读取（含缩略图/播放地址） */
async function findPhotoUrlsByUrl(db, url) {
  const [rows] = await db.query('SELECT id, thumb_url, playback_url, url FROM photos WHERE url = ? LIMIT 1', [url]);
  return rows && rows.length ? rows[0] : null;
}

async function findPhotoIdByUrl(db, url) {
  const [rows] = await db.query('SELECT id FROM photos WHERE url = ? LIMIT 1', [url]);
  return rows && rows.length ? rows[0] : null;
}

module.exports.findUploadProjectInOrganization = findUploadProjectInOrganization;
module.exports.findUploadTimelineSection = findUploadTimelineSection;
module.exports.findPhotoUrlsByUrl = findPhotoUrlsByUrl;
module.exports.findPhotoIdByUrl = findPhotoIdByUrl;

/** 直传视频完成时按 url+org 取已落库行（含缩略图/播放/状态） */
async function findCommittedVideoByUrl(db, { url, orgId }) {
  const [rows] = await db.query(
    'SELECT id, thumb_url, playback_url, ai_status FROM photos WHERE url = ? AND organization_id <=> ? LIMIT 1',
    [url, orgId]);
  return rows && rows.length ? rows[0] : null;
}

module.exports.findCommittedVideoByUrl = findCommittedVideoByUrl;

// A receipt outlives removal of its photo, so an old retry cannot recreate it.
async function claimPhotoUpload(db, { scopeKey, requestHash, leaseToken }) {
  await db.query(
    `INSERT INTO photo_upload_receipts (scope_key, request_hash) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE scope_key = scope_key`, [scopeKey, requestHash]);
  const [result] = await db.query(
    `UPDATE photo_upload_receipts
        SET lease_token = ?, lease_until = CURRENT_TIMESTAMP(6) + INTERVAL 5 MINUTE
      WHERE scope_key = ? AND request_hash = ? AND photo_id IS NULL
        AND (lease_until IS NULL OR lease_until <= CURRENT_TIMESTAMP(6))`,
    [leaseToken, scopeKey, requestHash]);
  return result.affectedRows === 1;
}

async function findPhotoUploadReceipt(db, { scopeKey, projectId, orgId, userId }) {
  const [[row]] = await db.query(
    `SELECT r.request_hash AS requestHash, r.photo_id AS photoId, p.id, p.url, p.thumb_url AS thumbUrl,
            p.timeline_section_id AS timelineSectionId, p.title, p.original_filename AS originalFilename, p.type,
            p.ai_status AS aiStatus
       FROM photo_upload_receipts r LEFT JOIN photos p ON p.id = r.photo_id
        AND p.project_id <=> ? AND p.organization_id <=> ? AND p.photographer_id = ?
      WHERE r.scope_key = ?`, [projectId, orgId, userId, scopeKey]);
  return row || null;
}

async function finishPhotoUpload(db, { scopeKey, leaseToken }, photoId) {
  const [result] = await db.query(
    `UPDATE photo_upload_receipts SET photo_id = ?, lease_token = NULL, lease_until = NULL
      WHERE scope_key = ? AND lease_token = ? AND photo_id IS NULL`,
    [photoId, scopeKey, leaseToken]);
  return result.affectedRows === 1;
}

async function releasePhotoUpload(db, { scopeKey, leaseToken }) {
  await db.query(
    `UPDATE photo_upload_receipts SET lease_token = NULL, lease_until = NULL
      WHERE scope_key = ? AND lease_token = ? AND photo_id IS NULL`, [scopeKey, leaseToken]);
}

module.exports.claimPhotoUpload = claimPhotoUpload;
module.exports.findPhotoUploadReceipt = findPhotoUploadReceipt;
module.exports.finishPhotoUpload = finishPhotoUpload;
module.exports.releasePhotoUpload = releasePhotoUpload;
module.exports.lockActiveUploadAccount = lockActiveUploadAccount;
