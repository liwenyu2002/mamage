const express = require('express');
const desktopDao = require('../lib/queries/album_desktop');
const { listProjectPreviewPhotos } = require('../lib/queries/projects');
const { pool } = require('../db');
const { requirePermission } = require('../lib/permissions');
const { resolveWorkspace, positiveId, unitRoleAllows, metadataEditScope, sendWorkspaceError } = require('../lib/workspace_access');
const { buildMediaUrl } = require('../lib/media_access');
const { readPhotoTags } = require('../lib/photo_tags');
const { getMediaKind } = require('../lib/editor_shared/mediaKind.mjs');
const { listSharedAlbums } = require('../lib/shared_albums');
const { syncFolderShares, listFolderShares } = require('../lib/folder_shares');
const { desktopSharingStatuses } = require('../lib/card_sharing_status');
const { albumActivityYear, canReadFolder, validProjectIds, invalid, json, validateGroups, validatePreferences, authorizeFolderChanges } = require('../lib/album_desktop');
const { readAlbumHeaderLocation } = require('../lib/album_header_location');
const router = express.Router();

router.use(requirePermission('photos.view'));
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

async function context(req, db) {
  const workspace = await resolveWorkspace(req, db);
  if (!workspace.userId || !workspace.orgId) throw invalid('请登录后使用桌面', 401);
  return { ...workspace, unitKey: workspace.unitId || 0,
    canOrganize: workspace.enabled ? workspace.collegeAdmin || unitRoleAllows(workspace.role, 'edit')
      : ['admin', 'superadmin', 'editor'].includes(workspace.userRole),
    canDeleteFolders: workspace.enabled ? workspace.collegeAdmin || unitRoleAllows(workspace.role, 'manage')
      : ['admin', 'superadmin'].includes(workspace.userRole) };
}

// Match /api/projects/list, including its legacy tag decoding on unranked reads.
function chooseCover(rows) {
  let cover, bestRank = -1;
  for (const photo of rows) {
    if (getMediaKind(photo) === 'video') continue;
    const tags = readPhotoTags(photo.tags);
    const rank = (tags.includes('合影') ? 2 : 0) + (tags.includes('推荐') ? 1 : 0);
    if (rank <= bestRank) continue;
    cover = photo;
    bestRank = rank;
    if (rank === 3) break;
  }
  return cover;
}

async function readAlbumMedia(conn, workspace, projectIds) {
  try {
    const photos = await listProjectPreviewPhotos(conn, { projectIds, orgId: workspace.orgId, workspace });
    return { previews: Object.groupBy(photos, photo => photo.projectId) };
  } catch (error) {
    console.warn('[album-desktop] previews unavailable:', error.message);
    const covers = await desktopDao.listWorkspaceAlbumFallbackCovers(conn, workspace, projectIds).catch(fallbackError => {
      console.warn('[album-desktop] fallback covers unavailable:', fallbackError.message);
      return [];
    });
    return { covers: new Map(covers.map(cover => [Number(cover.projectId), cover])) };
  }
}

function presentAlbumMedia(id, { previews, covers }, userId) {
  const sign = (path, photoId) => path ? buildMediaUrl(path, { userId, photoId }) : null;
  if (!previews) {
    const cover = covers.get(id);
    return { image: sign(cover?.thumbUrl || cover?.url, cover?.id) };
  }
  const rows = previews[id] || [];
  const cover = chooseCover(rows);
  const coverUrl = sign(cover?.url, cover?.id);
  const coverThumbUrl = sign(cover?.thumbUrl, cover?.id);
  const previewImages = rows.slice(0, 6).map(photo => {
    const thumbUrl = photo === cover ? coverThumbUrl : sign(photo.thumbUrl, photo.id);
    return { id: photo.id, url: photo === cover ? coverUrl : sign(photo.url, photo.id),
      thumbUrl, fullThumbUrl: thumbUrl, type: photo.type || null };
  }).filter(photo => photo.url || photo.thumbUrl);
  return { image: coverThumbUrl || coverUrl, coverUrl, coverThumbUrl, previewImages };
}

function presentAlbumCards(rows, workspace, albumMedia) {
  const editScope = metadataEditScope(workspace);
  return rows.map(row => ({ id: Number(row.id), name: row.name, title: row.name, adminId: row.adminId || null,
    canEdit: ['unit', 'organization'].includes(editScope) || (editScope === 'own' && Number(row.adminId) === workspace.userId),
    description: row.description || '', count: Number(row.count) || 0,
    originLabel: (() => { const lineage = json(row.meta, {}).shareLineage; const last = Array.isArray(lineage) ? lineage[lineage.length-1] : null; return [last?.organizationName,last?.unitName].filter(Boolean).join(' / '); })(),
    createdAt: row.createdAt, updatedAt: row.updatedAt, eventDate: row.eventDate,
    year: albumActivityYear(row),
    ...presentAlbumMedia(Number(row.id), albumMedia, workspace.userId) }));
}

