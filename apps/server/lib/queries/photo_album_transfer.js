const { photoCopyOrigin } = require('../photo_copy_origin');
const { LIVE_RECIPIENT_GRANT } = require('./internal_shares');

async function listTransferAlbums(db, { workspace, local, targetId }) {
  const { orgId, unitId, userId, collegeAdmin } = workspace;
  const collaboration = unitId
    ? ` OR (p.unit_id <> ? AND EXISTS (
         SELECT 1 FROM internal_shares s
         WHERE s.organization_id = p.organization_id AND s.source_unit_id = p.unit_id
           AND s.project_id = p.id AND s.share_type = 'album' AND s.mode = 'collaborate'
           AND s.target_unit_id = ? AND (s.target_user_id IS NULL OR s.target_user_id = ?)
           AND ${LIVE_RECIPIENT_GRANT}))` : '';
  const [rows] = await db.query(
    `SELECT p.id, p.name, p.unit_id AS unitId, u.name AS unitName,
            DATE_FORMAT(COALESCE(p.event_date, p.created_at), '%Y-%m-%d') AS date
     FROM projects p LEFT JOIN organization_units u
       ON u.id = p.unit_id AND u.organization_id = p.organization_id
     WHERE p.organization_id = ? AND (p.unit_id IS NULL OR (u.id IS NOT NULL AND u.archived_at IS NULL))
       AND (p.restricted_to_user_id IS NULL OR p.restricted_to_user_id = ? OR ? = 1)
       AND ( (${local.sql})${collaboration} )
       ${targetId ? 'AND p.id = ?' : ''}
     ORDER BY p.name, p.id`,
    [orgId, userId, collegeAdmin ? 1 : 0, ...local.params,
      ...(unitId ? [unitId, unitId, userId] : []), ...(targetId ? [targetId] : [])]
  );
  return rows;
}

async function loadPhotos(db, ids, lock = false) {
  const [rows] = await db.query(
    `SELECT id, uuid, organization_id, project_id, unit_id, type, copy_origin_id,
            url, thumb_url, public_download_url, playback_url, adjustments, source_attribution, photographer_id, ai_status
     FROM photos WHERE id IN (?) ORDER BY id${lock ? ' FOR UPDATE' : ''}`, [ids]
  );
  return rows;
}

async function lockAlbums(conn, ids) {
  const [rows] = await conn.query(
    'SELECT id, photo_ids FROM projects WHERE id IN (?) ORDER BY id FOR UPDATE', [ids]
  );
  return rows;
}

async function hasLiveSelectionShare(db, ids, orgId) {
  const [rows] = await db.query(
    `SELECT 1 FROM internal_share_items i JOIN internal_shares s ON s.id = i.share_id
     WHERE i.photo_id IN (?) AND s.organization_id = ? AND s.revoked_at IS NULL
       AND (s.expires_at IS NULL OR s.expires_at > NOW()) AND (s.share_type = 'collection' OR s.mode = 'copy')
     UNION ALL
     SELECT 1 FROM share_link_items i JOIN share_links s ON s.id = i.share_id
     WHERE i.photo_id IN (?) AND s.organization_id = ? AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > NOW())
     LIMIT 1`, [ids, orgId, ids, orgId]
  );
  return rows.length > 0;
}

async function copyPhoto(conn, photo, target, media, adjustments, attribution) {
  const [inserted] = await conn.query(
    `INSERT INTO photos
       (uuid, project_id, unit_id, organization_id, url, thumb_url, public_download_url, playback_url,
        title, tags, type, capture_time, photographer_id, description, detailed_description, ocr_text,
        adjustments, original_filename, ai_status, ai_error, ai_score, ai_quality, ai_finished_at, source_attribution,
        description_source, tags_source, copy_origin_id)
     SELECT UUID(), ?, ?, organization_id, ?, ?, ?, ?, title, tags, type, capture_time,
        photographer_id, description, detailed_description, ocr_text, ?, original_filename,
        IF(ai_status IN ('queued', 'running', 'processing'), 'pending', ai_status),
        ai_error, ai_score, ai_quality, ai_finished_at, COALESCE(?, source_attribution), description_source, tags_source, ?
     FROM photos WHERE id = ?`,
    [target.id, target.unitId, media.url, media.thumb_url, media.public_download_url,
      media.playback_url, adjustments, attribution, photoCopyOrigin(photo), photo.id]
  );
  return inserted.insertId;
}

