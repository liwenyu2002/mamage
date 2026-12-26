// AI 新闻任务（ai_jobs / ai_results / ai_job_batches / org_presets）dao。
// 权限与错误码留在 routes/ai_news.js。
const { LIVE_RECIPIENT_GRANT } = require('./internal_shares');
async function insertJob(db, { userId, projectId, unitId, organizationId, model, prompt, options, clientRequestId }) {
  const [result] = await db.query(
    'INSERT INTO ai_jobs (user_id, project_id, unit_id, status, model, prompt_text, options, client_request_id, organization_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())',
    [userId || null, projectId, unitId || null, 'pending', model || 'default', prompt,
      JSON.stringify(options || {}), clientRequestId || null, organizationId]);
  return result;
}

async function findJob(db, jobId) {
  const [rows] = await db.query('SELECT * FROM ai_jobs WHERE id = ?', [jobId]);
  return rows && rows.length ? rows[0] : null;
}

async function findLatestResult(db, jobId) {
  const [rows] = await db.query('SELECT * FROM ai_results WHERE job_id = ? ORDER BY id DESC LIMIT 1', [jobId]);
  return rows && rows.length ? rows[0] : null;
}

async function listLatestJobResults(db, jobIds) {
  if (jobIds.length === 0) return [];
  const [rows] = await db.query(
    `SELECT r.job_id, r.title, r.subtitle, r.markdown, r.placeholders, r.extra FROM ai_results r
       JOIN (SELECT MAX(id) AS id FROM ai_results WHERE job_id IN (?) GROUP BY job_id) latest
         ON latest.id = r.id`, [jobIds]);
  return rows;
}

async function hasJobResults(db, jobIds) {
  if (!jobIds.length) return false;
  const [rows] = await db.query('SELECT 1 FROM ai_results WHERE job_id IN (?) LIMIT 1', [jobIds]);
  return rows.length > 0;
}

async function findJobForReferences(db, { jobId, userId }) {
  const [rows] = await db.query(
    `SELECT j.user_id, j.unit_id, j.organization_id, j.project_id, j.prompt_text, j.options,
            b.form_snapshot, b.selected_photo_ids FROM ai_jobs j
       JOIN ai_job_batches b ON b.id = j.batch_id AND b.user_id = j.user_id
        AND b.organization_id = j.organization_id AND b.unit_id <=> j.unit_id
      WHERE j.id = ? AND j.user_id = ? LIMIT 1`, [jobId, userId]);
  return rows && rows.length ? rows[0] : null;
}

async function listBatchJobs(db, batchId) {
  const [rows] = await db.query('SELECT * FROM ai_jobs WHERE batch_id = ? ORDER BY id ASC', [batchId]);
  return rows || [];
}

async function findBatchProgress(db, batchId) {
  const [rows] = await db.query(
    'SELECT id, user_id, organization_id, unit_id, status, created_at FROM ai_job_batches WHERE id = ?', [batchId]);
  return rows[0] || null;
}

async function listBatchJobProgress(db, batchId, { recovering = false } = {}) {
  // Two paths retain the JSON number type across mysql2 and SQLite.
  const recoveryFlags = recovering ? `, CASE WHEN channel_key = 'wechat_article' AND JSON_VALID(options)
    THEN JSON_EXTRACT(options, '$.wechatDraftDiscarded', '$.wechatDraftDiscarded') END AS discardFlags,
    CASE WHEN channel_key = 'wechat_article' AND JSON_VALID(options)
    THEN JSON_EXTRACT(options, '$.reviewCredits', '$.contentTemplate.reviewCredits') END AS reviewFlags` : '';
  const [rows] = await db.query(
    `SELECT id, user_id, organization_id, unit_id, channel_key, status, created_at, started_at, finished_at, error, failure_code, retry_count${recoveryFlags}
       FROM ai_jobs WHERE batch_id = ? ORDER BY id ASC`, [batchId]);
  return rows || [];
}

async function listNewsPhotoOcr(db, photoIds, organizationId) {
  const [rows] = await db.query(
    `SELECT id, url, playback_url, type, SUBSTRING(ocr_text, 1, 4000) AS ocrText
     FROM photos WHERE id IN (?) AND organization_id = ? AND ocr_text IS NOT NULL ORDER BY id`,
    [photoIds, organizationId]);
  return rows;
}

