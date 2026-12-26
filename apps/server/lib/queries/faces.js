// 人脸（photo_faces）与人物（face_persons）的 dao 层。
// 只放 SQL 与行整形；权限判定、审计事件、错误码仍留在 routes/faces.js。
const { usableFaceSql, PROTECTED_FEEDBACK_KINDS_SQL } = require('../face_result_policy');

const { getMediaKind } = require('../editor_shared/mediaKind.mjs');
const FACE_PHOTO_COLUMNS = `id, uuid, project_id AS projectId, organization_id AS organizationId, unit_id AS unitId,
  type, url, thumb_url AS thumbUrl, public_download_url AS publicDownloadUrl, playback_url AS playbackUrl`;

async function readFacePhoto(db, photoId, { orgId, lock = false } = {}) {
  const scoped = orgId !== undefined;
  const [rows] = await db.query(`SELECT ${FACE_PHOTO_COLUMNS} FROM photos WHERE id = ?
    ${scoped ? 'AND organization_id <=> ?' : ''}${lock ? ' FOR UPDATE' : ''}`, scoped ? [photoId, orgId] : [photoId]);
  return rows[0] || null;
}

function sameFaceMedia(before, after) {
  return before.uuid === after.uuid && getMediaKind(before) === getMediaKind(after)
    && before.url === after.url && before.thumbUrl === after.thumbUrl && before.publicDownloadUrl === after.publicDownloadUrl;
}

async function countUsablePhotoFaces(db, photoId, { lock = false } = {}) {
  const [rows] = await db.query(
    `SELECT COUNT(*) AS c FROM photo_faces WHERE photo_id = ? AND ${usableFaceSql()}${lock ? ' FOR UPDATE' : ''}`,
    [photoId]);
  return Number(rows[0]?.c) || 0;
}

/** 人脸检索审计写入（每次访问记一条） */
async function insertAccessAudit(db, { orgId, unitId, userId, photoId = null, personId = null }) {
  const person = Number.isSafeInteger(personId) && personId > 0;
  await db.query(
    `INSERT INTO organization_access_audit
       (organization_id, unit_id, user_id, action, resource_type, resource_id)
     VALUES (?, ?, ?, 'face.search', ?, ?)`,
    [orgId, unitId, userId, person ? 'person' : 'photo', person ? personId : (Number.isSafeInteger(photoId) ? photoId : null)]);
}

/** 取下一个人物编号（组织内自增，行锁保护） */
async function nextPersonNo(conn, orgId) {
  const [rows] = await conn.query(
    'SELECT COALESCE(MAX(person_no), 0) AS maxNo FROM face_persons WHERE organization_id = ? FOR UPDATE', [orgId]);
  return ((rows && rows[0] && Number(rows[0].maxNo)) || 0) + 1;
}

async function insertFacePerson(conn, { orgId, personNo, name, note, createdBy }) {
  const [result] = await conn.query(
    'INSERT INTO face_persons (organization_id, person_no, name, note, created_by) VALUES (?, ?, ?, ?, ?)',
    [orgId, personNo, name || null, note || null, createdBy ?? null]);
  return result;
}

/** 把一张脸改挂到目标人物（带原人物与组织约束，防越权） */
async function reassignFace(conn, { faceId, fromPersonId, toPersonId, orgId, extra }) {
  const [result] = await conn.query(
    `UPDATE photo_faces SET person_id = ?, status = 'confirmed', extra = ?
      WHERE id = ? AND person_id = ? AND organization_id = ? AND ${usableFaceSql()}`,
    [toPersonId, extra, faceId, fromPersonId, orgId]);
  return Number(result && result.affectedRows) || 0;
}

/** 取某人物可用人脸里检测分最高的一张（封面候选） */
async function pickBestFaceId(conn, personId, orgId) {
  const [rows] = await conn.query(
    `SELECT id FROM photo_faces WHERE person_id = ? AND organization_id = ? AND ${usableFaceSql()}
      ORDER BY detection_score DESC, id ASC LIMIT 1`,
    [personId, orgId]);
  return rows && rows.length ? rows[0].id : null;
}

