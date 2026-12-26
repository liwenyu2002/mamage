// 相册（projects）与时间线环节（project_timeline_sections）的 dao 层。
// 约定同 lib/queries/photos.js：只放 SQL 与行整形，不做权限判断与错误码。

const { usableFaceSql } = require('../face_result_policy');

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

async function updateTimelineSectionFields(db, { sets, params, sectionId, projectId }) {
  await db.query(
    `UPDATE project_timeline_sections SET ${sets.join(', ')}, updated_at = NOW() WHERE id = ? AND project_id = ?`,
    [...params, sectionId, projectId]);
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
async function lockScopedProject(conn, { id, orgId }) {
  let sql = 'SELECT id FROM projects WHERE id = ?';
  const params = [id];
  if (orgId === null) sql += ' AND organization_id IS NULL';
  else { sql += ' AND organization_id = ?'; params.push(orgId); }
  sql += ' FOR UPDATE';
  const [rows] = await conn.query(sql, params);
  return rows || [];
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

/** 最新若干相册（首页用），orgId 为 null 时取"无组织"相册 */
async function listLatestProjects(db, { orgId, unitScope, limit, includePhotoIds = true }) {
  let sql = `SELECT ${projectReadColumns(includePhotoIds)} FROM projects p WHERE `;
  const params = [];
  if (orgId === null) sql += 'p.organization_id IS NULL';
  else { sql += 'p.organization_id = ?'; params.push(orgId); }
  if (unitScope && unitScope.sql) { sql += ` AND ${unitScope.sql}`; params.push(...unitScope.params); }
  sql += ' ORDER BY p.created_at DESC LIMIT ?';
  params.push(limit);
  const [rows] = await db.query(sql, params);
  return rows || [];
}

async function countProjects(db, { whereSql, params }) {
  const [rows] = await db.query(`SELECT COUNT(*) AS total FROM projects p ${whereSql}`, params);
  return Number(rows && rows[0] && rows[0].total) || 0;
}

async function listProjectsPage(db, { whereSql, params, orderBySql, pageSize, offset, includePhotoIds = true }) {
  const [rows] = await db.query(
    `SELECT ${projectReadColumns(includePhotoIds)} FROM projects p ${whereSql} ORDER BY ${orderBySql} LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]);
  return rows || [];
}

module.exports.listLatestProjects = listLatestProjects;
module.exports.countProjects = countProjects;
module.exports.listProjectsPage = listProjectsPage;

async function findProjectDetail(db, { id, orgId, includePhotoIds }) {
  const orgFilter = orgId === null ? 'p.organization_id IS NULL' : 'p.organization_id = ?';
  const params = orgId === null ? [id] : [id, orgId];
  const [[row]] = await db.query(
    `SELECT ${projectReadColumns(includePhotoIds)} FROM projects p WHERE p.id = ? AND ${orgFilter}`, params);
  return row || null;
}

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

/** 通用执行：动态 SQL 由路由拼接，dao 只负责执行 */
async function queryRows(db, { sql, params }) {
  const [rows] = await db.query(sql, params);
  return rows || [];
}

async function lockRows(conn, { sql, params }) {
  const [rows] = await conn.query(`${sql} FOR UPDATE`, params);
  return rows || [];
}

async function executeDynamic(conn, { sql, params }) {
  const [result] = await conn.query(sql, params);
  return result;
}

module.exports.queryRows = queryRows;
module.exports.lockRows = lockRows;
module.exports.executeDynamic = executeDynamic;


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
