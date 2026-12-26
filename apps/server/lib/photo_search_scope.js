const { mediaTypeWhere } = require('./queries/photos');
const { pool } = require('../db');
const { albumActivityYear, canReadFolder, validProjectIds, json } = require('./album_desktop');
const { WorkspaceAccessError, projectListScope, requireProjectAccess, resolveWorkspace } = require('./workspace_access');
const { photoOwnerFilter } = require('./access_policy');
const { listSharedAlbums } = require('./shared_albums');
const { currentMediaUser } = require('./media_access');
const { getFacePermissions } = require('./face_access');

function folderProjectIds(groups, folderId) {
  if (!Array.isArray(groups) || !groups.some(group => group.id === folderId && group.kind !== 'smart')) {
    throw new WorkspaceAccessError('FOLDER_NOT_FOUND', 404);
  }
  const selected = new Set([folderId]);
  // Iterate over the persisted tree, with cycle protection for legacy data.
  for (let size = -1; size !== selected.size;) {
    size = selected.size;
    for (const group of groups) {
      if (group.kind !== 'smart' && selected.has(group.parentId)) selected.add(group.id);
    }
  }
  return validProjectIds(groups.filter(group => selected.has(group.id)).flatMap(group => group.projectIds || []));
}

function resolveWorkspaceSearchScope(workspace) {
  if (!workspace.enabled || !workspace.userId || !workspace.orgId || !workspace.unitId) return {};
  return { includeSharedAlbums: true, scope: { type: 'workspace' } };
}

async function resolveFolderSearchScope(workspace, folderId, db = pool) {
  if (typeof folderId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(folderId)) {
    throw new WorkspaceAccessError('INVALID_FOLDER_ID', 400);
  }
  if (!workspace.userId || !workspace.orgId) throw new WorkspaceAccessError('FOLDER_NOT_FOUND', 404);
  const [rows] = await db.query(
    'SELECT state FROM album_desktop_workspaces WHERE organization_id = ? AND unit_key = ?',
    [workspace.orgId, workspace.unitId || 0]
  );
  const storedGroups = json(rows[0]?.state, {}).groups;
  const groups = (Array.isArray(storedGroups) ? storedGroups : []).filter(group => canReadFolder(group, workspace));
  const folder = groups.find(group => group.id === folderId);
  if (!folder) throw new WorkspaceAccessError('FOLDER_NOT_FOUND', 404);
  const smart = folder.kind === 'smart';
  const rule = smart ? folder.rule || {} : null;
  const source = rule?.group ? groups.find(group => group.kind !== 'smart' && group.id === rule.group) : null;
  const ids = smart ? (rule.group ? validProjectIds(source?.projectIds) : null) : folderProjectIds(groups, folderId);
  const scope = { type: 'folder', id: folderId, name: folder.name, includeDescendants: !smart };
  if (ids && !ids.length) return { projectIds: [], scope };

  const access = projectListScope(workspace, 'pr');
  const [owned] = await db.query(`SELECT pr.id${smart ? ', pr.name, CAST(pr.event_date AS CHAR) AS eventDate, pr.created_at AS createdAt' : ''} FROM projects pr
    WHERE pr.organization_id = ?${ids ? ' AND pr.id IN (?)' : ''}${access.sql ? ` AND ${access.sql}` : ''}`,
    [workspace.orgId, ...(ids ? [ids] : []), ...access.params]);
  const matches = album => !smart || ((!rule.year || (album.year || albumActivityYear(album)) === rule.year)
    && (!rule.text || album.name.includes(rule.text)));
  const projectIds = owned.filter(matches).map(row => Number(row.id));

  // Received albums contribute only through a visible placement and a current grant.
  const placements = new Set((ids || groups.filter(group => group.kind !== 'smart').flatMap(group => group.projectIds || [])).map(Number));
  const shared = placements.size ? await listSharedAlbums(workspace, db, { referencesOnly: true }) : [];
  const sharedProjectIds = shared.filter(album => placements.has(album.id) && matches(album)).map(album => album.id);
  return { projectIds: [...new Set([...projectIds, ...sharedProjectIds])], ...(sharedProjectIds.length ? { sharedProjectIds } : {}), scope };
}

async function readAlbumAnalysisProgress(req, projectId, db = pool) {
  // A long-running search may finish after the active workspace or share changes.
  const fresh = { user: req.user, get: name => req.get(name) };
  const workspace = await resolveWorkspace(fresh, db);
  if (workspace.unitId !== req.workspace.unitId) throw new WorkspaceAccessError('SEARCH_SCOPE_CHANGED', 403);
  await requireProjectAccess(fresh, projectId, 'read', db);
  const owner = photoOwnerFilter(workspace, 'p');
  const [[row]] = await db.query(`SELECT COUNT(*) AS visiblePhotos,
      COUNT(CASE WHEN p.ai_status IN ('running', 'pending') THEN 1 END) AS pendingPhotos
    FROM photos p WHERE p.project_id = ? AND p.organization_id = ?
      AND ${mediaTypeWhere('image')}${owner.sql}`,
    [projectId, workspace.orgId, ...owner.params]);
  return Number(row.pendingPhotos) ? { visiblePhotos: Number(row.visiblePhotos), pendingPhotos: Number(row.pendingPhotos) } : null;
}

async function revalidateSearchScope(req, { workspace, project, searchScope, faceSearchAllowed, startedAt }, db = pool) {
  // For demo requests only the live result predicates apply, with no user grants.
  if (!workspace.userId) return;
  const changed = () => new WorkspaceAccessError('SEARCH_SCOPE_CHANGED', 403);
  const user = await currentMediaUser(workspace.userId, startedAt, db, 'photos.view');
  if (!user || Number(user.organization_id) !== Number(workspace.orgId)) throw changed();
  const fresh = { user, get: name => req.get(name) };
  try {
    const current = await resolveWorkspace(fresh, db);
    const keys = ['enabled', 'unitId', 'role', 'collegeAdmin', 'ownPhotosOnly'];
    if (keys.some(key => current[key] !== workspace[key])) throw changed();
    if (project) {
      const currentProject = await requireProjectAccess(fresh, project.id, 'read', db);
      if (currentProject.unit_id !== project.unit_id) throw changed();
    }
    if (searchScope?.scope?.type === 'folder') {
      const currentScope = await resolveFolderSearchScope(current, searchScope.scope.id, db);
      const sameIds = (before = [], after = []) => {
        const ids = new Set(after);
        return before.length === ids.size && before.every(id => ids.has(id));
      };
      if (!sameIds(searchScope.projectIds, currentScope.projectIds)
        || !sameIds(searchScope.sharedProjectIds, currentScope.sharedProjectIds)) throw changed();
    }
    if (faceSearchAllowed && !(await getFacePermissions(current, db)).search) throw changed();
  } catch (error) {
    if (error instanceof WorkspaceAccessError && error.status < 500) throw changed();
    throw error;
  }
}

module.exports = {
  revalidateSearchScope, readAlbumAnalysisProgress, folderProjectIds, resolveFolderSearchScope, resolveWorkspaceSearchScope,
};
