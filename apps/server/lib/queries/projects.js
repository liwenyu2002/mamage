// 相册（projects）与时间线环节（project_timeline_sections）的 dao 层。
// 约定同 lib/queries/photos.js：只放 SQL 与行整形，不做权限判断与错误码。

const { usableFaceSql } = require('../face_result_policy');
const { exactPhotoTag } = require('../photo_tags');
const { mediaTypeWhere } = require('./photos');
const { photoOwnerFilter } = require('../access_policy');
const { projectListScope } = require('../workspace_access');
const { parseRecordId } = require('../record_id');

const SECTION_COLUMNS = 'id, project_id AS projectId, name, section_time AS sectionTime, sort_order AS sortOrder';

/** 批量取时间线环节，按相册分组 */
async function listTimelineSectionsByProjects(db, projectIds) {
  const ids = (Array.isArray(projectIds) ? projectIds : [projectIds])
    .map(Number).filter(id => Number.isFinite(id) && id > 0);
  if (!ids.length) return [];
  const [rows] = await db.query(
    `SELECT ${SECTION_COLUMNS} FROM project_timeline_sections
      WHERE project_id IN (?) ORDER BY project_id ASC, sort_order ASC, id ASC`, [ids]);
  return rows || [];
}

/** 锁住某相册的环节行（替换环节前用） */
async function lockTimelineSections(conn, projectId) {
  const [rows] = await conn.query(
    'SELECT id, name FROM project_timeline_sections WHERE project_id = ? FOR UPDATE', [projectId]);
  return rows || [];
}

async function updateTimelineSection(conn, { id, projectId, name, sectionTime, sortOrder }) {
  await conn.query(
    `UPDATE project_timeline_sections
        SET name = ?, section_time = ?, sort_order = ?, updated_at = NOW()
      WHERE id = ? AND project_id = ?`,
    [name, sectionTime || null, sortOrder, id, projectId]);
}

async function insertTimelineSection(conn, { projectId, name, sectionTime, sortOrder }) {
  const [result] = await conn.query(
    `INSERT INTO project_timeline_sections (project_id, name, section_time, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, NOW(), NOW())`,
    [projectId, name, sectionTime || null, sortOrder]);
  return result;
}

async function deleteTimelineSectionsExcept(conn, projectId, keepIds) {
  if (Array.isArray(keepIds) && keepIds.length) {
    await conn.query('DELETE FROM project_timeline_sections WHERE project_id = ? AND id NOT IN (?)', [projectId, keepIds]);
    return;
  }
  await conn.query('DELETE FROM project_timeline_sections WHERE project_id = ?', [projectId]);
}

async function findTimelineSectionByName(db, projectId, name, excludeId = null) {
  const sql = excludeId
    ? 'SELECT id FROM project_timeline_sections WHERE project_id = ? AND name = ? AND id <> ?'
    : 'SELECT id FROM project_timeline_sections WHERE project_id = ? AND name = ?';
  const params = excludeId ? [projectId, name, excludeId] : [projectId, name];
  const [rows] = await db.query(sql, params);
  return rows || [];
}

async function nextTimelineSortOrder(db, projectId) {
  const [[row]] = await db.query(
    'SELECT COALESCE(MAX(sort_order), -1) AS maxOrder FROM project_timeline_sections WHERE project_id = ?', [projectId]);
  return Number(row && row.maxOrder) + 1;
}

async function updateTimelineSectionFields(db, { name, sectionTime, sortOrder, sectionId, projectId }) {
  const fields = { name, section_time: sectionTime, sort_order: sortOrder };
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  const assignments = entries.map(([column]) => `${column} = ?`);
  await db.query(
    `UPDATE project_timeline_sections SET ${assignments.join(', ')}, updated_at = NOW() WHERE id = ? AND project_id = ?`,
    [...entries.map(([, value]) => value), sectionId, projectId]);
}