async function setPersonCover(conn, personId, faceId) {
  await conn.query('UPDATE face_persons SET cover_face_id = ? WHERE id = ?', [faceId ?? null, personId]);
}

/** 人脸归属人物（确认/取消确认） */
async function setFacePerson(db, { faceId, personId }) {
  await db.query('UPDATE photo_faces SET person_id = ?, status = ? WHERE id = ?',
    [personId, personId ? 'confirmed' : 'pending', faceId]);
}

module.exports = {
  insertAccessAudit,
  nextPersonNo,
  insertFacePerson,
  reassignFace,
  pickBestFaceId,
  setPersonCover,
  setFacePerson,
};

// ---- 人物合并 ----
async function lockPerson(conn, { orgId, personId }) {
  const [rows] = await conn.query(
    'SELECT id, name, note, cover_face_id AS coverFaceId FROM face_persons WHERE organization_id = ? AND id = ? LIMIT 1 FOR UPDATE',
    [orgId, personId]);
  return rows && rows.length ? rows[0] : null;
}

async function lockPersons(conn, { orgId, personIds }) {
  const [rows] = await conn.query(
    'SELECT id, name, note, cover_face_id AS coverFaceId FROM face_persons WHERE organization_id = ? AND id IN (?) FOR UPDATE',
    [orgId, personIds]);
  return rows || [];
}

async function lockFacesOfPersons(conn, { orgId, personIds }) {
  const [rows] = await conn.query(
    `SELECT * FROM photo_faces WHERE organization_id = ? AND person_id IN (?) AND ${usableFaceSql()} ORDER BY id FOR UPDATE`,
    [orgId, personIds]);
  return rows || [];
}

async function moveFacesToPerson(conn, { orgId, targetPersonId, sourcePersonIds }) {
  const [result] = await conn.query(
    `UPDATE photo_faces SET person_id = ?, status = 'confirmed' WHERE organization_id = ? AND person_id IN (?) AND ${usableFaceSql()}`,
    [targetPersonId, orgId, sourcePersonIds]);
  return Number(result && result.affectedRows) || 0;
}

async function updatePersonMeta(conn, { orgId, personId, name, note, coverFaceId }) {
  await conn.query(
    'UPDATE face_persons SET name = ?, note = ?, cover_face_id = ? WHERE organization_id = ? AND id = ?',
    [name, note, coverFaceId, orgId, personId]);
}

async function deletePersons(conn, { orgId, personIds }) {
  const [result] = await conn.query('DELETE FROM face_persons WHERE organization_id = ? AND id IN (?)', [orgId, personIds]);
  return Number(result && result.affectedRows) || 0;
}

module.exports.lockPerson = lockPerson;
module.exports.lockPersons = lockPersons;
module.exports.lockFacesOfPersons = lockFacesOfPersons;
module.exports.moveFacesToPerson = moveFacesToPerson;
module.exports.updatePersonMeta = updatePersonMeta;
module.exports.deletePersons = deletePersons;

// ---- 单脸标注 / 检测落库 ----
async function lockFaceById(conn, { faceId, orgId }) {
  const [rows] = await conn.query(
    `SELECT * FROM photo_faces WHERE id = ? AND organization_id <=> ? AND ${usableFaceSql()} FOR UPDATE`, [faceId, orgId]);
  return rows || [];
}

async function listReviewCandidates(db, ids, orgId, scope) {
  const [rows] = await db.query(`SELECT fp.id AS personId, fp.name, fp.department, fp.title FROM face_persons fp
    WHERE fp.id IN (SELECT pf.person_id ${scope.sql}) AND fp.organization_id = ?
      AND fp.status = 'active' AND fp.merged_into IS NULL ORDER BY FIELD(fp.id, ?)`, [...scope.params, orgId, ids]);
  return rows.map(row => ({ ...row, personId: String(row.personId) }));
}

