const { LIVE_RECIPIENT_GRANT } = require('./queries/internal_shares');
const { pool } = require('../db');
const { albumActivityYear } = require('./album_desktop');
const { buildMediaUrl } = require('./media_access');
const { metadataEditScope } = require('./workspace_access');
const { photoOwnerFilter } = require('./access_policy');
const { desktopSharingStatuses } = require('./card_sharing_status');

async function listSharedAlbums(workspace, db = pool, { referencesOnly = false } = {}) {
  if (!workspace.enabled || !workspace.unitId || !workspace.userId || !workspace.orgId) return [];
  const countOwner = photoOwnerFilter(workspace, 'c');
  const coverOwner = photoOwnerFilter(workspace, 'i');
  const photoColumns = referencesOnly ? '' : `, (SELECT COUNT(*) FROM photos c WHERE c.project_id = p.id
             AND c.organization_id = p.organization_id${countOwner.sql}) AS count,
            ph.id AS photoId, ph.thumb_url AS coverThumb, ph.url AS coverUrl`;
  const coverJoin = referencesOnly ? '' : `LEFT JOIN photos ph ON ph.id = (
       SELECT i.id FROM photos i WHERE i.project_id = p.id AND i.organization_id = p.organization_id
         ${coverOwner.sql} AND (i.type IS NULL OR i.type <> 'video') ORDER BY i.created_at DESC, i.id DESC LIMIT 1
     )`;
  const [rows] = await db.query(
    `SELECT p.id, p.name, p.unit_id AS unitId, CAST(p.event_date AS CHAR) AS eventDate, p.created_at AS createdAt, p.updated_at AS updatedAt,
            grants.shareId, grants.canCollaborate, grants.sharedAt, grants.hasDirectShare,
            source.name AS sourceUnitName, org.name AS sourceOrganizationName
            ${photoColumns}
     FROM projects p
     JOIN (
       SELECT s.project_id, s.source_unit_id, MIN(s.id) AS shareId,
              MAX(s.mode = 'collaborate') AS canCollaborate, MAX(s.created_at) AS sharedAt,
              MAX(s.folder_share_id IS NULL) AS hasDirectShare
       FROM internal_shares s
       WHERE s.organization_id = ? AND s.target_unit_id = ?
         AND (s.target_user_id IS NULL OR s.target_user_id = ?)
         AND s.share_type = 'album' AND s.mode IN ('read', 'collaborate')
         AND ${LIVE_RECIPIENT_GRANT}
       GROUP BY s.project_id, s.source_unit_id
     ) grants ON grants.project_id = p.id AND grants.source_unit_id = p.unit_id
     JOIN organization_units source ON source.id = p.unit_id
     JOIN organizations org ON org.id = p.organization_id
     ${coverJoin}
     WHERE p.organization_id = ? AND p.unit_id <> ?
       AND (p.restricted_to_user_id IS NULL OR p.restricted_to_user_id = ? OR ? = 1)
     ORDER BY grants.sharedAt DESC, p.id DESC`,
    [...(referencesOnly ? [] : countOwner.params), workspace.orgId, workspace.unitId, workspace.userId, ...(referencesOnly ? [] : coverOwner.params),
      workspace.orgId, workspace.unitId, workspace.userId, workspace.collegeAdmin ? 1 : 0]
  );
  return rows.map(row => {
    const reference = { id: Number(row.id), name: row.name, year: albumActivityYear(row), eventDate: row.eventDate };
    if (referencesOnly) return reference;
    return {
      ...reference, title: row.name, count: Number(row.count) || 0,
      isShared: true, unitId: Number(row.unitId),
      viaFolderOnly: !Number(row.hasDirectShare),
      canEdit: metadataEditScope(workspace) !== 'none' && (workspace.collegeAdmin || Boolean(Number(row.canCollaborate))),
      shareId: Number(row.shareId), shareMode: Number(row.canCollaborate) ? 'collaborate' : 'read',
      sourceUnitName: row.sourceUnitName, sourceOrganizationName: row.sourceOrganizationName,
      originLabel: [row.sourceOrganizationName, row.sourceUnitName].filter(Boolean).join(' / '),
      sharedAt: row.sharedAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
      image: row.coverThumb || row.coverUrl
        ? buildMediaUrl(row.coverThumb || row.coverUrl, { userId: workspace.userId, photoId: row.photoId }) : null,
    };
  });
}

// Called only after project read access has been checked by the route.
async function getAlbumSharingStatus(workspace, project, db = pool) {
  if (!workspace.enabled || !workspace.unitId || !workspace.userId || !workspace.orgId
    || Number(project?.organization_id) !== Number(workspace.orgId)) return null;
  const ownUnit = Number(project.unit_id) === Number(workspace.unitId);
  if (ownUnit) {
    const { albums } = await desktopSharingStatuses(workspace, [project], [], [], db);
    return albums[project.id] || null;
  }
  const [shares] = await db.query(
    `SELECT s.mode, source.name AS sourceUnitName, org.name AS sourceOrganizationName
     FROM internal_shares s
     JOIN organization_units source ON source.id = s.source_unit_id
     JOIN organizations org ON org.id = s.organization_id
     WHERE s.organization_id = ? AND s.project_id = ? AND s.source_unit_id = ?
       AND s.share_type = 'album' AND s.mode IN ('read', 'collaborate')
       AND ${LIVE_RECIPIENT_GRANT}
       AND s.target_unit_id = ? AND (s.target_user_id IS NULL OR s.target_user_id = ?)
     ORDER BY s.id`, [workspace.orgId, project.id, project.unit_id, workspace.unitId, workspace.userId]
  );
  if (!shares.length) return null;
  return {
    direction: 'received',
    originLabel: [shares[0].sourceOrganizationName, shares[0].sourceUnitName].filter(Boolean).join(' / '),
    mode: shares.some(share => share.mode === 'collaborate') ? 'collaborate' : 'read',
  };
}

module.exports = { listSharedAlbums, getAlbumSharingStatus };
