// 外部导入任务（external_import_jobs / external_import_items）dao。
// 权限判定与错误码留在 routes/external_imports.js。
async function findJob(db, jobId, { forUpdate = false } = {}) {
  const [rows] = await db.query(
    `SELECT * FROM external_import_jobs WHERE id = ? LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`, [jobId]);
  return rows && rows.length ? rows[0] : null;
}

function projectImportScope({ projectId, ownPhotosOnly, userId }) {
  return ownPhotosOnly
    ? { condition: 'j.project_id = ? AND j.requested_by = ?', params: [projectId, userId] }
    : { condition: 'j.project_id = ?', params: [projectId] };
}

async function listProjectJobs(db, scope) {
  const { condition, params } = projectImportScope(scope);
  const [rows] = await db.query(
    `SELECT j.* FROM external_import_jobs j WHERE ${condition} ORDER BY j.id DESC LIMIT 8`, params);
  return rows || [];
}

async function listAttributedSources(db, scope) {
  const { condition, params } = projectImportScope(scope);
  const [rows] = await db.query(
    `SELECT MAX(j.id) AS id, j.source_url, MAX(j.source_title) AS source_title,
            MIN(j.created_at) AS started_at, COUNT(DISTINCT i.photo_id) AS photo_count
       FROM external_import_jobs j
       JOIN external_import_items i ON i.job_id = j.id AND i.status IN ('done','skipped') AND i.error_code IS NULL
       JOIN photos ph ON ph.id = i.photo_id AND ph.project_id = j.project_id
      WHERE ${condition} AND j.attribution_visible = 1
      GROUP BY j.source_url ORDER BY MAX(j.id) DESC LIMIT 30`, params);
  return rows || [];
}

async function countItemsByStatus(db, jobId) {
  const [rows] = await db.query(
    `SELECT status, COUNT(*) AS count, SUM(status = 'skipped' AND photo_id IS NOT NULL AND error_code IS NULL) AS existingCount
       FROM external_import_items WHERE job_id = ? GROUP BY status`, [jobId]);
  return rows || [];
}

async function findActiveItemName(db, jobId) {
  const [rows] = await db.query(
    "SELECT filename FROM external_import_items WHERE job_id = ? AND status = 'running' ORDER BY id LIMIT 1", [jobId]);
  return rows && rows.length ? rows[0].filename : null;
}

async function listPhotosPage(db, { projectId, jobId, afterPhotoId, ownPhotosOnly, userId, limit = 101 }) {
  const [rows] = await db.query(
    `SELECT ph.id, ph.url, ph.thumb_url AS thumbUrl, ph.title, ph.description,
            ph.tags, ph.ai_status AS aiStatus, ph.type, ph.photographer_id AS photographerId,
            ph.timeline_section_id AS timelineSectionId, pts.name AS timelineSectionName,
            ph.created_at AS createdAt
       FROM external_import_items i
       JOIN photos ph ON ph.id = i.photo_id AND ph.project_id = ?
       LEFT JOIN project_timeline_sections pts ON pts.id = ph.timeline_section_id
      WHERE i.job_id = ? AND i.status = 'done' AND i.photo_id > ?${ownPhotosOnly ? ' AND ph.photographer_id = ?' : ''}
      ORDER BY i.photo_id LIMIT ?`, [projectId, jobId, afterPhotoId, ...(ownPhotosOnly ? [userId] : []), limit]);
  return rows || [];
}

async function listSections(db, projectId) {
  const [rows] = await db.query(
    `SELECT id, name, section_time AS sectionTime, sort_order AS sortOrder
       FROM project_timeline_sections WHERE project_id = ? ORDER BY sort_order, id`, [projectId]);
  return rows || [];
}

async function listIssuesPage(db, { jobId, afterItemId, limit = 101 }) {
  const [rows] = await db.query(
    `(SELECT id, filename, status, error_code AS errorCode FROM external_import_items
       WHERE job_id = ? AND status = 'failed' AND id > ? ORDER BY id LIMIT ?)
     UNION ALL
     (SELECT id, filename, status, error_code AS errorCode FROM external_import_items
       WHERE job_id = ? AND status = 'skipped' AND id > ? AND error_code IS NOT NULL ORDER BY id LIMIT ?)
     ORDER BY id LIMIT ?`, [jobId, afterItemId, limit, jobId, afterItemId, limit, limit]);
  return rows || [];
}

async function requestCancel(db, jobId) {
  const [result] = await db.query(
    `UPDATE external_import_jobs SET cancel_requested = 1,
       finished_at = IF(status = 'paused', NOW(), finished_at),
       status = IF(status = 'paused', 'cancelled', status)
      WHERE id = ? AND status IN ('queued', 'running', 'paused')`, [jobId]);
  return Number(result && result.affectedRows) || 0;
}

// ---- 重试 ----
async function lockProject(conn, projectId) {
  await conn.query('SELECT id FROM projects WHERE id = ? FOR UPDATE', [projectId]);
}