function fail(res, error) {
  if (sendWorkspaceError(res, error)) return;
  if (error.status) return res.status(error.status).json({ message: error.message });
  console.error('[album-desktop]', error);
  res.status(500).json({ message: '桌面暂时无法加载，请稍后重试' });
}

router.get('/', async (req, res) => {
  let conn;
  try {
    const workspace = await context(req);
    conn = await pool.getConnection();
    await desktopDao.setRepeatableRead(conn);
    await conn.beginTransaction();
    const albumRows = await desktopDao.listWorkspaceAlbumCards(conn, workspace);
    const albumMedia = await readAlbumMedia(conn, workspace, albumRows.map(row => Number(row.id)));
    const ownedAlbums = presentAlbumCards(albumRows, workspace, albumMedia);
    const sharedAlbums = await listSharedAlbums(workspace, conn);
    const sharedFolderRows = await listFolderShares(workspace, conn);
    const sharedFolders = sharedFolderRows.map(folder => ({ ...folder,
      coverUrls: (folder.covers || []).map(cover => buildMediaUrl(cover.path, { userId: workspace.userId, photoId: cover.id })) }));
    const { shared, personal } = await desktopDao.readOnlySnapshot(conn, { orgId: workspace.orgId, unitKey: workspace.unitKey, userId: workspace.userId });
    const storedGroups = json(shared?.state, {}).groups || [];
    const visibleGroups = storedGroups.filter(group => canReadFolder(group, workspace));
    const referencedIds = new Set(visibleGroups.flatMap(group => group.kind === 'smart' ? [] : validProjectIds(group.projectIds)));
    const ownedIds = new Set(ownedAlbums.map(a => a.id));
    const storedPreferences = json(personal?.state, {});
    const sharedRootAlbumIds = new Set((Array.isArray(storedPreferences.sharedRootAlbums) ? storedPreferences.sharedRootAlbums : []).map(Number));
    const albums = [...ownedAlbums, ...sharedAlbums.filter(a => (referencedIds.has(a.id) || sharedRootAlbumIds.has(Number(a.id)))
      && !ownedIds.has(a.id))];
    const ids = new Set(albums.map(a => a.id));
    const groups = visibleGroups
      .map(g => ({ ...g, canEdit: workspace.canOrganize && (workspace.canDeleteFolders || Number(g.createdBy) === workspace.userId),
      projectIds: validProjectIds(g.projectIds).filter(id => ids.has(id)) }));
    const sharingStatuses = await desktopSharingStatuses(workspace, ownedAlbums, sharedAlbums, groups, conn);
    const pinnableAlbums = new Set([...ids, ...sharedAlbums.filter(album => !album.viaFolderOnly).map(album => Number(album.id))]);
    await conn.commit();
    res.json({ albums, sharedAlbums, sharedFolders, groups, sharingStatuses, preferences: validatePreferences(
      storedPreferences, groups, pinnableAlbums, new Set(sharedFolders.map(folder => Number(folder.id))),
      new Set(sharedAlbums.map(album => Number(album.id)))),
      scope: { userId: workspace.userId, organizationId: workspace.orgId, unitId: workspace.unitId },
      workspaceRevision: Number(shared?.revision || 0), userRevision: Number(personal?.revision || 0),
      canOrganize: workspace.canOrganize, canDeleteFolders: workspace.canDeleteFolders });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => null);
    fail(res, error);
  } finally { conn?.release(); }
});

router.get('/location/:projectId', async (req, res) => {
  let conn;
  try {
    const projectId = positiveId(req.params.projectId), shareId = positiveId(req.query.shareId);
    if (!projectId || (req.query.shareId != null && !shareId)) throw invalid('相册或共享标识无效');
    conn = await pool.getConnection();
    await desktopDao.setRepeatableRead(conn);
    await conn.beginTransaction();
    const workspace = await context(req, conn);
    const location = await readAlbumHeaderLocation(req, conn, workspace, projectId, shareId);
    await conn.commit();
    res.json(location);
  } catch (error) {
    if (conn) await conn.rollback().catch(() => null);
    fail(res, error);
  } finally { conn?.release(); }
});

