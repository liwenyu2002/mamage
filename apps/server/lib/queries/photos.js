const { IMAGE_EXTENSION_PATTERN, VIDEO_EXTENSION_PATTERN } = require('../editor_shared/mediaKind.mjs');
const { readPhotoTags } = require('../photo_tags');
const { withEditorPick, photoTagStrings } = require('../editor_shared/photoTags.mjs');
// 照片相关 SQL 的 dao 层。
// 约定：只放 SQL 与返回值整形，不做权限判断、不拼业务错误码——那些留在 routes/ 里。
// 新写的查询请优先加到这里，routes 负责编排。
const { parseRecordId } = require('../record_id');
const { photoOwnerFilter, unitRoleAllows } = require('../access_policy');
const { LIVE_RECIPIENT_GRANT } = require('./internal_shares');
const { photoContentWhere } = require('./photo_content');

// Some older uploads have only a playback URL or the original video's extension.
const VIDEO_MEDIA_SQL = `(COALESCE(p.type, '') = 'video' OR COALESCE(p.type, '') LIKE 'video/%' OR COALESCE(p.type, '') LIKE 'video-%' OR (NULLIF(TRIM(p.playback_url), '') IS NOT NULL
    AND TRIM(p.playback_url) NOT LIKE 'data:image/%'
    AND LOWER(SUBSTRING_INDEX(SUBSTRING_INDEX(TRIM(p.playback_url), '?', 1), '#', 1)) NOT REGEXP '${IMAGE_EXTENSION_PATTERN}')
  OR LOWER(SUBSTRING_INDEX(SUBSTRING_INDEX(COALESCE(p.url, ''), '?', 1), '#', 1)) REGEXP '${VIDEO_EXTENSION_PATTERN}')`;


function mediaTypeWhere(mediaType) {
  if (mediaType === 'video') return VIDEO_MEDIA_SQL;
  if (mediaType === 'image') return `NOT ${VIDEO_MEDIA_SQL}`;
  return null;
}

/** 取照片原始文件行（同组织范围）；photoId 为空或跨组织时返回 null */
async function findScopedPhotoSource(db, id, orgId) {
  let sql = 'SELECT id, url, thumb_url AS thumbUrl, public_download_url AS publicDownloadUrl, playback_url AS playbackUrl,'
    + ' title, type, adjustments FROM photos WHERE id = ?';
  const params = [id];
  if (orgId === null) sql += ' AND organization_id IS NULL';
  else { sql += ' AND organization_id = ?'; params.push(orgId); }
  sql += ' LIMIT 1';
  const [rows] = await db.query(sql, params);
  return rows && rows.length ? rows[0] : null;
}

/** 批量删照片（调用方负责事务与关联表） */
async function deletePhotosByIds(conn, ids) {
  if (!Array.isArray(ids) || !ids.length) return { affectedRows: 0 };
  const [result] = await conn.query('DELETE FROM photos WHERE id IN (?)', [ids]);
  return result;
}

/** 锁住相册行并取 photo_ids，用于删除后回写 */
async function lockProjectPhotoIds(conn, projectId) {
  const [rows] = await conn.query('SELECT photo_ids FROM projects WHERE id = ? FOR UPDATE', [projectId]);
  return rows && rows.length ? rows[0] : null;
}

function parseProjectPhotoIds(value) {
  if (Buffer.isBuffer(value)) value = value.toString('utf8');
  if (typeof value === 'string') {
    let decoded;
    try { decoded = JSON.parse(value); } catch { /* Older albums used comma-separated IDs. */ }
    value = Array.isArray(decoded) ? decoded : value.split(',');
  }
  const entries = Array.isArray(value) ? value : [value];
  return entries.map(id => parseRecordId(typeof id === 'string' ? id.trim() : id)).filter(Boolean);
}

/** 回写相册的 photo_ids（空数组写 NULL） */
async function updateProjectPhotoIds(conn, projectId, photoIds) {
  const payload = Array.isArray(photoIds) && photoIds.length ? JSON.stringify(photoIds) : null;
  await conn.query('UPDATE projects SET photo_ids = ? WHERE id = ?', [payload, projectId]);
}

async function readPhotoMediaInOrganization(db, id, orgId) {
  const [[photo]] = await db.query(
    'SELECT id, title, url, thumb_url FROM photos WHERE id = ? AND organization_id <=> ? LIMIT 1', [id, orgId]
  );
  return photo;
}