async function findConflictingJobs(conn, { projectId, jobId }) {
  const [rows] = await conn.query(
    "SELECT id FROM external_import_jobs WHERE project_id = ? AND id <> ? AND status IN ('queued', 'running', 'paused') LIMIT 1",
    [projectId, jobId]);
  return rows || [];
}

async function resetFailedItems(conn, jobId) {
  await conn.query(
    "UPDATE external_import_items SET status = 'pending', error_code = NULL, attempt_count = 0 WHERE job_id = ? AND status = 'failed'",
    [jobId]);
}

async function requeueJob(conn, jobId) {
  const [result] = await conn.query(
    `UPDATE external_import_jobs SET status = 'queued', cancel_requested = 0, retry_after = NULL,
       scan_status = IF(scan_status = 'completed', 'completed', 'pending'), scan_error_code = NULL,
       finished_at = NULL WHERE id = ? AND status IN ('cancelled', 'paused', 'completed_with_errors')`, [jobId]);
  return result.affectedRows === 1;
}

module.exports = {
  findJob, listProjectJobs, listAttributedSources, countItemsByStatus, findActiveItemName,
  listPhotosPage, listSections, listIssuesPage, requestCancel,
  lockProject, findConflictingJobs, resetFailedItems, requeueJob,
};

/** 隐藏某来源的署名展示（整条 URL 的所有任务） */
async function hideSource(db, { projectId, sourceUrl }) {
  await db.query(
    'UPDATE external_import_jobs SET attribution_visible = 0 WHERE project_id = ? AND source_url = ?',
    [projectId, sourceUrl]);
}

module.exports.hideSource = hideSource;

async function finishImportedPhoto(conn, { photoId, item, attribution }) {
  await conn.query(
    'UPDATE photos SET source_attribution = COALESCE(source_attribution, ?), capture_time = COALESCE(capture_time, DATE(?)) WHERE id = ?',
    [attribution, item.source_capture_time || null, photoId]);
  const [result] = await conn.query(
    "UPDATE external_import_items SET status = 'done', photo_id = ?, error_code = NULL WHERE id = ? AND status = 'running' AND attempt_count = ? AND object_key = ?",
    [photoId, item.id, item.attempt_count, item.object_key]);
  if (result.affectedRows !== 1) throw Error('IMPORT_ITEM_NO_LONGER_RUNNING');
}

async function prepareImportAttempt(conn, { job, item, keys, attribution }) {
  const [[claim]] = await conn.query(
    "SELECT object_key, thumb_key FROM external_import_items WHERE id = ? AND status = 'running' AND attempt_count = ? FOR UPDATE",
    [item.id, item.attempt_count]);
  if (!claim) return null;
  if (claim.object_key) {
    const url = '/' + claim.object_key;
    const [[candidate]] = await conn.query('SELECT id FROM photos WHERE url = ? LIMIT 1', [url]);
    if (candidate) {
      const [[photo]] = await conn.query('SELECT id FROM photos WHERE id = ? AND url = ? FOR UPDATE', [candidate.id, url]);
      if (photo) {
        await finishImportedPhoto(conn, { photoId: photo.id, item: { ...item, object_key: claim.object_key }, attribution });
        return { photoId: photo.id, originalKey: claim.object_key, thumbKey: claim.thumb_key };
      }
    }
  }
  const [[existing]] = await conn.query(
    `SELECT ph.id FROM external_import_items i JOIN external_import_jobs j ON j.id = i.job_id
     JOIN photos ph ON ph.id = i.photo_id WHERE ph.project_id = ? AND j.provider = ?
       AND i.provider_photo_id = ? AND i.status = 'done' AND i.id <> ? LIMIT 1`,
    [job.project_id, job.provider, item.provider_photo_id, item.id]);
  if (existing) {
    await conn.query("UPDATE external_import_items SET status = 'skipped', photo_id = ?, error_code = NULL WHERE id = ?", [existing.id, item.id]);
    return { skipped: true, retiredKeys: [claim.object_key, claim.thumb_key].filter(Boolean) };
  }
  await conn.query('UPDATE external_import_items SET object_key = ?, thumb_key = ? WHERE id = ?', [keys.originalKey, keys.thumbKey, item.id]);
  return { ...keys, retiredKeys: [claim.object_key, claim.thumb_key].filter(Boolean) };
}

async function recordImportFailure(db, item, status, code) {
  const [result] = await db.query(
    `UPDATE external_import_items SET status = ?, error_code = ? WHERE id = ? AND status = 'running'
       AND attempt_count = ? AND object_key <=> ?`,
    [status, code, item.id, item.attempt_count, item.object_key]);
  return result.affectedRows === 1;
}

module.exports.finishImportedPhoto = finishImportedPhoto;
module.exports.prepareImportAttempt = prepareImportAttempt;
module.exports.recordImportFailure = recordImportFailure;