async function findTimelineSectionRow(db, sectionId, projectId) {
  const [[row]] = await db.query(
    `SELECT ${SECTION_COLUMNS} FROM project_timeline_sections WHERE id = ? AND project_id = ?`, [sectionId, projectId]);
  return row || null;
}

module.exports = {
  listTimelineSectionsByProjects,
  lockTimelineSections,
  updateTimelineSection,
  insertTimelineSection,
  deleteTimelineSectionsExcept,
  findTimelineSectionByName,
  nextTimelineSortOrder,
  updateTimelineSectionFields,
  findTimelineSectionRow,
};

// ---- 时间线环节：删除 / 重排 / 归属查询 ----
async function deleteTimelineSection(conn, { sectionId, projectId }) {
  const [result] = await conn.query('DELETE FROM project_timeline_sections WHERE id = ? AND project_id = ?', [sectionId, projectId]);
  return Number(result && result.affectedRows) || 0;
}

async function unassignPhotosFromSection(conn, { projectId, sectionId }) {
  const [result] = await conn.query(
    'UPDATE photos SET timeline_section_id = NULL WHERE project_id = ? AND timeline_section_id = ?', [projectId, sectionId]);
  return Number(result && result.affectedRows) || 0;
}

async function reorderTimelineSections(conn, projectId, ids) {
  await conn.query(
    'UPDATE project_timeline_sections SET sort_order = FIELD(id, ?) - 1, updated_at = NOW() WHERE project_id = ? AND id IN (?)',
    [ids, projectId, ids]);
}

// ---- 相册删除 ----
function organizationScope(orgId, alias = 'p') {
  return orgId === null ? { sql: `${alias}.organization_id IS NULL`, params: [] }
    : { sql: `${alias}.organization_id = ?`, params: [orgId] };
}

async function lockScopedProject(conn, { id, orgId }, includeMeta = false) {
  const org = organizationScope(orgId);
  const [rows] = await conn.query(
    `SELECT p.id${includeMeta ? ', p.meta' : ''} FROM projects p WHERE p.id = ? AND ${org.sql} FOR UPDATE`,
    [id, ...org.params]);
  return rows || [];
}

async function lockProjectMetadata(conn, scope) {
  const [row] = await lockScopedProject(conn, scope, true);
  return row || null;
}

async function findForeignPhotosInProject(conn, { projectId, userId }) {
  const [rows] = await conn.query(
    'SELECT id FROM photos WHERE project_id = ? AND NOT (photographer_id <=> ?) LIMIT 1 FOR UPDATE', [projectId, userId]);
  return rows || [];
}

async function lockProjectPhotos(conn, projectId) {
  const [rows] = await conn.query(
    `SELECT id, url, thumb_url AS thumbUrl, public_download_url AS publicDownloadUrl, playback_url AS playbackUrl, adjustments
       FROM photos WHERE project_id = ? FOR UPDATE`, [projectId]);
  return rows || [];
}

async function deletePhotosInProject(conn, projectId) {
  await conn.query('DELETE FROM photos WHERE project_id = ?', [projectId]);
}

async function deleteProjectRow(conn, projectId) {
  const [result] = await conn.query('DELETE FROM projects WHERE id = ?', [projectId]);
  return Number(result && result.affectedRows) || 0;
}

module.exports.deleteTimelineSection = deleteTimelineSection;
module.exports.unassignPhotosFromSection = unassignPhotosFromSection;
module.exports.reorderTimelineSections = reorderTimelineSections;
module.exports.lockScopedProject = lockScopedProject;
module.exports.lockProjectMetadata = lockProjectMetadata;
module.exports.findForeignPhotosInProject = findForeignPhotosInProject;
module.exports.lockProjectPhotos = lockProjectPhotos;
module.exports.deletePhotosInProject = deletePhotosInProject;
module.exports.deleteProjectRow = deleteProjectRow;

