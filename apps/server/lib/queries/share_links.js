// 公开分享（share_links / share_link_items）dao。
// 权限与错误码留在 routes/share.js；照片范围由分享记录决定。
async function insertShareLink(conn, row) {
  const [result] = await conn.query(
    `INSERT INTO share_links
       (code, share_type, project_id, title, note, created_by, organization_id, unit_id, sync_mode, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.code, row.share_type, row.project_id || null, row.title || null, row.note || null,
      row.created_by || null, row.organization_id || null, row.unit_id || null, row.sync_mode || null, row.expires_at || null]);
  return result;
}

async function revokeByCode(db, { code, orgId, userId, canManageUnit, unitId }) {
  const [result] = await db.query(
    `UPDATE share_links SET revoked_at = NOW()
      WHERE code = ? AND organization_id = ? AND revoked_at IS NULL
        AND (created_by = ? OR (? = 1 AND unit_id = ?))`,
    [code, orgId, userId, canManageUnit ? 1 : 0, unitId || 0]);
  return Number(result && result.affectedRows) || 0;
}

async function findManageableShare(db, { code, orgId, unitId }) {
  const [rows] = await db.query(
    `SELECT id, project_id, share_type, sync_mode, folder_share_id, organization_id, unit_id FROM share_links
      WHERE code = ? AND organization_id = ? AND unit_id = ?
        AND revoked_at IS NULL AND expires_at > NOW() LIMIT 1`,
    [code, orgId, unitId]);
  return rows && rows.length ? rows[0] : null;
}

async function listPendingPhotos(db, { share, limit = 500 }) {
  const scope = sharePhotoScope(share);
  const [rows] = await db.query(
    `SELECT p.id, p.title, p.thumb_url AS thumbUrl, p.created_at AS createdAt
       FROM photos p LEFT JOIN share_link_items si ON si.share_id = ? AND si.photo_id = p.id
      WHERE ${scope.sql} AND si.photo_id IS NULL
      ORDER BY p.created_at DESC LIMIT ?`,
    [share.id, ...scope.params, limit]);
  return rows || [];
}

async function findPhotosForApproval(db, { share, ids }) {
  const scope = sharePhotoScope(share);
  const [rows] = await db.query(`SELECT p.id FROM photos p WHERE p.id IN (?) AND ${scope.sql}`, [ids, ...scope.params]);
  return rows || [];
}

async function insertShareItemsIgnore(db, rows) {
  if (!rows.length) return;
  await db.query('INSERT IGNORE INTO share_link_items (share_id, photo_id, sort_order) VALUES ?', [rows]);
}

module.exports = {
  insertShareLink, revokeByCode, findManageableShare, listPendingPhotos, findPhotosForApproval, insertShareItemsIgnore,
};

// ---- 创建流程内的校验与条目写入 ----
async function findProjectInOrg(db, { projectId, orgId }) {
  const [rows] = await db.query('SELECT id FROM projects WHERE id = ? AND organization_id = ? LIMIT 1', [projectId, orgId]);
  return rows || [];
}

async function findPhotoIdsInOrg(db, { photoIds, orgId }) {
  const [rows] = await db.query('SELECT id FROM photos WHERE id IN (?) AND organization_id = ?', [photoIds, orgId]);
  return rows || [];
}

async function insertShareItems(db, values) {
  if (!values.length) return;
  await db.query('INSERT INTO share_link_items (share_id, photo_id, sort_order) VALUES ?', [values]);
}

async function listProjectPhotoIds(db, { projectId, orgId }) {
  const [rows] = await db.query('SELECT id FROM photos WHERE project_id = ? AND organization_id = ? ORDER BY id', [projectId, orgId]);
  return rows || [];
}

module.exports.findProjectInOrg = findProjectInOrg;
module.exports.findPhotoIdsInOrg = findPhotoIdsInOrg;
module.exports.insertShareItems = insertShareItems;
module.exports.listProjectPhotoIds = listProjectPhotoIds;

/** 公开分享详情（含创建者/相册/组织名） */
async function findPublicShare(db, code) {
  const [rows] = await db.query(
    `SELECT s.*, u.name AS creatorName, p.name AS projectName, o.name AS organizationName
       FROM share_links s
       LEFT JOIN users u ON s.created_by = u.id
       LEFT JOIN projects p ON s.project_id = p.id AND s.share_type = 'project'
       LEFT JOIN organizations o ON s.organization_id = o.id
      WHERE s.code = ? LIMIT 1`, [code]);
  return rows && rows.length ? rows[0] : null;
}

async function listTimelineSections(db, projectId) {
  const [rows] = await db.query(
    `SELECT id, project_id AS projectId, name, section_time AS sectionTime, sort_order AS sortOrder
       FROM project_timeline_sections WHERE project_id = ? ORDER BY sort_order ASC, id ASC`, [projectId]);
  return rows || [];
}

function sharePhotoScope(share) {
  if (share.folder_share_id) return require('../folder_shares').publicFolderPhotoScope(share);
  const sql = 'p.organization_id = ? AND p.unit_id <=> ?';
  const params = [share.organization_id, share.unit_id ?? null];
  if (share.share_type === 'collection') return { sql, params };
  return { sql: sql + (share.share_type === 'project' ? ' AND p.project_id = ?' : ' AND 1 = 0'),
    params: share.share_type === 'project' ? [...params, share.project_id] : params };
}

// Membership is shared by listing, single-photo previews and selfie results.
// Every caller uses p for photos. Collections preserve the editor's selection order.
function publicPhotoSelection(share, { projectId, photoId } = {}) {
  const folder = Boolean(share.folder_share_id);
  const collection = !folder && share.share_type === 'collection';
  const approved = (folder || share.unit_id) && share.sync_mode === 'approval';
  const restrictToItems = collection || approved;
  const from = 'photos p' + (restrictToItems
    ? ' JOIN share_link_items selected ON selected.photo_id = p.id AND selected.share_id = ?' : '');
  const scope = sharePhotoScope(share);
  const conditions = [scope.sql];
  const params = [...(restrictToItems ? [share.id] : []), ...scope.params];
  if (projectId != null) { conditions.push('p.project_id = ?'); params.push(projectId); }
  if (photoId != null) { conditions.push('p.id = ?'); params.push(photoId); }
  return { from, where: conditions.join(' AND '), params, collection, folder };
}

function readPageCursor(value, scope, collection) {
  try {
    if (typeof value !== 'string' || value.length > 200 || !/^[A-Za-z0-9_-]+$/.test(value)) throw Error();
    const [key, sort, id] = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    const validSort = collection ? Number.isSafeInteger(sort) && sort >= 0
      : typeof sort === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/.test(sort);
    if (key !== scope || !validSort || !Number.isSafeInteger(id) || id < 1) throw Error();
    return [sort, id];
  } catch {
    throw Object.assign(new Error('Invalid share cursor'), { code: 'INVALID_CURSOR' });
  }
}

async function listPublicPhotos(db, share, { projectId, photoId, limit, offset, cursor }) {
  const q = publicPhotoSelection(share, { projectId, photoId });
  const sort = q.collection ? 'selected.sort_order' : 'p.created_at';
  const tie = q.collection ? 'selected.id' : 'p.id';
  const asc = q.folder || q.collection;
  const scope = [share.id, share.share_type, share.folder_share_id || 0, projectId || 0].join('/');
  const after = cursor == null ? null : readPageCursor(cursor, scope, q.collection);
  const direction = asc ? 'ASC' : 'DESC';
  const [rows] = await db.query(`SELECT p.id, p.title, p.description, p.tags, p.type, p.url, p.thumb_url AS thumbUrl,
    p.public_download_url AS publicDownloadUrl, p.playback_url AS playbackUrl, p.created_at AS createdAt,
    p.timeline_section_id AS timelineSectionId, section.name AS timelineSectionName,
    ${q.collection ? sort : 'CAST(p.created_at AS CHAR)'} AS pageSort, ${tie} AS pageId
    ${q.folder ? '' : `, p.uuid, p.project_id AS projectId, p.updated_at AS updatedAt, p.photographer_id AS photographerId,
      u.name AS photographerName, section.section_time AS timelineSectionTime`}
    ${q.collection ? ', selected.sort_order AS sortOrder' : ''}
    FROM ${q.from} LEFT JOIN project_timeline_sections section ON p.timeline_section_id = section.id
    ${q.folder ? '' : 'LEFT JOIN users u ON u.id = p.photographer_id'}
    WHERE ${q.where} ${after ? `AND (${sort}, ${tie}) ${asc ? '>' : '<'} (?, ?)` : ''}
    ORDER BY ${sort} ${direction}, ${tie} ${direction} LIMIT ? OFFSET ?`,
    [...q.params, ...(after || []), photoId ? 1 : limit + 1, after ? 0 : offset]);
  const hasMore = rows.length > limit;
  const last = rows[limit - 1];
  const nextCursor = hasMore ? Buffer.from(JSON.stringify([scope, last.pageSort, last.pageId])).toString('base64url') : null;
  return { photos: rows.slice(0, limit).map(({ pageSort, pageId, ...photo }) => photo), hasMore, nextCursor };
}

async function findPublicDownloadPhotos(db, share, ids, projectId) {
  const scope = publicPhotoSelection(share, { projectId });
  const [rows] = await db.query(`SELECT p.id, p.title, p.type, p.url, p.thumb_url AS thumbUrl,
      p.playback_url AS playbackUrl, p.public_download_url AS publicDownloadUrl, p.adjustments
    FROM ${scope.from} WHERE ${scope.where} AND p.id IN (?)`, [...scope.params, ids]);
  return rows;
}

async function listUnitShareLinks(db, { orgId, unitId, userId, projectId, folderId, ownPhotosOnly }) {
  const [rows] = await db.query(
    `SELECT s.code, s.share_type AS shareType, COALESCE(folder.folder_name, s.title) AS title, s.project_id AS projectId, s.folder_share_id AS folderShareId,
           folder.source_folder_id AS folderId,
           s.sync_mode AS syncMode, s.expires_at AS expiresAt, s.created_at AS createdAt,
           p.name AS albumName,
           CASE WHEN s.share_type = 'project' AND s.sync_mode = 'approval'
             THEN (SELECT COUNT(*) FROM photos ph
                   LEFT JOIN share_link_items si ON si.share_id = s.id AND si.photo_id = ph.id
                   WHERE ph.project_id = s.project_id AND ph.organization_id = s.organization_id
                     AND ph.unit_id = s.unit_id AND si.photo_id IS NULL)
             WHEN s.folder_share_id IS NOT NULL AND s.sync_mode = 'approval'
             THEN (SELECT COUNT(DISTINCT ph.id)
                   FROM internal_shares membership
                   JOIN projects original ON original.id = membership.project_id
                   JOIN photos ph ON ph.project_id = original.id
                     AND ph.organization_id = original.organization_id AND ph.unit_id = original.unit_id
                   LEFT JOIN share_link_items si ON si.share_id = s.id AND si.photo_id = ph.id
                   WHERE membership.folder_share_id = s.folder_share_id AND membership.revoked_at IS NULL
                     AND (membership.expires_at IS NULL OR membership.expires_at > NOW())
                     AND original.organization_id = s.organization_id AND original.unit_id = s.unit_id
                     AND original.restricted_to_user_id IS NULL AND si.photo_id IS NULL)
             ELSE 0 END AS pendingCount
    FROM share_links s LEFT JOIN projects p ON p.id = s.project_id
    LEFT JOIN folder_shares folder ON folder.id = s.folder_share_id
    WHERE s.organization_id = ? AND s.unit_id = ? AND s.revoked_at IS NULL
      ${projectId ? 'AND s.project_id = ?' : folderId ? 'AND folder.source_folder_id = ?' : ''}
      ${ownPhotosOnly ? `AND s.share_type = 'collection' AND s.folder_share_id IS NULL AND s.created_by = ?
        AND NOT EXISTS (SELECT 1 FROM share_link_items si JOIN photos ph ON ph.id = si.photo_id
          WHERE si.share_id = s.id AND NOT (ph.photographer_id <=> ?))` : ''}
      AND s.expires_at > NOW()
      AND (s.folder_share_id IS NULL OR (folder.mode = 'public'
        AND folder.organization_id = s.organization_id AND folder.source_unit_id = s.unit_id
        AND folder.revoked_at IS NULL AND (folder.expires_at IS NULL OR folder.expires_at > NOW())))
    ORDER BY s.created_at DESC, s.id DESC LIMIT 100`,
    [orgId, unitId, ...(projectId || folderId ? [projectId || folderId] : []),
      ...(ownPhotosOnly ? [userId, userId] : [])]);
  return rows || [];
}

function isPublicShareExpired(share, now = Date.now()) {
  return share.expires_at == null ? share.unit_id != null : new Date(share.expires_at).getTime() <= now;
}

// Read the parent state even when inactive so callers can distinguish expiry from a missing album.
async function findPublicFolderAccess(db, share, projectId) {
  const album = projectId == null ? '1' : `EXISTS (
    SELECT 1 FROM internal_shares membership JOIN projects album ON album.id = membership.project_id
    WHERE membership.folder_share_id = folder.id AND album.id = ?
      AND album.organization_id = folder.organization_id AND album.unit_id = folder.source_unit_id
      AND album.restricted_to_user_id IS NULL AND membership.revoked_at IS NULL
      AND (membership.expires_at IS NULL OR membership.expires_at > NOW()))`;
  const [[folder]] = await db.query(`SELECT folder.revoked_at, folder.expires_at <= NOW() AS expired,
      ${album} AS albumAvailable
    FROM folder_shares folder WHERE folder.id = ? AND folder.organization_id = ?
      AND folder.source_unit_id = ? AND folder.mode = 'public' LIMIT 1`,
  [...(projectId == null ? [] : [projectId]), share.folder_share_id, share.organization_id, share.unit_id]);
  return folder || null;
}

module.exports.findPublicShare = findPublicShare;
module.exports.listTimelineSections = listTimelineSections;
module.exports.publicPhotoSelection = publicPhotoSelection;
module.exports.listPublicPhotos = listPublicPhotos;
module.exports.findPublicDownloadPhotos = findPublicDownloadPhotos;
module.exports.listUnitShareLinks = listUnitShareLinks;
module.exports.isPublicShareExpired = isPublicShareExpired;
module.exports.findPublicFolderAccess = findPublicFolderAccess;