async function findPersonIdForLabel(conn, { personId, orgId, appendOrgScope, activeOnly = false }) {
  const params = [personId];
  let sql = appendOrgScope('SELECT id FROM face_persons WHERE id = ?', 'face_persons', orgId, params);
  sql += activeOnly ? " AND status = 'active' AND merged_into IS NULL LIMIT 1 FOR UPDATE" : ' LIMIT 1';
  const [rows] = await conn.query(sql, params);
  return rows && rows.length ? rows[0] : null;
}

async function findLabelCandidates(conn, { name, orgId }) {
  const [profiles] = await conn.query(`SELECT p.id, p.name, p.employee_no AS employeeNo, p.department, p.title,
    EXISTS (SELECT 1 FROM photo_faces f WHERE f.person_id = p.id AND ${usableFaceSql('f')}) AS hasFaces
    FROM face_persons p WHERE p.name = ? AND p.organization_id <=> ?
      AND p.status = 'active' ORDER BY hasFaces DESC, p.updated_at DESC, p.id DESC FOR UPDATE`, [name, orgId]);
  const active = profiles.filter(person => Number(person.hasFaces) > 0);
  return (active.length ? active : profiles).map(({id, name, employeeNo, department, title}) =>
    ({personId: String(id), name, employeeNo, department, title}));
}

async function nextPersonNoScoped(conn, { orgId, appendOrgScope }) {
  const params = [];
  const sql = appendOrgScope('SELECT COALESCE(MAX(person_no), 0) AS maxNo FROM face_persons WHERE 1=1', 'face_persons', orgId, params);
  const [rows] = await conn.query(sql, params);
  return ((rows && rows[0] && Number(rows[0].maxNo)) || 0) + 1;
}

async function insertFacePersonSimple(conn, { orgId, personNo, name, createdBy }) {
  const [result] = await conn.query(
    'INSERT INTO face_persons (organization_id, person_no, name, created_by) VALUES (?, ?, ?, ?)',
    [orgId, personNo, name, createdBy ?? null]);
  return result;
}

async function setFacePersonStatus(db, { faceId, personId, status }) {
  await db.query('UPDATE photo_faces SET person_id = ?, status = ? WHERE id = ?',
    [personId, status, faceId]);
}

/** 重检前清空某照片的旧检测结果（保留人工纠正的行由调用方校验） */
async function deleteFacesOfPhoto(conn, { photoId, orgId }) {
  let sql = 'DELETE FROM photo_faces WHERE photo_id = ?';
  const params = [photoId];
  if (orgId === null) sql += ' AND organization_id IS NULL';
  else { sql += ' AND organization_id = ?'; params.push(orgId); }
  await conn.query(sql, params);
}

module.exports.lockFaceById = lockFaceById;
module.exports.FACE_PHOTO_COLUMNS = FACE_PHOTO_COLUMNS;
module.exports.readFacePhoto = readFacePhoto;
module.exports.sameFaceMedia = sameFaceMedia;
module.exports.countUsablePhotoFaces = countUsablePhotoFaces;
module.exports.listReviewCandidates = listReviewCandidates;
module.exports.findPersonIdForLabel = findPersonIdForLabel;
module.exports.findLabelCandidates = findLabelCandidates;
module.exports.nextPersonNoScoped = nextPersonNoScoped;
module.exports.insertFacePersonSimple = insertFacePersonSimple;
module.exports.setFacePersonStatus = setFacePersonStatus;
module.exports.deleteFacesOfPhoto = deleteFacesOfPhoto;

const gridFaceColumns = `pf.id, pf.face_no, pf.photo_id, pf.project_id, pf.status, pf.created_at,
  pf.bbox_x, pf.bbox_y, pf.bbox_w, pf.bbox_h, pf.bbox_unit, pf.image_width, pf.image_height`;
const gridPhotoColumns = `p.title AS photo_title, p.description AS photo_description,
  p.project_id AS photo_project_id, pr.name AS project_name, p.url AS photo_url, p.thumb_url AS photo_thumb_url`;