async function findBatchSourceProjection(db, batchId, { userId, organizationId, unitId }) {
  const [rows] = await db.query(
    `SELECT JSON_EXTRACT(form_snapshot, '$.newsSourceScope') AS newsSourceScope,
            CASE WHEN JSON_CONTAINS_PATH(form_snapshot, 'one', '$.activitySources')
              THEN JSON_ARRAY(JSON_EXTRACT(form_snapshot, '$.activitySources')) END AS activitySourceFlags,
            project_id, selected_photo_ids
       FROM ai_job_batches WHERE id = ? AND user_id = ? AND organization_id = ? AND unit_id <=> ?`,
    [batchId, userId, organizationId, unitId]);
  return rows[0] || null;
}

async function findBatchDraftMaterial(db, batchId, { userId, organizationId, unitId }, { omitActivityMaterial = false } = {}) {
  const snapshot = omitActivityMaterial
    ? "JSON_REMOVE(form_snapshot, '$.sourceMaterial', '$.activitySources', '$.usedReferenceArticles')"
    : 'form_snapshot';
  const [rows] = await db.query(
    `SELECT ${snapshot} AS form_snapshot, selected_photo_ids
       FROM ai_job_batches WHERE id = ? AND user_id = ? AND organization_id = ? AND unit_id <=> ?`,
    [batchId, userId, organizationId, unitId]);
  return rows[0] || null;
}

async function findLegacyBatchSourceJob(db, batchId, jobId, { userId, organizationId, unitId }, photoContextMarker) {
  const [rows] = await db.query(
    `SELECT project_id, options,
            CASE WHEN CHAR_LENGTH(SUBSTRING_INDEX(prompt_text, ?, -1)) < CHAR_LENGTH(prompt_text)
              THEN SUBSTRING_INDEX(prompt_text, ?, -1) END AS photoContextTail
       FROM ai_jobs WHERE id = ? AND batch_id = ? AND user_id = ? AND organization_id = ? AND unit_id <=> ?`,
    [photoContextMarker, photoContextMarker, jobId, batchId, userId, organizationId, unitId]);
  return rows[0] || null;
}

async function listNewsSourceAlbums(db, albumIds, organizationId) {
  const [rows] = await db.query(
    'SELECT id, unit_id, restricted_to_user_id FROM projects WHERE id IN (?) AND organization_id = ?',
    [albumIds, organizationId]);
  return rows;
}

async function listSharedNewsSourceAlbumIds(db, albumIds, { orgId, unitId, userId }) {
  const [rows] = await db.query(
    `SELECT DISTINCT s.project_id AS id FROM internal_shares s
       WHERE s.organization_id = ? AND s.target_unit_id = ?
         AND (s.target_user_id IS NULL OR s.target_user_id = ?)
         AND s.share_type = 'album' AND s.mode IN ('read', 'collaborate') AND s.project_id IN (?)
         AND ${LIVE_RECIPIENT_GRANT}`, [orgId, unitId, userId, albumIds]);
  return rows;
}

async function findJobReviewCredits(db, jobId, { userId, organizationId, unitId }) {
  const [rows] = await db.query(
    `SELECT CASE WHEN JSON_VALID(options)
              THEN JSON_EXTRACT(options, '$.reviewCredits', '$.contentTemplate.reviewCredits') END AS reviewCredits
       FROM ai_jobs WHERE id = ? AND user_id = ? AND organization_id = ? AND unit_id <=> ?`,
    [jobId, userId, organizationId, unitId]);
  return rows[0]?.reviewCredits;
}

async function findLegacyJobActivitySources(db, job) {
  const [rows] = await db.query(
    `SELECT JSON_EXTRACT(form_snapshot, '$.activitySources') AS activitySources, selected_photo_ids, project_id FROM ai_job_batches
       WHERE id = ? AND user_id = ? AND organization_id <=> ? AND unit_id <=> ?`,
    [job.batch_id, job.user_id, job.organization_id ?? null, job.unit_id ?? null]);
  return rows[0];
}

async function findNewsJobReceipt(db, { userId, operation, requestKey }) {
  const [rows] = await db.query(
    'SELECT user_id, organization_id, unit_id, request_hash, job_id FROM ai_news_job_receipts WHERE user_id=? AND operation=? AND request_key=?',
    [userId, operation, requestKey]);
  return rows[0];
}

