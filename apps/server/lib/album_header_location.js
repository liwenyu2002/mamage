const desktopDao = require('./queries/album_desktop');
const { LIVE_RECIPIENT_GRANT } = require('./queries/internal_shares');
const { canReadFolder, json, validProjectIds } = require('./album_desktop');
const { folderBranch, sourceGroups } = require('./folder_shares');
const { requireProjectAccess, WorkspaceAccessError } = require('./workspace_access');

// Return only folders on a path to this album, with no other album IDs or folder metadata.
function locationGroups(groups, projectId, rootId) {
  const byId = new Map(groups.map(group => [group.id, group]));
  const locations = new Map();
  for (const group of groups) {
    if (group.kind === 'smart' || !validProjectIds(group.projectIds).includes(projectId)) continue;
    const chain = new Map();
    for (let node = group; node && !chain.has(node.id); node = byId.get(node.parentId)) {
      const parentId = node.id !== rootId && byId.has(node.parentId) ? node.parentId : null;
      chain.set(node.id, { id: node.id, name: node.name, parentId, projectIds: [] });
      if (!parentId) break;
    }
    if (rootId && !chain.has(rootId)) continue;
    for (const [id, node] of chain) if (!locations.has(id)) locations.set(id, node);
    locations.get(group.id).projectIds = [projectId];
  }
  return [...locations.values()];
}

async function albumGrants(conn, workspace, project, shareId) {
  if (!workspace.unitId || (shareId && project.restricted_to_user_id)) return [];
  const [rows] = await conn.query(
    `SELECT DISTINCT fs.id, fs.source_folder_id AS folderId,
            org.name AS organizationName, source.name AS unitName
       FROM internal_shares s
       LEFT JOIN folder_shares fs ON fs.id = s.folder_share_id
       JOIN organization_units source ON source.id = s.source_unit_id
       JOIN organizations org ON org.id = s.organization_id
      WHERE s.project_id = ? AND s.organization_id = ?
        AND s.source_unit_id = ? AND s.target_unit_id = ?
        AND (s.target_user_id IS NULL OR s.target_user_id = ?)
        AND s.share_type = 'album' AND s.mode IN ('read', 'collaborate')
        AND ${LIVE_RECIPIENT_GRANT}
        ${shareId ? 'AND s.folder_share_id = ?' : ''}
      ORDER BY fs.id`, [project.id, workspace.orgId, project.unit_id, workspace.unitId, workspace.userId,
        ...(shareId ? [shareId] : [])]);
  return rows;
}

async function sharedLocations(conn, workspace, project, grants) {
  const shares = grants.filter(grant => grant.folderId);
  if (!shares.length || project.restricted_to_user_id) return [];
  const source = await sourceGroups(conn, workspace.orgId, project.unit_id);
  return shares.map(({ id, folderId, organizationName, unitName }) => ({
    groups: locationGroups(folderBranch(source, folderId), Number(project.id), folderId),
    share: { id: Number(id), folderId, originLabel: [organizationName, unitName].filter(Boolean).join(' / ') },
  })).filter(location => location.groups.length);
}

async function localLocation(conn, workspace, project) {
  const inWorkspace = Number(project.unit_id || 0) === workspace.unitKey;
  const grants = inWorkspace ? [] : await albumGrants(conn, workspace, project);
  if (!inWorkspace && !grants.length) return { groups: [], rootView: null };

  const { shared, personal } = await desktopDao.readOnlySnapshot(conn, workspace);
  const groups = locationGroups((json(shared?.state, {}).groups || []).filter(group => canReadFolder(group, workspace)), Number(project.id));
  const rootPlaced = validProjectIds(json(personal?.state, {}).sharedRootAlbums).includes(Number(project.id));
  if (inWorkspace || groups.length || rootPlaced) return { groups, rootView: 'all' };
  const locations = await sharedLocations(conn, workspace, project, grants);
  const rootView = grants.some(grant => !grant.id) ? 'shared' : null;
  return { groups, rootView, ...(locations.length ? { sharedLocations: locations } : {}) };
}

async function readAlbumHeaderLocation(req, conn, workspace, projectId, shareId) {
  const project = await requireProjectAccess(req, projectId, 'read', conn);
  if (!shareId) return localLocation(conn, workspace, project);
  const grants = await albumGrants(conn, workspace, project, shareId);
  const [location] = await sharedLocations(conn, workspace, project, grants);
  if (!location) throw new WorkspaceAccessError('SHARE_NOT_FOUND', 404);
  return location;
}

module.exports = { readAlbumHeaderLocation };