async function listSceneryPhotos(db, workspace, { before, limit }) {
  const owner = photoOwnerFilter(workspace, 'p');
  const unit = 'COALESCE(pr.unit_id, p.unit_id)';
  const hasUnit = workspace.enabled && workspace.unitId;
  const canReadUnit = workspace.collegeAdmin || unitRoleAllows(workspace.role, 'read');
  const unitScope = hasUnit ? {
    sql: `((${unit} = ? AND ? = 1) OR EXISTS (
      SELECT 1 FROM internal_shares s
      WHERE s.organization_id = p.organization_id AND s.source_unit_id = ${unit}
        AND s.target_unit_id = ? AND (s.target_user_id IS NULL OR s.target_user_id = ?)
        AND s.mode IN ('read', 'collaborate') AND ${LIVE_RECIPIENT_GRANT}
        AND ((s.share_type = 'album' AND s.project_id = p.project_id)
          OR (s.share_type = 'collection' AND EXISTS (
            SELECT 1 FROM internal_share_items si WHERE si.share_id = s.id AND si.photo_id = p.id)))
    ))`, params: [workspace.unitId, Number(canReadUnit), workspace.unitId, workspace.userId],
  } : { sql: `${unit} IS NULL`, params: [] };
  const restriction = workspace.collegeAdmin ? '' : 'AND (pr.restricted_to_user_id IS NULL OR pr.restricted_to_user_id = ?)';
  const [rows] = await db.query(`
    SELECT p.id, p.project_id AS projectId, pr.name AS projectName, p.title,
           p.original_filename AS originalFilename, p.description, p.tags,
           p.url, p.thumb_url AS thumbUrl, p.adjustments
    FROM photos p
    LEFT JOIN projects pr ON pr.id = p.project_id AND pr.organization_id <=> p.organization_id
    WHERE p.organization_id <=> ?
      AND (p.project_id IS NULL OR pr.id IS NOT NULL)
      AND COALESCE(p.type, 'normal') IN ('normal', 'cover', 'photo', 'image')
      AND ${mediaTypeWhere('image')}
      AND ${unitScope.sql} ${restriction} ${owner.sql}
      ${photoContentWhere('no-faces')}
      ${before ? 'AND p.id < ?' : ''}
    ORDER BY p.id DESC LIMIT ?
  `, [workspace.orgId, ...unitScope.params, ...(restriction ? [workspace.userId] : []), ...owner.params,
    ...(before ? [before] : []), limit]);
  return rows;
}

module.exports = {
  readPhotoMediaInOrganization, listSceneryPhotos,
  VIDEO_MEDIA_SQL, mediaTypeWhere, findScopedPhotoSource,
  deletePhotosByIds,
  lockProjectPhotoIds,
  parseProjectPhotoIds, updateProjectPhotoIds,
};

// ---- 动态条件查询（sql/params 由路由拼接，dao 只执行与整形）----
async function queryDynamic(db, { sql, params }) {
  const [rows] = await db.query(sql, params);
  return rows || [];
}

async function queryDynamicWithFallback(db, { sql, params, fallbackSql }) {
  try {
    const [rows] = await db.query(sql, params);
    return { rows: rows || [], degraded: false };
  } catch (err) {
    if (!fallbackSql) throw err;
    const [rows] = await db.query(fallbackSql, params);
    return { rows: rows || [], degraded: true };
  }
}

async function executeDynamic(conn, { sql, params }) {
  const [result] = await conn.query(sql, params);
  return result;
}

async function lockRowsDynamic(conn, { sql, params }) {
  const [rows] = await conn.query(`${sql} FOR UPDATE`, params);
  return rows || [];
}

module.exports.queryDynamic = queryDynamic;
module.exports.queryDynamicWithFallback = queryDynamicWithFallback;
module.exports.executeDynamic = executeDynamic;
module.exports.lockRowsDynamic = lockRowsDynamic;