router.put('/state', async (req, res) => {
  let conn;
  try {
    const workspace = await context(req);
    const body = req.body || {};
    if (body.scope && (Number(body.scope.userId) !== workspace.userId
      || Number(body.scope.organizationId) !== workspace.orgId || Number(body.scope.unitId || 0) !== workspace.unitKey)) {
      throw invalid('账号或工作空间已切换，请重新加载桌面', 409);
    }
    const changesGroups = Object.hasOwn(body, 'groups');
    if (changesGroups && !workspace.canOrganize) throw invalid('只有小组织编辑人员可以整理相册集', 403);
    if (Buffer.byteLength(JSON.stringify(body)) > 512 * 1024) throw invalid('桌面数据过大', 413);
    conn = await pool.getConnection();
    await conn.beginTransaction();
    await desktopDao.ensureRows(conn, { orgId: workspace.orgId, unitKey: workspace.unitKey, userId: workspace.userId });
    const { shared, personal } = await desktopDao.lockSnapshot(conn, { orgId: workspace.orgId, unitKey: workspace.unitKey, userId: workspace.userId });
    if ((changesGroups && Number(body.workspaceRevision) !== Number(shared.revision))
      || (body.preferences && Number(body.userRevision) !== Number(personal.revision))) throw invalid('桌面已在其他页面更新，请重新加载后再操作', 409);
    const workspaceAlbumIds = await desktopDao.listWorkspaceAlbumIds(conn, workspace);
    const sharedAlbums = await listSharedAlbums(workspace, conn, { referencesOnly: true });
    const sharedIds = new Set(sharedAlbums.map(a => Number(a.id)));
    const ids = new Set([...workspaceAlbumIds, ...sharedIds]);
    const storedGroups = json(shared.state, {}).groups || [];
    const hiddenGroups = storedGroups.filter(group => !canReadFolder(group, workspace));
    const hiddenIds = new Set(hiddenGroups.map(group => group.id));
    if (changesGroups && Array.isArray(body.groups) && body.groups.some(group => hiddenIds.has(group?.id))) throw invalid('没有修改这个文件夹的权限', 403);
    // Older clients do not know parentId; never flatten a hierarchy on their saves.
    const submittedGroups = Array.isArray(body.groups) ? body.groups.map(group => group && !Object.hasOwn(group, 'parentId')
      ? { ...group, parentId: storedGroups.find(old => old.id === group.id)?.parentId || null } : group) : body.groups;
    const validatedGroups = changesGroups ? validateGroups(submittedGroups, ids).map(group => ({...group,
      projectIds: group.kind === 'smart' ? [] : [...new Set([...group.projectIds,
        ...validProjectIds(storedGroups.find(old=>old.id===group.id)?.projectIds).filter(id=>!ids.has(id)
          || (body.sharedReferencesVersion !== 1 && sharedIds.has(Number(id))))])] })) : storedGroups;
    let groups = changesGroups ? authorizeFolderChanges(storedGroups.filter(group => !hiddenIds.has(group.id)), validatedGroups, {
      userId: workspace.userId, canManage: workspace.canDeleteFolders, canDelete: workspace.canDeleteFolders,
    }) : storedGroups;
    if (changesGroups && hiddenGroups.length) {
      const visible = [...groups];
      groups = storedGroups.flatMap(group => hiddenIds.has(group.id) ? [group] : visible.length ? [visible.shift()] : []).concat(visible);
      validateGroups(groups, new Set(groups.flatMap(group => group.projectIds || []).map(Number)));
    }
    if (changesGroups) await desktopDao.writeWorkspaceState(conn, { orgId: workspace.orgId, unitKey: workspace.unitKey, groups });
    if (changesGroups) await syncFolderShares(conn, workspace.orgId, workspace.unitKey, groups);
    if (body.preferences) {
      const previous = json(personal.state, {});
      const input = body.preferences;
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('个人桌面设置不正确');
      // Older clients omit placement keys; an explicit empty map or list clears them.
      const submitted = { sharedFolderLocations: previous.sharedFolderLocations, sharedRootAlbums: previous.sharedRootAlbums,
        sharedRootFolders: previous.sharedRootFolders, ...input };
      const needsFolderShares = (Array.isArray(submitted.pins) && submitted.pins.some(key => typeof key === 'string' && key.startsWith('shared-folder:')))
        || Object.keys(submitted.sharedFolderLocations || {}).length > 0
        || (Array.isArray(submitted.sharedRootFolders) && submitted.sharedRootFolders.length > 0);
      const folderIds = new Set(needsFolderShares ? (await listFolderShares(workspace, conn)).map(folder => Number(folder.id)) : []);
      const visibleGroups = groups.filter(group => canReadFolder(group, workspace));
      const preferences = validatePreferences(submitted, visibleGroups, ids, folderIds, sharedIds);
      await desktopDao.writeUserState(conn, { userId: workspace.userId, orgId: workspace.orgId,
        unitKey: workspace.unitKey, preferences });
    }
    await conn.commit();
    res.json({ workspaceRevision: Number(shared.revision) + (changesGroups ? 1 : 0),
      userRevision: Number(personal.revision) + (body.preferences ? 1 : 0) });
  } catch (error) {
    if (conn) await conn.rollback();
    fail(res, error);
  } finally { conn?.release(); }
});

module.exports = router;