async function saveCopiedEdits(conn, id, adjustments) {
  await conn.query('UPDATE photos SET adjustments = ? WHERE id = ?', [adjustments, id]);
}

async function copyImageEmbeddings(conn, sourcePhotoId, photoId) {
  const [result] = await conn.query(
    `INSERT INTO ai_image_embeddings (photo_id, model_name, embedding)
     SELECT ?, e.model_name, e.embedding FROM ai_image_embeddings e
     JOIN (SELECT MAX(id) AS id FROM ai_image_embeddings WHERE photo_id = ? GROUP BY model_name) latest
       ON latest.id = e.id`,
    [photoId, sourcePhotoId]
  );
  return result.affectedRows;
}

async function photosWithoutFaceRows(conn, ids) {
  if (!ids.length) return [];
  const [rows] = await conn.query(
    'SELECT p.id FROM photos p WHERE p.id IN (?) AND NOT EXISTS (SELECT 1 FROM photo_faces f WHERE f.photo_id = p.id)', [ids]);
  return rows.map(row => row.id);
}

async function pendingCopyTasks(conn, ids) {
  if (!ids.length) return new Map();
  const [rows] = await conn.query(
    `SELECT t.kind, t.dedupe_key AS photoId FROM runtime_tasks t
     WHERE t.kind IN ('face','semantic','image-similarity') AND t.dedupe_key IN (?)
       AND t.status IN ('queued','running')
       AND (t.kind <> 'face' OR NOT EXISTS
         (SELECT 1 FROM photo_faces f WHERE f.photo_id = CAST(t.dedupe_key AS UNSIGNED)))`,
    [ids.map(String)]
  );
  const result = new Map();
  for (const row of rows) {
    const id = Number(row.photoId);
    if (!result.has(id)) result.set(id, new Set());
    result.get(id).add(row.kind);
  }
  return result;
}

async function movePhoto(conn, id, target, media, attribution) {
  await conn.query(
    `UPDATE photos SET project_id = ?, unit_id = ?, timeline_section_id = NULL,
       url = ?, thumb_url = ?, public_download_url = ?, playback_url = ?, source_attribution = COALESCE(?, source_attribution) WHERE id = ?`,
    [target.id, target.unitId, media.url, media.thumb_url, media.public_download_url, media.playback_url, attribution, id]
  );
}

async function movePhotoFaces(conn, ids, targetId) {
  await conn.query('UPDATE photo_faces SET project_id = ? WHERE photo_id IN (?)', [targetId, ids]);
}

async function useCurrentPermissionReads(conn) {
  await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
}

async function findReceipt(db, userId, requestId) {
  const [rows] = await db.query(
    'SELECT request_hash, result_photo_ids FROM photo_transfer_receipts WHERE user_id = ? AND client_request_id = ?',
    [userId, requestId]);
  return rows[0];
}

async function saveReceipt(conn, { userId, requestId, hash }, photoIds) {
  await conn.query(
    'INSERT INTO photo_transfer_receipts (user_id, client_request_id, request_hash, result_photo_ids) VALUES (?, ?, ?, ?)',
    [userId, requestId, hash, JSON.stringify(photoIds)]);
}

module.exports = { listTransferAlbums, loadPhotos, lockAlbums, hasLiveSelectionShare, copyPhoto,
  saveCopiedEdits, copyImageEmbeddings, photosWithoutFaceRows, pendingCopyTasks, movePhoto, movePhotoFaces, useCurrentPermissionReads, findReceipt, saveReceipt };
