const { LIVE_RECIPIENT_GRANT } = require('./internal_shares');

// The ranked page and its live authorization checks use the same search scope.
function searchVisibility(options, { orgId, unitId, projectId }) {
  const where = [];
  const whereParams = [];
  if (options.ownPhotosOnly) {
    where.push('p.photographer_id = ?');
    whereParams.push(options.userId);
  }
  if (orgId === null || !Number.isFinite(orgId)) {
    where.push('p.organization_id IS NULL');
  } else {
    where.push('p.organization_id = ?');
    whereParams.push(orgId);
  }
  if (options.workspaceEnabled) {
    if (unitId) {
      whereParams.push(unitId);
      if (options.includeSharedAlbums === true && options.scope?.type === 'workspace' && !projectId
        && !Array.isArray(options.projectIds) && Number.isSafeInteger(options.userId) && options.userId > 0
        && Number.isSafeInteger(orgId) && orgId > 0) {
        // Evaluate the original grant inside each search query, not when a shortcut was saved.
        where.push(`(COALESCE(pr.unit_id, p.unit_id) = ? OR EXISTS (
          SELECT 1 FROM internal_shares s
          WHERE s.project_id = pr.id AND s.organization_id = pr.organization_id AND s.organization_id = p.organization_id
            AND s.source_unit_id = pr.unit_id AND s.target_unit_id = ?
            AND (s.target_user_id IS NULL OR s.target_user_id = ?)
            AND s.share_type = 'album' AND s.mode IN ('read', 'collaborate')
            AND ${LIVE_RECIPIENT_GRANT}
        ))`);
        whereParams.push(unitId, options.userId);
      } else {
        const sharedIds = options.scope?.type === 'folder' && Array.isArray(options.projectIds) && Array.isArray(options.sharedProjectIds)
          ? [...new Set(options.sharedProjectIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0
            && options.projectIds.includes(id)))] : [];
        where.push(sharedIds.length ? '(COALESCE(pr.unit_id, p.unit_id) = ? OR p.project_id IN (?))' : 'COALESCE(pr.unit_id, p.unit_id) = ?');
        if (sharedIds.length) whereParams.push(sharedIds);
      }
    } else {
      where.push('COALESCE(pr.unit_id, p.unit_id) IS NULL');
    }
    if (!options.collegeAdmin) {
      where.push('(pr.restricted_to_user_id IS NULL OR pr.restricted_to_user_id = ?)');
      whereParams.push(options.userId);
    }
  }
  if (projectId) {
    where.push('p.project_id = ?');
    whereParams.push(projectId);
  }
  if (Array.isArray(options.projectIds)) {
    const ids = [...new Set(options.projectIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    where.push(ids.length ? 'p.project_id IN (?)' : '1 = 0');
    if (ids.length) whereParams.push(ids);
  }
  return { where, whereParams };
}

async function listVisibleSearchPhotos(db, ids, options, scope) {
  const { where, whereParams } = searchVisibility(options, scope);
  const [rows] = await db.query(
    `SELECT p.id, p.project_id AS projectId
       FROM photos p LEFT JOIN projects pr ON pr.id = p.project_id
      WHERE p.id IN (?) AND ${where.join(' AND ')}`, [ids, ...whereParams]);
  return rows;
}

module.exports = { searchVisibility, listVisibleSearchPhotos };