async function insertNewsJobReceipt(db, { userId, operation, requestKey, organizationId, unitId, requestHash, jobId }) {
  await db.query(
    'INSERT INTO ai_news_job_receipts (user_id, operation, request_key, organization_id, unit_id, request_hash, job_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [userId, operation, requestKey, organizationId, unitId, requestHash, jobId]);
}

async function hasLegacyGenerateKey(db, { userId, requestKey }) {
  const [rows] = await db.query(
    `SELECT 1 FROM ai_jobs WHERE user_id=? AND client_request_id=? AND batch_id IS NULL
      AND JSON_EXTRACT(options, '$.purpose') IS NULL LIMIT 1`, [userId, requestKey]);
  return rows.length > 0;
}

async function blockNewsRetry(db, { jobId, retryCount, code, message }) {
  await db.query(
    "UPDATE ai_jobs SET failure_code=?, error=? WHERE id=? AND status='failed' AND retry_count=? AND failure_code IS NULL",
    [code, message, jobId, retryCount]);
}

async function startNewsDispatch(db, jobId) {
  const [result] = await db.query(
    "UPDATE ai_jobs SET status='running', started_at=NOW(), dispatch_started_at=NOW(), error=NULL, failure_code=NULL WHERE id=? AND status='pending' AND dispatch_started_at IS NULL",
    [jobId]);
  return result.affectedRows === 1;
}

async function failNewsJob(db, jobId, failureCode, message) {
  await db.query(
    "UPDATE ai_jobs SET status='failed', finished_at=NOW(), failure_code=?, error=? WHERE id=? AND status IN ('pending','running')",
    [failureCode, message, jobId]);
}

async function listRecoverableWechatDrafts(db, { userId, unitId, organizationId }) {
  // Materialize the scoped archive keys once. A signed BIGINT fits in 20 characters, so MySQL can index the temporary key.
  const [rows] = await db.query(
    `WITH scoped_batches AS (
       SELECT b.id, b.user_id, b.unit_id, b.organization_id, b.created_at, b.form_snapshot
         FROM ai_job_batches b
        WHERE b.user_id=? AND b.unit_id <=> ? AND b.organization_id=?
     ), archive_refs AS (
       SELECT d.user_id, d.unit_id,
         CASE WHEN JSON_VALID(d.source_document)
              THEN RTRIM(JSON_UNQUOTE(JSON_EXTRACT(d.source_document,'$.sourceJobId'))) END AS source_job_id
         FROM (SELECT user_id, unit_id FROM scoped_batches LIMIT 1) scope
         JOIN wechat_compositions d ON d.user_id=scope.user_id AND d.unit_id <=> scope.unit_id
        WHERE d.source_document IS NOT NULL
     ), archived_jobs AS (
       SELECT DISTINCT user_id, unit_id,
         CAST(source_job_id AS CHAR(20) CHARACTER SET utf8mb4) COLLATE utf8mb4_bin AS source_job_id
         FROM archive_refs
        WHERE CHAR_LENGTH(source_job_id) BETWEEN 1 AND 20
     )
     SELECT b.id AS batchId, j.id AS jobId, j.status, b.created_at AS createdAt,
        NULLIF(JSON_UNQUOTE(JSON_EXTRACT(b.form_snapshot,'$.eventName')), '') AS title
       FROM scoped_batches b
       JOIN ai_jobs j ON j.batch_id=b.id AND j.user_id=b.user_id AND j.unit_id <=> b.unit_id AND j.organization_id = b.organization_id
         AND j.channel_key='wechat_article'
       LEFT JOIN archived_jobs d ON d.user_id=b.user_id AND d.unit_id <=> b.unit_id
         AND d.source_job_id=CAST(j.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin
       WHERE j.status IN ('pending','running','succeeded','failed')
         AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(j.options,'$.wechatDraftDiscarded')), '0') <> '1'
         AND d.source_job_id IS NULL
       ORDER BY b.id DESC, j.id DESC LIMIT 20`, [userId, unitId, organizationId]);
  return rows || [];
}

async function discardRecoverableWechatDraft(db, { batchId, userId, unitId, organizationId }) {
  // Keep the job, its accounting, and other channels in the batch intact.
  const [result] = await db.query(
    `UPDATE ai_jobs j
       JOIN ai_job_batches b ON j.batch_id=b.id AND j.user_id=b.user_id AND j.unit_id <=> b.unit_id AND j.organization_id = b.organization_id
        SET j.options=JSON_SET(COALESCE(j.options, JSON_OBJECT()), '$.wechatDraftDiscarded', 1)
      WHERE b.id=? AND b.user_id=? AND b.unit_id <=> ? AND b.organization_id=? AND j.channel_key='wechat_article'`,
    [batchId, userId, unitId, organizationId]);
  return result.affectedRows > 0;
}

async function listPresets(db, orgId) {
  const [rows] = await db.query(
    'SELECT id, name, kind, content, config FROM org_presets WHERE org_id = ? ORDER BY id ASC', [orgId]);
  return rows || [];
}

async function listForbiddenWords(db, orgId) {
  const [rows] = await db.query('SELECT forbidden_words FROM org_presets WHERE org_id = ? LIMIT 1', [orgId]);
  return rows && rows.length ? rows[0].forbidden_words : null;
}

async function finishBatch(db, { batchId, status, finished }) {
  if (finished) {
    await db.query(
      'UPDATE ai_job_batches SET status = ?, finished_at = COALESCE(finished_at, NOW()) WHERE id = ?', [status, batchId]);
    return;
  }
  await db.query('UPDATE ai_job_batches SET status = ? WHERE id = ?', [status, batchId]);
}

async function requeueJob(db, jobId, retryCount) {
  const [result] = await db.query(
    `UPDATE ai_jobs SET status = ?, error = NULL, started_at = NULL, finished_at = NULL,
        dispatch_started_at = NULL, failure_code = NULL, retry_count = retry_count + 1
      WHERE status = 'failed' AND failure_code IS NULL AND retry_count = ? AND id = ?`, ['pending', retryCount, jobId]);
  return result.affectedRows;
}

module.exports = {
  insertJob, findJob, findLatestResult, listLatestJobResults, findJobForReferences, listBatchJobs,
  findBatchProgress, listBatchJobProgress, hasJobResults, findBatchSourceProjection, findBatchDraftMaterial,
  findLegacyBatchSourceJob, findLegacyJobActivitySources, findJobReviewCredits,
  listNewsSourceAlbums, listSharedNewsSourceAlbumIds,
  listPresets, listForbiddenWords, finishBatch, requeueJob, listRecoverableWechatDrafts, discardRecoverableWechatDraft,
  findNewsJobReceipt, insertNewsJobReceipt, hasLegacyGenerateKey, blockNewsRetry, startNewsDispatch, failNewsJob,
};

async function findDefaultPreset(db, orgId) {
  const [rows] = await db.query('SELECT * FROM org_presets WHERE org_id = ? AND is_default = 1 LIMIT 1', [orgId]);
  return rows && rows.length ? rows[0] : null;
}

async function findDefaultPresetForbiddenWords(db, orgId) {
  const [rows] = await db.query(
    'SELECT forbidden_words FROM org_presets WHERE org_id = ? AND is_default = 1 LIMIT 1', [orgId]);
  return rows && rows.length ? rows[0] : null;
}

module.exports.findDefaultPreset = findDefaultPreset;
module.exports.findDefaultPresetForbiddenWords = findDefaultPresetForbiddenWords;

// ---- 通用 AI 任务查询（排版/段落改写等任务共用）----
async function findJobByClientRequestId(db, { userId, clientRequestId }) {
  const [rows] = await db.query(
    'SELECT id,options,unit_id,organization_id,project_id FROM ai_jobs WHERE user_id=? AND client_request_id=? ORDER BY id LIMIT 1',
    [userId, clientRequestId]);
  return rows && rows.length ? rows[0] : null;
}

/** 排版任务回查（带 unit 与 options 过滤） */
async function findLayoutJob(db, { userId, clientRequestId, unitId, purpose, orgScope, organizationId, includeResult = true }) {
  const revisionSources = purpose === 'wechat-revision' ? `,
      CASE WHEN j.status='succeeded' THEN JSON_EXTRACT(j.options,'$.newsSourceScope') END AS newsSourceScope,
      CASE WHEN j.status='succeeded' AND (JSON_EXTRACT(j.options,'$.newsSourceScope') IS NULL OR
        (JSON_LENGTH(JSON_EXTRACT(j.options,'$.newsSourceScope.photoIds')) > 0 AND
         JSON_EXTRACT(j.options,'$.newsSourceScope.photoProjects') IS NULL)) THEN j.prompt_text END AS prompt_text` : '';
  const result = includeResult ? ',r.extra' : '';
  const join = includeResult ? ' LEFT JOIN ai_results r ON r.job_id=j.id' : '';
  const order = includeResult ? ' ORDER BY r.id DESC' : '';
  const [rows] = await db.query(
    `SELECT j.id,j.status,j.error,j.failure_code${result}${revisionSources} FROM ai_jobs j${join}
      WHERE j.user_id=? AND j.client_request_id=? AND j.unit_id <=> ?
        AND JSON_UNQUOTE(JSON_EXTRACT(j.options,'$.purpose'))=?
        AND JSON_UNQUOTE(JSON_EXTRACT(j.options,'$.organizationScope'))=?
        AND (j.organization_id IS NULL OR j.organization_id <=> ?) ${order} LIMIT 1`,
    [userId, clientRequestId, unitId, purpose, orgScope, organizationId]);
  return rows && rows.length ? rows[0] : null;
}

async function readLayoutJobResult(db, jobId) {
  const [rows] = await db.query('SELECT extra FROM ai_results WHERE job_id=? ORDER BY id DESC LIMIT 1', [jobId]);
  return rows[0]?.extra;
}

async function listStyleBlocksForLayout(db, { orgId, unitScopeSql, params }) {
  const [rows] = await db.query(
    `SELECT id,type,name FROM wechat_style_blocks WHERE org_id <=> ? ${unitScopeSql} ORDER BY id LIMIT 500`,
    [orgId, ...params]);
  return rows || [];
}

/** 段落改写回查（只取 markdown） */
async function findParagraphRewriteJob(db, { userId, clientRequestId, unitId, organizationId }) {
  const [rows] = await db.query(
    `SELECT j.id,j.status,j.error,r.markdown FROM ai_jobs j
       LEFT JOIN ai_results r ON r.job_id=j.id
      WHERE j.user_id=? AND j.client_request_id=? AND j.unit_id <=> ? AND j.organization_id=?
        AND JSON_UNQUOTE(JSON_EXTRACT(j.options,'$.purpose'))='paragraph-rewrite'
      ORDER BY r.id DESC LIMIT 1`, [userId, clientRequestId, unitId, organizationId]);
  return rows && rows.length ? rows[0] : null;
}

module.exports.findJobByClientRequestId = findJobByClientRequestId;
module.exports.findLayoutJob = findLayoutJob;
module.exports.readLayoutJobResult = readLayoutJobResult;
module.exports.listStyleBlocksForLayout = listStyleBlocksForLayout;
module.exports.findParagraphRewriteJob = findParagraphRewriteJob;

/** 批量任务：建批次与逐渠道任务 */
async function findBatchReceipt(db, { userId, clientRequestId }) {
  const [rows] = await db.query('SELECT id, user_id, unit_id, organization_id, request_hash FROM ai_job_batches WHERE user_id = ? AND client_request_id = ?',
    [userId, clientRequestId]);
  return rows[0] || null;
}

async function addJobTokens(db, jobId, tokens) {
  await db.query('UPDATE ai_jobs SET tokens_used = COALESCE(tokens_used, 0) + ? WHERE id = ?', [tokens, jobId]);
}

async function insertJobBatch(conn, row) {
  const [result] = await conn.query(
    'INSERT INTO ai_job_batches (user_id, project_id, unit_id, form_snapshot, selected_photo_ids, status, organization_id, client_request_id, request_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())',
    [row.userId, row.projectId, row.unitId, JSON.stringify(row.formSnapshot), JSON.stringify(row.selectedPhotoIds),
      row.status, row.organizationId, row.clientRequestId, row.requestHash]);
  return result;
}

async function insertBatchJob(conn, row) {
  const [result] = await conn.query(
    'INSERT INTO ai_jobs (user_id, project_id, unit_id, status, model, prompt_text, options, client_request_id, batch_id, channel_key, organization_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())',
    [row.userId || null, row.projectId, row.unitId || null, 'pending', 'default', row.prompt,
      JSON.stringify(row.options), null, row.batchId, row.channelKey, row.organizationId]);
  return result;
}

module.exports.listNewsPhotoOcr = listNewsPhotoOcr;
module.exports.findBatchReceipt = findBatchReceipt;
module.exports.addJobTokens = addJobTokens;
module.exports.insertJobBatch = insertJobBatch;
module.exports.insertBatchJob = insertBatchJob;