/** 素材列表：主查询失败时按降级 SQL 重试（缺列/缺表） */
async function queryWithDegradedFallback(db, { sql, degradedSql, params }) {
  try {
    const [rows] = await db.query(sql, params);
    return rows || [];
  } catch (err) {
    const soft = err && (err.code === 'ER_BAD_FIELD_ERROR' || err.code === 'ER_NO_SUCH_TABLE'
      || /Unknown column|doesn't exist/i.test(String(err.message || '')));
    if (soft && degradedSql) {
      const [rows] = await db.query(degradedSql, params);
      return rows || [];
    }
    throw err;
  }
}

/** 环节归属校验（照片分配到时间线环节前） */
async function findSectionWithProjectScope(conn, { sectionId, orgId }) {
  const [rows] = await conn.query(
    `SELECT s.id, s.project_id AS projectId
       FROM project_timeline_sections s
       JOIN projects p ON p.id = s.project_id
      WHERE s.id = ?${orgId === null ? ' AND p.organization_id IS NULL' : ' AND p.organization_id = ?'}`,
    orgId === null ? [sectionId] : [sectionId, orgId]);
  return rows && rows.length ? rows[0] : null;
}

/** 编辑保存前的归属行（加锁） */
async function lockPhotoForEditing(conn, photoId, orgId) {
  const [rows] = await conn.query(
    'SELECT id, url, adjustments, description, description_source, tags, tags_source FROM photos WHERE id = ? AND organization_id <=> ? FOR UPDATE', [photoId, orgId]);
  return rows[0];
}

/** 编辑保存后回读完整照片行 */
async function findPhotoDetail(db, photoId) {
  const [rows] = await db.query(
    `SELECT p.id, p.project_id AS projectId, p.timeline_section_id AS timelineSectionId,
            pts.name AS timelineSectionName, pts.section_time AS timelineSectionTime,
            p.url, p.thumb_url AS thumbUrl, p.public_download_url AS publicDownloadUrl, p.playback_url AS playbackUrl,
            p.title, p.original_filename AS originalFilename, p.description, p.adjustments, p.tags,
            p.description_source AS descriptionSource, p.tags_source AS tagsSource,
            ai_status AS aiStatus, ai_error AS aiError, ai_started_at AS aiStartedAt, ai_finished_at AS aiFinishedAt
       FROM photos p
       LEFT JOIN project_timeline_sections pts ON p.timeline_section_id = pts.id
      WHERE p.id = ?`, [photoId]);
  return rows && rows.length ? rows[0] : null;
}

module.exports.queryWithDegradedFallback = queryWithDegradedFallback;
module.exports.findSectionWithProjectScope = findSectionWithProjectScope;
module.exports.lockPhotoForEditing = lockPhotoForEditing;
module.exports.findPhotoDetail = findPhotoDetail;

async function saveEditedMetadata(conn, photo, { description, tags, recommend, adjustments, expectedMetadata }) {
  const fields = {};
  if (description !== undefined) {
    fields.description = description === null ? null : String(description);
    fields.description_source = 'editor';
  }
  if (tags !== undefined) {
    const values = typeof tags === 'string' ? readPhotoTags(tags, tags.trim() ? [tags] : []) : tags;
    fields.tags = values === null ? null : JSON.stringify(values);
    fields.tags_source = 'editor';
  } else if (recommend !== undefined) {
    const current = readPhotoTags(photo.tags, photo.tags == null ? [] : [photo.tags]);
    const next = withEditorPick(current, recommend);
    // Canonicalizing a legacy string without changing a pick preserves its attribution.
    if (next !== current || typeof photo.tags === 'string') fields.tags = JSON.stringify(next);
    if (next !== current) fields.tags_source = 'editor';
  }
  if (expectedMetadata) {
    const current = { description: photo.description ?? '', descriptionSource: photo.description_source,
      tags: photoTagStrings(readPhotoTags(photo.tags)), tagsSource: photo.tags_source };
    const conflicts = [];
    if (description !== undefined && Object.hasOwn(expectedMetadata, 'description') && current.descriptionSource !== 'ai'
      && current.description !== expectedMetadata.description && current.description !== (fields.description ?? '')) conflicts.push('description');
    if (tags !== undefined && Object.hasOwn(expectedMetadata, 'tags') && current.tagsSource !== 'ai') {
      const stored = JSON.stringify(current.tags);
      if (stored !== JSON.stringify(expectedMetadata.tags) && stored !== JSON.stringify(photoTagStrings(readPhotoTags(tags)))) conflicts.push('tags');
    }
    if (conflicts.length) return { fields: conflicts, current };
  }
  if (adjustments !== undefined) fields.adjustments = JSON.stringify(adjustments);
  if (Object.keys(fields).length) await conn.query('UPDATE photos SET ? WHERE id = ?', [fields, photo.id]);
}

module.exports.saveEditedMetadata = saveEditedMetadata;
