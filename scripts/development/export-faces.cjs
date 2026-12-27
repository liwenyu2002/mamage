// Sent to the API container by runExport. Keep the projection explicit on the
// source side: no embeddings, candidate lists, contact details or audit payloads.
async function exportFaces({ userId, unitId, orgId, photos }) {
  const { once } = require('node:events');
  const { pool } = require('./db');
  const { requireFaceAccess } = require('./lib/face_access');
  const { requirePhotosAccess } = require('./lib/workspace_access');
  const { usableFaceSql, PROTECTED_FEEDBACK_KINDS_SQL } = require('./lib/face_result_policy');
  const db = await pool.getConnection();
  const send = async record => {
    if (!process.stdout.write('faces ' + JSON.stringify(record) + '\n')) await once(process.stdout, 'drain');
  };
  try {
    await db.query('START TRANSACTION READ ONLY');
    const [[user]] = await db.query(`SELECT id,role,organization_id FROM users
      WHERE id=? AND organization_id=? AND EXISTS (
        SELECT 1 FROM role_permissions rp WHERE rp.role=users.role AND rp.permission='photos.view')`, [userId, orgId]);
    if (!user) throw Error('USER');
    const req = { user, get: key => key === 'x-mamage-unit-id' ? String(unitId) : undefined };
    const { workspace: w } = await requireFaceAccess(req, 'search', db);
    if (!w.enabled || w.orgId !== orgId || w.unitId !== unitId || w.ownPhotosOnly || w.role !== 'manager') throw Error('WORKSPACE');

    let count = 0;
    for (let start = 0; start < photos.length; start += 400) {
      const batch = new Map(photos.slice(start, start + 400).map(row => [row[0], row]));
      const [current] = await db.query(`SELECT p.id,p.project_id,DATE_FORMAT(p.created_at,'%Y-%m-%d %H:%i:%s') AS created
        FROM photos p JOIN projects pr ON pr.id=p.project_id AND pr.organization_id=p.organization_id
          AND pr.unit_id=p.unit_id AND pr.restricted_to_user_id IS NULL
        WHERE p.organization_id=? AND p.unit_id=? AND p.id IN (?)`, [orgId, unitId, [...batch.keys()]]);
      const ids = current.filter(p => p.project_id === batch.get(p.id)?.[1] && p.created === batch.get(p.id)?.[2]).map(p => p.id);
      if (!ids.length) continue;
      await requirePhotosAccess(req, ids, 'read', db);
      const [rows] = await db.query(`SELECT pf.id, pf.photo_id, p.project_id,
          pf.face_no, pf.bbox_x, pf.bbox_y, pf.bbox_w, pf.bbox_h, pf.bbox_unit, pf.image_width, pf.image_height,
          pf.status, fp.id AS person_id, fp.person_no, fp.name, fp.cover_face_id=pf.id AS is_cover,
          f.sample_kind,
          JSON_UNQUOTE(JSON_EXTRACT(pf.extra,'$.clusterDecision')) AS decision
        FROM photos p JOIN projects pr ON pr.id=p.project_id AND pr.organization_id=p.organization_id
          AND pr.unit_id=p.unit_id AND pr.restricted_to_user_id IS NULL
        JOIN photo_faces pf ON pf.photo_id=p.id AND pf.organization_id=p.organization_id
          AND (pf.project_id IS NULL OR pf.project_id=p.project_id)
        LEFT JOIN face_persons fp ON fp.id=pf.person_id AND fp.organization_id=pf.organization_id
          AND pf.status='confirmed' AND fp.status='active' AND fp.merged_into IS NULL
        LEFT JOIN face_identity_feedback f ON f.face_id=pf.id AND f.photo_id=p.id
          AND f.person_id=fp.id AND f.organization_id=pf.organization_id
          AND f.sample_kind IN ${PROTECTED_FEEDBACK_KINDS_SQL}
        WHERE p.organization_id=? AND p.unit_id=? AND p.id IN (?) AND ${usableFaceSql('pf')}
        ORDER BY p.id,pf.face_no`, [orgId, unitId, ids]);
      if (rows.length) await send(rows);
      count += rows.length;
    }
    await db.rollback();
    await send({ count });
  } finally {
    db.release();
    await pool.end();
  }
}
module.exports = exportFaces;