// ---- 列表簇：首页取最新 + 分页 ----
function projectReadColumns(includePhotoIds) {
  return `p.id, p.uuid, p.name AS projectName, p.description, CAST(p.event_date AS CHAR) AS eventDate,
    p.meta, ${includePhotoIds ? 'p.photo_ids AS photoIds, ' : ''}p.tags, p.admin_id AS adminId, p.unit_id AS unitId,
    p.created_at AS createdAt, p.updated_at AS updatedAt`;
}

function visibleProjectScope(orgId, workspace) {
  const org = organizationScope(orgId);
  const unit = projectListScope(workspace);
  return { sql: `${org.sql} AND ${unit.sql}`, params: [...org.params, ...unit.params] };
}

/** 最新若干相册（首页用），orgId 为 null 时取"无组织"相册 */
async function listLatestProjects(db, { orgId, workspace, limit }) {
  const scope = visibleProjectScope(orgId, workspace);
  const [rows] = await db.query(`SELECT ${projectReadColumns(!workspace.ownPhotosOnly)}
    FROM projects p WHERE ${scope.sql} ORDER BY p.created_at DESC LIMIT ?`, [...scope.params, limit]);
  return rows || [];
}

async function listProjectsPage(db, { orgId, workspace, keyword, dateFrom, dateTo, sortKey, ascending, pageSize, offset, compact = false }) {
  const conditions = [], params = [];
  if (keyword) {
    const matches = ['p.name LIKE ?', 'p.description LIKE ?', 'p.meta LIKE ?', 'p.tags LIKE ?', 'p.event_date LIKE ?'];
    const like = `%${keyword}%`;
    params.push(...matches.map(() => like));
    const photoId = parseRecordId(keyword);
    if (photoId) {
      const photoOrg = organizationScope(orgId, 'ph');
      const owner = photoOwnerFilter(workspace, 'ph');
      matches.push(`p.id = (SELECT ph.project_id FROM photos ph WHERE ph.id = ?
        AND ${photoOrg.sql}${owner.sql})`);
      params.push(photoId, ...photoOrg.params, ...owner.params);
    }
    conditions.push(`(${matches.join(' OR ')})`);
  }
  if (dateFrom) {
    conditions.push('COALESCE(p.event_date, DATE(p.created_at)) >= ?');
    params.push(dateFrom);
  }
  if (dateTo) {
    conditions.push('COALESCE(p.event_date, DATE(p.created_at)) < DATE_ADD(?, INTERVAL 1 DAY)');
    params.push(dateTo);
  }
  const scope = visibleProjectScope(orgId, workspace);
  conditions.push(scope.sql);
  params.push(...scope.params);
  const where = conditions.join(' AND ');
  const [[count]] = await db.query(`SELECT COUNT(*) AS total FROM projects p WHERE ${where}`, params);
  const total = Number(count?.total) || 0;
  if (!total) return { rows: [], total };

  const order = ascending ? 'ASC' : 'DESC';
  const orderBy = sortKey === 'eventDate'
    ? `p.event_date ${order}, p.created_at DESC, p.id DESC`
    : `p.created_at ${order}, p.id ${order}`;
  const [rows] = await db.query(
    `SELECT ${projectReadColumns(!compact && !workspace.ownPhotosOnly)} FROM projects p WHERE ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]);
  if (!compact || !rows?.length) return { rows: rows || [], total };

  const photoScope = projectListPhotoScope(rows.map(row => row.id), orgId, workspace);
  const [counts] = await db.query(`SELECT p.project_id AS projectId, COUNT(*) AS photoCount
    FROM photos p WHERE ${photoScope.sql} GROUP BY p.project_id`, photoScope.params);
  const byProject = new Map(counts.map(row => [Number(row.projectId), Number(row.photoCount)]));
  return { rows: rows.map(row => ({ ...row, photoCount: byProject.get(Number(row.id)) ?? 0 })), total };
}

module.exports.listLatestProjects = listLatestProjects;
module.exports.listProjectsPage = listProjectsPage;

function projectListPhotoScope(projectIds, orgId, workspace) {
  const org = organizationScope(orgId);
  const owner = photoOwnerFilter(workspace, 'p');
  return { sql: `p.project_id IN (?) AND ${org.sql}${owner.sql}`, params: [projectIds, ...org.params, ...owner.params] };
}

async function listProjectPreviewPhotos(db, { projectIds, orgId, workspace, latestLimit = 6 }) {
  const ids = projectIds.map(Number).filter(id => Number.isFinite(id) && id > 0);
  if (!ids.length) return [];

  const limit = Math.max(1, Math.min(12, Number(latestLimit) || 6));
  const scope = projectListPhotoScope(ids, orgId, workspace);
  const group = exactPhotoTag('p', '合影');
  const pick = exactPhotoTag('p', '推荐');
  const columns = 'p.id, p.project_id AS projectId, p.url, p.thumb_url AS thumbUrl, p.tags, p.type, p.created_at';
  const where = `${scope.sql} AND ${mediaTypeWhere('image')}`;
  try {
    // Keep the window result narrow. Only join the latest photos and each
    // album's winning cover back to their full preview fields.
    const [rows] = await db.query(`
      SELECT ${columns}
      FROM (
        SELECT p.id,
          ROW_NUMBER() OVER (PARTITION BY p.project_id ORDER BY p.created_at DESC, p.id DESC) AS latestRank,
          ROW_NUMBER() OVER (PARTITION BY p.project_id
            ORDER BY (${group.sql}) DESC, (${pick.sql}) DESC, p.created_at DESC, p.id DESC) AS coverRank
        FROM photos p WHERE ${where}
      ) ranked
      JOIN photos p ON p.id = ranked.id
      WHERE ranked.latestRank <= ? OR ranked.coverRank = 1
      ORDER BY p.project_id ASC, p.created_at DESC, p.id DESC`,
    [...group.params, ...pick.params, ...scope.params, limit]);
    return rows || [];
  } catch (error) {
    // Keep the unranked read for servers that lack window functions.
    console.warn('[projects] preview window query fallback:', error?.message || error);
    const [rows] = await db.query(`SELECT ${columns} FROM photos p WHERE ${where}
      ORDER BY p.created_at DESC, p.id DESC`, scope.params);
    return rows || [];
  }
}

async function listSceneryProjects(db, { orgId, workspace }) {
  const scope = visibleProjectScope(orgId, workspace);
  const columns = projectReadColumns(!workspace.ownPhotosOnly);
  try {
    const [rows] = await db.query(`SELECT ${columns} FROM projects p
      WHERE p.type = 'scenery' AND ${scope.sql} ORDER BY p.created_at DESC`, scope.params);
    return rows || [];
  } catch {
    // Older project schemas may lack a type column.
    const [rows] = await db.query(`SELECT ${columns} FROM projects p
      WHERE (p.name LIKE ? OR p.tags LIKE ?) AND ${scope.sql}`, ['%scenery%', '%scenery%', ...scope.params]);
    return rows || [];
  }
}

async function listSceneryProjectPhotos(db, { projectIds, orgId, workspace }) {
  if (!projectIds.length) return [];
  const scope = projectListPhotoScope(projectIds, orgId, workspace);
  const [rows] = await db.query(`SELECT p.id, p.project_id AS projectId, p.url, p.thumb_url AS thumbUrl,
    p.title, p.type, p.tags, p.photographer_id AS photographerId, p.created_at
    FROM photos p WHERE ${scope.sql} ORDER BY p.created_at DESC, p.id DESC`, scope.params);
  return rows || [];
}

async function listProjectImportStatuses(db, { projectIds, orgId, workspace }) {
  if (!projectIds.length) return [];
  const scope = visibleProjectScope(orgId, workspace);
  const ownImports = workspace.ownPhotosOnly ? ' AND requested_by = ?' : '';
  const [rows] = await db.query(`SELECT p.id AS projectId, j.status, j.scan_status AS scanStatus,
      j.discovered_count AS discoveredCount, j.reported_total AS reportedTotal,
      j.selected_count AS selectedCount,
      (SELECT COUNT(*) FROM external_import_items i WHERE i.job_id = j.id AND i.status = 'done') AS doneCount
    FROM projects p JOIN external_import_jobs j ON j.id = (
      SELECT MAX(id) FROM external_import_jobs WHERE project_id = p.id${ownImports}
    ) WHERE p.id IN (?) AND ${scope.sql} AND j.status <> 'completed'`,
  [...(workspace.ownPhotosOnly ? [workspace.userId] : []), projectIds, ...scope.params]);
  return rows || [];
}

module.exports.listProjectPreviewPhotos = listProjectPreviewPhotos;
module.exports.listSceneryProjects = listSceneryProjects;
module.exports.listSceneryProjectPhotos = listSceneryProjectPhotos;
module.exports.listProjectImportStatuses = listProjectImportStatuses;

async function findProjectDetail(db, { id, orgId, includePhotoIds }) {
  const org = organizationScope(orgId);
  const [[row]] = await db.query(
    `SELECT ${projectReadColumns(includePhotoIds)} FROM projects p WHERE p.id = ? AND ${org.sql}`, [id, ...org.params]);
  return row || null;
}

function projectPhotoScope({ projectId, orgId, photographerId }, alias = 'ph') {
  const org = organizationScope(orgId, alias);
  const conditions = [`${alias}.project_id = ?`, org.sql];
  const params = [projectId, ...org.params];
  if (photographerId != null) {
    conditions.push(`${alias}.photographer_id = ?`);
    params.push(photographerId);
  }
  return { where: conditions.join(' AND '), params };
}

const projectPhotoOrder = 'ph.created_at ASC, ph.id ASC';

async function listProjectDetailPhotos(db, scope, { pageSize, cursor } = {}) {
  const { where, params } = projectPhotoScope(scope);
  const seek = cursor ? ' AND (ph.created_at > ? OR (ph.created_at = ? AND ph.id > ?))' : '';
  if (cursor) params.push(cursor.createdAt, cursor.createdAt, cursor.photoId);
  if (pageSize) params.push(pageSize + 1);
  const sql = `
    SELECT
      ph.id,
      ph.uuid,
      ph.project_id AS projectId,
      ph.timeline_section_id AS timelineSectionId,
      ph.url,
      ph.thumb_url AS thumbUrl,
      ph.public_download_url AS publicDownloadUrl,
      ph.playback_url AS playbackUrl,
      /* local_path column removed from schema; do not select it */
      ph.title,
      ph.original_filename AS originalFilename,
      ph.description,
      ph.description_source AS descriptionSource,
      ph.tags_source AS tagsSource,
      ph.adjustments,
      ph.tags,
      ph.ai_status AS aiStatus,
      ph.ai_score AS aiScore,
      ph.ai_quality AS aiQuality,
      ph.ai_error AS aiError,
      ph.ai_started_at AS aiStartedAt,
      ph.ai_finished_at AS aiFinishedAt,
      ph.type,
      ph.photographer_id AS photographerId,
      pts.name AS timelineSectionName,
      pts.section_time AS timelineSectionTime,
      u.name AS photographerName,
      ph.created_at AS createdAt,
      ph.updated_at AS updatedAt${pageSize ? ", DATE_FORMAT(ph.created_at, '%Y-%m-%d %H:%i:%s.%f') AS cursorCreatedAt" : ''}
    FROM photos ph
    LEFT JOIN users u ON ph.photographer_id = u.id
    LEFT JOIN project_timeline_sections pts ON ph.timeline_section_id = pts.id
    WHERE ${where}${seek}
    ORDER BY ${projectPhotoOrder}${pageSize ? ' LIMIT ?' : ''}`;
  try {
    const [rows] = await db.query(sql, params);
    return rows || [];
  } catch (error) {
    // Older schemas may not yet have the AI quality fields.
    if (error.code !== 'ER_BAD_FIELD_ERROR' && !String(error.message || '').includes('Unknown column')) throw error;
    const degraded = sql.replace('ph.ai_score AS aiScore,', '').replace('ph.ai_quality AS aiQuality,', '');
    const [rows] = await db.query(degraded, params);
    return rows || [];
  }
}

async function countProjectDetailPhotos(db, scope) {
  const { where, params } = projectPhotoScope(scope);
  const [[row]] = await db.query(`SELECT COUNT(*) AS total FROM photos ph WHERE ${where}`, params);
  return Number(row.total);
}

async function listProjectDetailPhotoIds(db, scope) {
  const { where, params } = projectPhotoScope(scope);
  const [rows] = await db.query(`SELECT ph.id FROM photos ph WHERE ${where} ORDER BY ${projectPhotoOrder}`, params);
  return rows.map(row => Number(row.id));
}

async function findProjectDetailCover(db, scope) {
  const { IMAGE_EXTENSION_PATTERN, VIDEO_EXTENSION_PATTERN } = require('../editor_shared/mediaKind.mjs');
  const { where, params } = projectPhotoScope(scope, 'p');
  const group = exactPhotoTag('p', '合影');
  const pick = exactPhotoTag('p', '推荐');
  // Match the whole-album viewer's media hints and ordered URL fallbacks.
  const trim = value => `REGEXP_REPLACE(${value}, '^[[:space:]]+|[[:space:]]+$', '')`;
  const path = value => `LOWER(SUBSTRING_INDEX(SUBSTRING_INDEX(${trim(value)}, '?', 1), '#', 1))`;
  const playback = trim("COALESCE(p.playback_url, '')");
  const original = `COALESCE(NULLIF(p.url, ''), NULLIF(p.public_download_url, ''),
    NULLIF(p.playback_url, ''), p.thumb_url, '')`;
  const [[row]] = await db.query(`SELECT p.id, p.url, p.thumb_url AS thumbUrl
    FROM photos p WHERE ${where}
      AND NOT (
        REGEXP_LIKE(${trim("COALESCE(p.type, '')")}, '^video($|[/-])', 'i')
        OR (${playback} <> '' AND LOWER(${playback}) NOT LIKE 'data:image/%'
          AND ${path(playback)} NOT REGEXP '${IMAGE_EXTENSION_PATTERN}')
        OR ${path(original)} REGEXP '${VIDEO_EXTENSION_PATTERN}'
      )
    ORDER BY (2 * (${group.sql}) + (${pick.sql})) DESC, p.created_at DESC, p.id DESC LIMIT 1`,
  [...params, ...group.params, ...pick.params]);
  return row || null;
}

module.exports.listProjectDetailPhotos = listProjectDetailPhotos;
module.exports.countProjectDetailPhotos = countProjectDetailPhotos;
module.exports.listProjectDetailPhotoIds = listProjectDetailPhotoIds;
module.exports.findProjectDetailCover = findProjectDetailCover;

async function listProjectFaceNames(db, { projectId, orgId, photographerId }) {
  const orgFilter = orgId === null ? 'pf.organization_id IS NULL' : 'pf.organization_id = ?';
  const params = orgId === null ? [projectId] : [projectId, orgId];
  const photoJoin = photographerId == null ? '' : `JOIN photos ph ON ph.id = pf.photo_id
    AND ph.project_id = pf.project_id AND ph.organization_id <=> pf.organization_id`;
  const ownerFilter = photographerId == null ? '' : ' AND ph.photographer_id = ?';
  if (photographerId != null) params.push(photographerId);
  const [rows] = await db.query(
    `SELECT pf.photo_id AS photoId, pf.person_id AS personId, fp.name AS personName
       FROM photo_faces pf
       ${photoJoin}
       LEFT JOIN face_persons fp ON pf.person_id = fp.id
       WHERE pf.project_id = ? AND ${usableFaceSql('pf')} AND ${orgFilter}${ownerFilter}
       ORDER BY pf.photo_id ASC, pf.id ASC`, params);
  return rows || [];
}

module.exports.findProjectDetail = findProjectDetail;
module.exports.listProjectFaceNames = listProjectFaceNames;

/** 单个相册的列表视图字段（写入后回读） */
async function findProjectSummary(db, projectId) {
  const [rows] = await db.query(
    `SELECT p.id, p.uuid, p.name AS projectName, p.description, CAST(p.event_date AS CHAR) AS eventDate,
            p.meta, p.photo_ids AS photoIds, p.tags, p.admin_id AS adminId,
            p.created_at AS createdAt, p.updated_at AS updatedAt
       FROM projects p WHERE p.id = ?`, [projectId]);
  return rows && rows.length ? rows[0] : null;
}

module.exports.findProjectSummary = findProjectSummary;

/** 清理指向已删环节的照片归属 */
async function clearOrphanSectionAssignments(conn, projectId) {
  await conn.query(
    `UPDATE photos p
       LEFT JOIN project_timeline_sections pts
         ON p.timeline_section_id = pts.id AND pts.project_id = ?
       SET p.timeline_section_id = NULL
      WHERE p.project_id = ? AND p.timeline_section_id IS NOT NULL AND pts.id IS NULL`,
    [projectId, projectId]);
}

module.exports.clearOrphanSectionAssignments = clearOrphanSectionAssignments;

async function findProjectUnitId(db, projectId) {
  const [rows] = await db.query('SELECT unit_id FROM projects WHERE id = ? LIMIT 1', [projectId]);
  return rows && rows.length ? rows[0].unit_id : null;
}

module.exports.findProjectUnitId = findProjectUnitId;

/** 新建相册（含无 organization_id 列的老 schema 降级） */
async function insertProjectFull(conn, row) {
  const [result] = await conn.query(
    `INSERT INTO projects (uuid, name, description, event_date, meta, tags, admin_id, organization_id, unit_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
    [row.uuid, row.name, row.description, row.eventDate, row.metaJson, row.tagsJson, row.adminId, row.orgId, row.unitId]);
  return result;
}

async function insertProjectLegacy(conn, row) {
  const [result] = await conn.query(
    `INSERT INTO projects (uuid, name, description, event_date, meta, tags, admin_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
    [row.uuid, row.name, row.description, row.eventDate, row.metaJson, row.tagsJson, row.adminId]);
  return result;
}

// A retry locks the same receipt even after the original album has been deleted.
async function lockCreationReceipt(conn, userId, requestId, hash) {
  await conn.query(
    'INSERT INTO project_creation_receipts (user_id, client_request_id, request_hash) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE request_hash = request_hash',
    [userId, requestId, hash]);
  const [[row]] = await conn.query(
    'SELECT project_id, import_job_id, request_hash FROM project_creation_receipts WHERE user_id = ? AND client_request_id = ? FOR UPDATE',
    [userId, requestId]);
  return row;
}

async function finishCreationReceipt(conn, userId, requestId, projectId, importJobId) {
  await conn.query('UPDATE project_creation_receipts SET project_id = ?, import_job_id = ? WHERE user_id = ? AND client_request_id = ?',
    [projectId, importJobId, userId, requestId]);
}

module.exports.lockCreationReceipt = lockCreationReceipt;
module.exports.finishCreationReceipt = finishCreationReceipt;
module.exports.insertProjectFull = insertProjectFull;
module.exports.insertProjectLegacy = insertProjectLegacy;

async function updateProjectMeta(conn, { id, name, description, eventDate, metaJson, tagsJson }) {
  const fields = { name, description, event_date: eventDate, meta: metaJson, tags: tagsJson };
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  const assignments = entries.map(([column]) => `${column} = ?`);
  await conn.query(`UPDATE projects SET ${assignments.join(', ')}, updated_at = NOW() WHERE id = ?`,
    [...entries.map(([, value]) => value), id]);
}

module.exports.updateProjectMeta = updateProjectMeta;
