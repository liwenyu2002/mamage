const { VIDEO_MEDIA_SQL } = require('./photos');

const projectScope = 'user_id = ? AND org_id <=> ? AND unit_id <=> CAST(? AS UNSIGNED)';
const renderScope = 'j.user_id = ? AND p.org_id <=> ? AND p.unit_id <=> CAST(? AS UNSIGNED)';
const accessParams = ({ userId, orgId, unitId }) => [userId, orgId, unitId];

async function listProjects(db, { limit = 100, ...access }) {
  const [rows] = await db.query(
    `SELECT CAST(id AS CHAR) AS id, name, aspect_ratio, duration_seconds, version, created_at, updated_at
       FROM video_projects WHERE ${projectScope} ORDER BY updated_at DESC LIMIT ?`,
    [...accessParams(access), limit]);
  return rows || [];
}

async function insertProject(db, { userId, orgId, unitId, name, aspectRatio, project, durationSeconds }) {
  const [result] = await db.query(
    'INSERT INTO video_projects (user_id, org_id, unit_id, name, aspect_ratio, project_json, duration_seconds) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [userId, orgId || null, unitId, name, aspectRatio, JSON.stringify(project), durationSeconds]);
  return result;
}

async function findProjectById(db, id) {
  const [rows] = await db.query('SELECT * FROM video_projects WHERE id = ? LIMIT 1', [id]);
  return rows && rows.length ? rows[0] : null;
}

async function findOwnedProject(db, { id, lock = false, ...access }) {
  const [rows] = await db.query(
    `SELECT *, CAST(id AS CHAR) AS exact_id FROM video_projects
      WHERE id = CAST(? AS UNSIGNED) AND ${projectScope} LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [id, ...accessParams(access)]);
  if (!rows.length) return null;
  const { exact_id: exactId, ...row } = rows[0];
  return { ...row, id: exactId };
}

async function updateProject(db, { id, name, aspectRatio, project, durationSeconds, expectedVersion, ...access }) {
  const [result] = await db.query(
    `UPDATE video_projects SET name = ?, aspect_ratio = ?, project_json = ?, duration_seconds = ?, version = version + 1
      WHERE id = CAST(? AS UNSIGNED) AND ${projectScope}${expectedVersion === undefined ? '' : ' AND version = ?'}`,
    [name, aspectRatio, JSON.stringify(project), durationSeconds, id, ...accessParams(access),
      ...(expectedVersion === undefined ? [] : [expectedVersion])]);
  return Number(result && result.affectedRows) || 0;
}

async function deleteProject(db, { id, ...access }) {
  const [result] = await db.query(`DELETE FROM video_projects WHERE id = CAST(? AS UNSIGNED) AND ${projectScope}`,
    [id, ...accessParams(access)]);
  return Number(result && result.affectedRows) || 0;
}

async function insertRenderJob(db, { projectId, userId, options }) {
  const [result] = await db.query(
    "INSERT INTO video_render_jobs (project_id, user_id, status, progress, stage, render_options) VALUES (?, ?, 'queued', 0, '等待渲染', ?)",
    [projectId, userId, JSON.stringify(options)]);
  return result;
}

async function setRenderPublicationCount(db, jobId, count) {
  await db.query("UPDATE video_render_jobs SET render_options = JSON_SET(render_options, '$.publicationCount', ?) WHERE id = ?",
    [count, jobId]);
}

// A request belongs to one project. Keep its receipt with the job, even
// when that job fails or is canceled. Older jobs may have non-JSON options.
async function findSubmittedRender(db, projectId, userId, requestId) {
  const [rows] = await db.query(
    `SELECT * FROM video_render_jobs
      WHERE project_id = ? AND user_id = ?
        AND BINARY CASE WHEN JSON_VALID(render_options)
          THEN JSON_UNQUOTE(JSON_EXTRACT(render_options, '$.submission.clientRequestId')) END = BINARY ?
      LIMIT 1`, [projectId, userId, requestId]);
  return rows[0] ?? null;
}

async function findRenderJob(db, id) {
  const [rows] = await db.query('SELECT * FROM video_render_jobs WHERE id = ? LIMIT 1', [id]);
  return rows && rows.length ? rows[0] : null;
}

const RENDER_PROJECT_JOIN = 'JOIN video_projects p ON p.id = j.project_id AND p.user_id = j.user_id';

async function findOwnedRenderJob(db, { id, ...access }) {
  const [rows] = await db.query(
    `SELECT j.*, CAST(j.id AS CHAR) AS exact_id, CAST(j.project_id AS CHAR) AS exact_project_id
       FROM video_render_jobs j ${RENDER_PROJECT_JOIN}
      WHERE j.id = CAST(? AS UNSIGNED) AND ${renderScope} LIMIT 1`,
    [id, ...accessParams(access)]);
  if (!rows.length) return null;
  const { exact_id: exactId, exact_project_id: projectId, ...row } = rows[0];
  return { ...row, id: exactId, project_id: projectId };
}

async function listCompletedProjectRenders(db, { projectId, userId, orgId, unitId, beforeId, limit }) {
  const [rows] = await db.query(
    `SELECT CAST(j.id AS CHAR) AS id, CAST(j.project_id AS CHAR) AS project_id,
            j.status, j.progress, j.stage, j.output_path, j.output_url, j.error_text,
            j.render_options, j.created_at, j.started_at, j.finished_at
       FROM video_render_jobs j ${RENDER_PROJECT_JOIN}
      WHERE j.project_id = CAST(? AS UNSIGNED) AND ${renderScope}
        AND j.status = 'completed'
        AND (NULLIF(TRIM(j.output_path), '') IS NOT NULL OR NULLIF(TRIM(j.output_url), '') IS NOT NULL)
        ${beforeId ? 'AND j.id < CAST(? AS UNSIGNED)' : ''}
      ORDER BY j.id DESC LIMIT ?`,
    [projectId, userId, orgId, unitId, ...(beforeId ? [beforeId] : []), limit]);
  return rows;
}

async function cancelRenderJob(db, { id, ...access }) {
  const [result] = await db.query(
    `UPDATE video_render_jobs j ${RENDER_PROJECT_JOIN} SET j.status = 'canceled', j.stage = '已取消', j.finished_at = NOW()
      WHERE j.id = CAST(? AS UNSIGNED) AND ${renderScope} AND j.status IN ('queued','running')`,
    [id, ...accessParams(access)]);
  return Number(result.affectedRows);
}

/** 服务重启后把 running 任务打回 queued */
async function requeueInterruptedRenders(db, { cluster, lastId, active }) {
  if (cluster) {
    // A previous worker could acknowledge its task while leaving the render unfinished.
    // Retain its original project snapshot and retry only when the render is still pending.
    await db.query(`UPDATE runtime_tasks t JOIN video_render_jobs j
      ON t.kind = 'video-render' AND t.dedupe_key = CAST(j.id AS BINARY)
      SET t.status = 'queued', t.owner = NULL, t.available_at = 0, t.last_error = NULL
      WHERE t.status = 'done' AND j.id <= ? AND j.status IN ('queued', 'running')`, [lastId]);
    await db.query(`UPDATE video_render_jobs j JOIN runtime_tasks t
      ON t.kind = 'video-render' AND t.dedupe_key = CAST(j.id AS BINARY)
      SET j.status = 'failed', j.stage = '导出失败', j.error_text = '后台任务已结束，请重新导出', j.finished_at = NOW()
      WHERE t.status = 'failed' AND j.id <= ? AND j.status IN ('queued', 'running')`, [lastId]);
  }
  await db.query(
    `UPDATE video_render_jobs SET status = 'queued', progress = 0, stage = '服务重启后重新排队', started_at = NULL
      WHERE status = 'running' AND id <= ?${active.length ? ' AND id NOT IN (?)' : ''}`,
    active.length ? [lastId, active] : [lastId]);
}

async function lastRenderJobId(db) {
  const [rows] = await db.query('SELECT MAX(id) AS last_id FROM video_render_jobs');
  return rows[0].last_id || 0;
}

async function listQueuedRenderJobs(db, { afterId, lastId, cluster, limit }) {
  const [rows] = await db.query(
    `SELECT j.id AS job_id, j.project_id, j.user_id AS job_user_id, j.render_options
       FROM video_render_jobs j
      WHERE j.status = 'queued' AND j.id > ? AND j.id <= ?
        ${cluster ? "AND NOT EXISTS (SELECT 1 FROM runtime_tasks t WHERE t.kind = 'video-render' AND t.dedupe_key = CAST(j.id AS BINARY))" : ''}
      ORDER BY j.id LIMIT ?`, [afterId, lastId, limit]);
  return rows;
}

module.exports = {
  listProjects, insertProject, findProjectById, findOwnedProject, updateProject, deleteProject,
  insertRenderJob, setRenderPublicationCount, findSubmittedRender, findRenderJob, findOwnedRenderJob, listCompletedProjectRenders, cancelRenderJob,
  requeueInterruptedRenders, lastRenderJobId, listQueuedRenderJobs,
};

// ---- 素材（video_editor_assets）----
async function findCommittedAssetByPath(db, { storagePath, userId, scope }) {
  const [rows] = await db.query(
    `SELECT id FROM video_editor_assets WHERE storage_path = ? AND user_id = ?${scope ? scope.sql : ''} LIMIT 1`,
    scope ? [storagePath, userId, ...scope.params] : [storagePath, userId]);
  return rows && rows.length ? rows[0] : null;
}

async function listAssets(db, { userId, scope, limit = 300 }) {
  const [rows] = await db.query(
    `SELECT * FROM video_editor_assets WHERE user_id = ?${scope.sql} ORDER BY created_at DESC LIMIT ?`,
    [userId, ...scope.params, limit]);
  return rows || [];
}

async function findAssetByPath(db, { storagePath, userId, scope }) {
  const [rows] = await db.query(
    `SELECT * FROM video_editor_assets WHERE storage_path = ? AND user_id = ?${scope ? scope.sql : ''} LIMIT 1`,
    scope ? [storagePath, userId, ...scope.params] : [storagePath, userId]);
  return rows && rows.length ? rows[0] : null;
}

async function findAsset(db, { id, userId, scope }) {
  const [rows] = await db.query(
    `SELECT * FROM video_editor_assets WHERE id = ? AND user_id = ?${scope ? scope.sql : ''} LIMIT 1`,
    scope ? [id, userId, ...scope.params] : [id, userId]);
  return rows && rows.length ? rows[0] : null;
}

async function insertAsset(db, { userId, storagePath, ...rest }) {
  const [result] = await db.query(
    'INSERT INTO video_editor_assets (user_id, storage_path, kind, size_bytes) VALUES (?, ?, ?, ?)',
    [userId, storagePath, rest.kind || null, rest.sizeBytes || null]);
  return result;
}

async function setAssetAnalysis(db, { id, userId, analysis }) {
  await db.query('UPDATE video_editor_assets SET analysis_json = ? WHERE id = ? AND user_id = ?',
    [JSON.stringify(analysis), id, userId]);
}

async function findAssetsByIds(db, { userId, ids }) {
  if (!ids.length) return [];
  const [rows] = await db.query(
    `SELECT * FROM video_editor_assets WHERE user_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
    [userId, ...ids]);
  return rows || [];
}

// ---- 渲染任务状态机 ----
async function findRenderJobStatus(db, jobId) {
  const [rows] = await db.query('SELECT status FROM video_render_jobs WHERE id = ?', [jobId]);
  return rows && rows.length ? rows[0].status : null;
}

async function claimRenderJob(db, jobId) {
  const [result] = await db.query(
    "UPDATE video_render_jobs SET status = 'running', progress = 1, stage = '准备素材', started_at = NOW() WHERE id = ? AND status = 'queued'",
    [jobId]);
  return Number(result && result.affectedRows) || 0;
}

async function updateRenderProgress(db, { jobId, progress, stage }) {
  await db.query("UPDATE video_render_jobs SET progress = ?, stage = ? WHERE id = ? AND status = 'running'", [progress, stage, jobId]);
}

async function finishRenderUpload(db, jobId) {
  const [result] = await db.query("UPDATE video_render_jobs SET progress = 99, stage = '上传导出文件' WHERE id = ? AND status = 'running'", [jobId]);
  return Number(result.affectedRows);
}

async function completeRenderJob(db, { jobId, status, stage, errorText, outputPath = null }) {
  const [result] = await db.query(
    `UPDATE video_render_jobs SET status = ?, stage = ?, error_text = ?, output_path = COALESCE(?, output_path),
            output_url = NULL, finished_at = NOW()
      WHERE id = ? AND status IN ('running','queued')`,
    [status, stage || null, errorText || null, outputPath, jobId]);
  return Number(result && result.affectedRows) || 0;
}

module.exports.findCommittedAssetByPath = findCommittedAssetByPath;
module.exports.listAssets = listAssets;
module.exports.findAssetByPath = findAssetByPath;
module.exports.findAsset = findAsset;
module.exports.insertAsset = insertAsset;
module.exports.setAssetAnalysis = setAssetAnalysis;
module.exports.findAssetsByIds = findAssetsByIds;
module.exports.findRenderJobStatus = findRenderJobStatus;
module.exports.claimRenderJob = claimRenderJob;
module.exports.updateRenderProgress = updateRenderProgress;
module.exports.finishRenderUpload = finishRenderUpload;
module.exports.completeRenderJob = completeRenderJob;

/** 素材探测结果回写（时长/尺寸/音轨） */
async function setAssetProbe(db, { id, userId, metadata }) {
  await db.query(
    'UPDATE video_editor_assets SET duration_seconds = ?, width = ?, height = ?, has_audio = ? WHERE id = ? AND user_id = ?',
    [metadata.duration, metadata.width, metadata.height, metadata.hasAudio ? 1 : 0, id, userId]);
}

module.exports.setAssetProbe = setAssetProbe;

/** 生产素材（相册视频）按组织范围取原片和播放代理 */
async function findProductionVideoSources(db, { photoIds, orgId }) {
  const [rows] = await db.query(
    `SELECT p.id, p.url, p.playback_url, p.title, p.type
       FROM photos p
      WHERE p.id IN (${photoIds.map(() => '?').join(',')})
        AND p.organization_id <=> ?
        AND ${VIDEO_MEDIA_SQL}`, [...photoIds, orgId]);
  return rows || [];
}

async function findAssetsByIdsScoped(db, { ids, ...access }) {
  const [rows] = await db.query(
    `SELECT * FROM video_editor_assets WHERE ${projectScope} AND id IN (${ids.map(() => 'CAST(? AS UNSIGNED)').join(',')})`,
    [...accessParams(access), ...ids]);
  return rows || [];
}

module.exports.findProductionVideoSources = findProductionVideoSources;
module.exports.findAssetsByIdsScoped = findAssetsByIdsScoped;

/** 素材落库（直传完成）并回读 */
async function insertAssetAndRead(db, { userId, orgId, unitId, metadata, key }) {
  const [result] = await db.query(
    `INSERT INTO video_editor_assets
       (user_id, org_id, unit_id, name, storage_path, public_url, mime_type, file_size, duration_seconds, width, height, has_audio)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [userId, orgId || null, unitId, metadata.name, key, null, metadata.mimeType, metadata.size,
      metadata.duration, metadata.width, metadata.height, metadata.hasAudio ? 1 : 0]);
  const [rows] = await db.query('SELECT * FROM video_editor_assets WHERE id = ? AND user_id = ? LIMIT 1',
    [result.insertId, userId]);
  return rows && rows.length ? rows[0] : null;
}

module.exports.insertAssetAndRead = insertAssetAndRead;