const recentFaceOrder = 'pf.created_at DESC, pf.id DESC';

async function countPersonFaces(db, scope) {
  const [rows] = await db.query(`SELECT COUNT(*) AS total ${scope.sql}`, scope.params);
  return Number(rows[0]?.total) || 0;
}

async function listPersonFacePage(db, scope, limit, offset, order) {
  const albumRank = order === 'albums' ? `ROW_NUMBER() OVER (PARTITION BY p.project_id ORDER BY ${recentFaceOrder}), ` : '';
  return queryRows(db, { sql: `SELECT ${gridFaceColumns}, ${gridPhotoColumns} ${scope.sql}
    ORDER BY ${albumRank}${recentFaceOrder} LIMIT ? OFFSET ?`, params: [...scope.params, limit, offset] });
}

async function listSplitPreviewFaces(db, scope, seeds, limit) {
  return queryRows(db, { sql: `SELECT ${gridFaceColumns}, ${gridPhotoColumns},
    pf.model_name, pf.model_version, pf.normalized_embedding, pf.embedding ${scope.sql}
    ORDER BY pf.id IN (?) DESC, ${recentFaceOrder} LIMIT ?`, params: [...scope.params, seeds, limit] });
}

async function lockSplitAssignments(db, scope, ids) {
  return queryRows(db, { sql: `SELECT pf.* ${scope.sql} AND pf.id IN (?) ORDER BY pf.id FOR UPDATE`,
    params: [...scope.params, ids] });
}

Object.assign(module.exports, { countPersonFaces, listPersonFacePage, listSplitPreviewFaces, lockSplitAssignments });

/** 人物关联照片总数（scope 由 routes 的关系范围片段提供） */
async function countRelatedPhotos(db, scope) {
  const [rows] = await db.query(`SELECT COUNT(DISTINCT p.id) AS total ${scope.sql}`, scope.params);
  return Number(rows && rows[0] && rows[0].total) || 0;
}

module.exports.countRelatedPhotos = countRelatedPhotos;

/** 通用执行（动态 SQL 由路由拼接，权限片段保持原样） */
async function queryRows(db, { sql, params }) {
  const [rows] = await db.query(sql, params);
  return rows || [];
}

async function executeDynamic(db, { sql, params }) {
  const [result] = await db.query(sql, params);
  return result;
}

module.exports.queryRows = queryRows;
module.exports.executeDynamic = executeDynamic;

async function copyUsablePhotoFaces(conn, { sourcePhotoId, photoId, projectId, orgId }) {
  const [result] = await conn.query(
    `INSERT INTO photo_faces
       (photo_id, project_id, organization_id, person_id, face_no,
        bbox_x, bbox_y, bbox_w, bbox_h, bbox_unit, image_width, image_height,
        detection_score, quality_score, embedding, normalized_embedding,
        model_name, model_version, status, face_hash, extra)
     SELECT ?, ?, f.organization_id, person.id, f.face_no,
            f.bbox_x, f.bbox_y, f.bbox_w, f.bbox_h, f.bbox_unit, f.image_width, f.image_height,
            f.detection_score, f.quality_score, f.embedding, f.normalized_embedding,
            f.model_name, f.model_version, f.status, f.face_hash, f.extra
     FROM photo_faces f
     LEFT JOIN face_persons person ON person.id = f.person_id AND person.organization_id = f.organization_id
     WHERE f.photo_id = ? AND f.organization_id = ? AND ${usableFaceSql('f')}`,
    [photoId, projectId, sourcePhotoId, orgId]
  );
  if (result.affectedRows) {
    await conn.query(
      `INSERT INTO face_identity_feedback
         (organization_id, person_id, face_id, photo_id, sample_kind, normalized_embedding,
          bbox, model_name, model_version, event_id)
       SELECT target.organization_id, target.person_id, target.id, target.photo_id, 'inherited', NULL,
              reviewed.bbox, reviewed.model_name, reviewed.model_version, reviewed.event_id
       FROM photo_faces target
       JOIN photo_faces source ON source.photo_id = ? AND source.face_no = target.face_no
           AND source.organization_id = target.organization_id
       JOIN face_identity_feedback reviewed ON reviewed.face_id = source.id
           AND reviewed.photo_id = source.photo_id AND reviewed.organization_id = source.organization_id
           AND reviewed.person_id <=> target.person_id AND reviewed.sample_kind IN ${PROTECTED_FEEDBACK_KINDS_SQL}
       WHERE target.photo_id = ? AND target.organization_id = ?`,
      [sourcePhotoId, photoId, orgId]);
  }
  return result.affectedRows;
}

