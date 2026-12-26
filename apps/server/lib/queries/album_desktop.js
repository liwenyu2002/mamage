// 相册桌面（album_desktop_workspaces / album_desktop_users）dao。
// 业务校验（版本号、可见组、偏好）留在 routes/album_desktop.js。
const { photoOwnerFilter } = require('../access_policy');
const { projectListScope } = require('../workspace_access');
const { getMediaKind } = require('../editor_shared/mediaKind.mjs');

async function readOnlySnapshot(conn, { orgId, unitKey, userId }) {
  const [shared] = await conn.query(
    'SELECT state, revision FROM album_desktop_workspaces WHERE organization_id = ? AND unit_key = ?', [orgId, unitKey]);
  const [personal] = await conn.query(
    'SELECT state, revision FROM album_desktop_users WHERE user_id = ? AND organization_id = ? AND unit_key = ?',
    [userId, orgId, unitKey]);
  return { shared: shared[0] || null, personal: personal[0] || null };
}

async function ensureRows(conn, { orgId, unitKey, userId }) {
  await conn.query(
    'INSERT IGNORE INTO album_desktop_workspaces (organization_id, unit_key, state) VALUES (?, ?, ?)',
    [orgId, unitKey, '{"groups":[]}']);
  await conn.query(
    'INSERT IGNORE INTO album_desktop_users (user_id, organization_id, unit_key, state) VALUES (?, ?, ?, ?)',
    [userId, orgId, unitKey, '{}']);
}

async function lockSnapshot(conn, { orgId, unitKey, userId }) {
  const [shared] = await conn.query(
    'SELECT state, revision FROM album_desktop_workspaces WHERE organization_id = ? AND unit_key = ? FOR UPDATE',
    [orgId, unitKey]);
  const [personal] = await conn.query(
    'SELECT state, revision FROM album_desktop_users WHERE user_id = ? AND organization_id = ? AND unit_key = ? FOR UPDATE',
    [userId, orgId, unitKey]);
  return { shared: shared[0] || null, personal: personal[0] || null };
}

async function writeWorkspaceState(conn, { orgId, unitKey, groups }) {
  await conn.query(
    'UPDATE album_desktop_workspaces SET state = ?, revision = revision + 1 WHERE organization_id = ? AND unit_key = ?',
    [JSON.stringify({ groups }), orgId, unitKey]);
}

async function writeUserState(conn, { userId, orgId, unitKey, preferences }) {
  await conn.query(
    'UPDATE album_desktop_users SET state = ?, revision = revision + 1 WHERE user_id = ? AND organization_id = ? AND unit_key = ?',
    [JSON.stringify(preferences), userId, orgId, unitKey]);
}

async function setRepeatableRead(conn) {
  await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
}

function workspaceAlbumScope(workspace, alias = 'p') {
  const scope = projectListScope(workspace, alias);
  return {
    where: `${alias}.organization_id = ? AND ${scope.sql}`,
    params: [workspace.orgId, ...scope.params],
  };
}

async function listWorkspaceAlbumIds(db, workspace) {
  const { where, params } = workspaceAlbumScope(workspace);
  const [rows] = await db.query(`SELECT p.id FROM projects p WHERE ${where}`, params);
  return (rows || []).map(row => Number(row.id));
}

async function listWorkspaceAlbumCards(db, workspace) {
  const { where, params } = workspaceAlbumScope(workspace);
  const owner = photoOwnerFilter(workspace, 'ph');
  // Count all visible media using the organization + project index for each returned album.
  const [rows] = await db.query(`SELECT p.id, p.name, p.description, p.meta, p.admin_id AS adminId,
    p.created_at AS createdAt, p.updated_at AS updatedAt, CAST(p.event_date AS CHAR) AS eventDate,
    (SELECT COUNT(*) FROM photos ph WHERE ph.organization_id = p.organization_id
      AND ph.project_id = p.id${owner.sql}) AS count
    FROM projects p WHERE ${where} ORDER BY COALESCE(p.updated_at, p.created_at) DESC, p.id DESC`,
  [...owner.params, ...params]);
  return rows || [];
}

async function listWorkspaceAlbumFallbackCovers(db, workspace, projectIds) {
  if (!projectIds.length) return [];
  const { where, params } = workspaceAlbumScope(workspace, 'album');
  const owner = photoOwnerFilter(workspace, 'p');
  // The ranked preview path can fail on older SQL engines. Keep its scoping
  // but use the shared media classifier instead of relying on SQL functions.
  const query = withPlayback => db.query(`SELECT p.project_id AS projectId, p.id, p.thumb_url AS thumbUrl,
    p.url, p.type${withPlayback ? ', p.playback_url AS playbackUrl' : ''}
    FROM projects album JOIN photos p ON p.project_id = album.id AND p.organization_id = album.organization_id
    WHERE ${where} AND album.id IN (?)${owner.sql}
    ORDER BY p.project_id ASC, p.created_at DESC, p.id DESC`, [...params, projectIds, ...owner.params]);
  let rows;
  try {
    [rows] = await query(true);
  } catch (error) {
    if (error.code !== 'ER_BAD_FIELD_ERROR' || !/\bplayback_url\b/.test(error.message)) throw error;
    [rows] = await query(false);
  }

  const covers = new Map();
  for (const { projectId, id, thumbUrl, url, type, playbackUrl } of rows) {
    if (!covers.has(projectId) && getMediaKind({ type, url, playbackUrl, thumbUrl }) === 'image') {
      covers.set(projectId, { projectId, id, thumbUrl, url });
    }
  }
  return [...covers.values()];
}

module.exports = {
  readOnlySnapshot, ensureRows, lockSnapshot, writeWorkspaceState, writeUserState, setRepeatableRead,
  listWorkspaceAlbumIds, listWorkspaceAlbumCards, listWorkspaceAlbumFallbackCovers,
};