// ---- 检测结果落库 ----
async function insertDetectedFace(conn, face) {
  const [result] = await conn.query(
    `INSERT INTO photo_faces (
      photo_id, project_id, organization_id, person_id, face_no,
      bbox_x, bbox_y, bbox_w, bbox_h, bbox_unit,
      image_width, image_height, detection_score, quality_score,
      embedding, normalized_embedding,
      model_name, model_version, status, face_hash, extra
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [face.photoId, face.projectId || null, face.orgId, face.personId ?? null, face.faceNo,
      face.left, face.top, face.width, face.height, face.unit || 'ratio',
      face.imageWidth, face.imageHeight, face.detectionScore, face.qualityScore,
      face.embedding ? JSON.stringify(face.embedding) : null,
      face.normalizedEmbedding ? JSON.stringify(face.normalizedEmbedding) : null,
      face.modelName || 'mobilefacenet_arcface', face.modelVersion || null,
      face.status || 'detected', face.faceHash || null, JSON.stringify(face.extra)]);
  return result;
}

/** 人物资料更新（动态 sets 由路由拼接） */
async function updatePersonProfile(db, { personId, orgId, userId, fields }) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[person]] = await conn.query(`SELECT id, name, employee_no AS employeeNo, department FROM face_persons
      WHERE id = ? AND organization_id <=> ? FOR UPDATE`, [personId, orgId]);
    if (!person) { await conn.rollback(); return { missing: true }; }
    const name = fields.name ?? person.name;
    const number = fields.employee_no ?? person.employeeNo ?? '';
    const department = fields.department ?? person.department ?? '';
    if (name && (name !== person.name || number !== (person.employeeNo || '') || department !== (person.department || ''))) {
      const [peers] = await conn.query(`SELECT id, employee_no AS employeeNo, department FROM face_persons WHERE name = ?
        AND id <> ? AND organization_id <=> ? AND EXISTS (SELECT 1 FROM photo_faces active
          WHERE active.person_id = face_persons.id AND ${usableFaceSql('active')}) FOR UPDATE`, [name, personId, orgId]);
      const conflict = peers.find(peer => {
        if (number || peer.employeeNo) return number === peer.employeeNo;
        return !department || !peer.department || department === peer.department;
      });
      if (conflict) { await conn.rollback(); return { conflictId: conflict.id }; }
    }
    const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
    await conn.query(`UPDATE face_persons SET ${entries.map(([column]) => column + ' = ?').join(', ')},
      updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND organization_id <=> ?`,
      [...entries.map(([, value]) => value), userId, personId, orgId]);
    await conn.commit();
    return { updated: true };
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally { conn.release(); }
}

/** 按 code 取分享链接（人脸"找自己"入口用） */
async function findShareLinkByCode(db, code) {
  const [rows] = await db.query(
    'SELECT id, share_type, project_id, organization_id, unit_id, sync_mode, folder_share_id, expires_at, revoked_at FROM share_links WHERE code = ? LIMIT 1',
    [code]);
  return rows && rows.length ? rows[0] : null;
}

module.exports.insertDetectedFace = insertDetectedFace;
module.exports.copyUsablePhotoFaces = copyUsablePhotoFaces;
module.exports.updatePersonProfile = updatePersonProfile;
module.exports.findShareLinkByCode = findShareLinkByCode;
