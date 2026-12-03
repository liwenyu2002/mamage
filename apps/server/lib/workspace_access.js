const { LIVE_RECIPIENT_GRANT } = require('./queries/internal_shares');
const { pool } = require('../db');
const { unitRoleAllows, workspacePolicy } = require('./access_policy');

class WorkspaceAccessError extends Error {
  constructor(code, status = 403) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function positiveId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function photoDeleteScope(workspace) {
  return workspacePolicy(workspace).deleteScope;
}

function metadataEditScope(workspace) {
  return workspacePolicy(workspace).metadataScope;
}

function assertPhotoDeleteOwnership(workspace, photos) {
  const scope = photoDeleteScope(workspace);
  if (scope === 'none' || (scope === 'own'
    && photos.some(photo => positiveId(photo.photographer_id) !== workspace.userId))) {
    throw new WorkspaceAccessError('PHOTO_DELETE_FORBIDDEN');
  }
}

async function resolveWorkspace(req, db = pool) {
  if (req.workspace) return req.workspace;
  const userId = positiveId(req.user && req.user.id);
  const orgId = positiveId(req.user && req.user.organization_id);
  const userRole = req.user && req.user.role ? String(req.user.role) : null;
  if (!userId || !orgId) {
    req.workspace = { enabled: false, userId, orgId, userRole, unitId: null, role: null, collegeAdmin: false };
    return req.workspace;
  }

  const [units] = await db.query(
    'SELECT id FROM organization_units WHERE organization_id = ? LIMIT 1', [orgId]
  );
  const [userRows] = await db.query('SELECT active_unit_id, view_organization_photos FROM users WHERE id = ? AND organization_id = ? LIMIT 1', [userId, orgId]);
  if (!userRows.length) throw new WorkspaceAccessError('USER_NOT_FOUND', 401);
  const ownOnly = Number(userRows[0].view_organization_photos) !== 1;
  if (!units.length) {
    req.workspace = { enabled: false, userId, orgId, userRole, unitId: null, role: null, collegeAdmin: false,
      ownPhotosOnly: ownOnly && userRole !== 'superadmin' };
    return req.workspace;
  }
  if (process.env.ORGANIZATION_UNITS_ACTIVE !== '1') {
    throw new WorkspaceAccessError('WORKSPACE_CONFIGURATION_ERROR', 503);
  }

  const [adminRows] = await db.query(
    'SELECT 1 FROM organization_admin_grants WHERE organization_id = ? AND user_id = ? LIMIT 1',
    [orgId, userId]
  );
  const collegeAdmin = adminRows.length > 0;
  const ownPhotosOnly = ownOnly && !(collegeAdmin && userRole === 'superadmin');
  const rawHeader = req.get('x-mamage-unit-id');
  const explicitLegacy = rawHeader === 'legacy';
  const requestedId = rawHeader === undefined || rawHeader === null
    ? positiveId(userRows[0].active_unit_id)
    : positiveId(rawHeader);
  if (rawHeader && !explicitLegacy && !requestedId) {
    throw new WorkspaceAccessError('INVALID_UNIT', 400);
  }
  const unitId = explicitLegacy ? null : requestedId;
  let role = null;
  if (unitId) {
    const [rows] = await db.query(
      `SELECT m.role FROM organization_units ou
       LEFT JOIN organization_unit_memberships m
         ON m.unit_id = ou.id AND m.user_id = ? AND m.removed_at IS NULL
       WHERE ou.id = ? AND ou.organization_id = ? AND ou.archived_at IS NULL LIMIT 1`,
      [userId, unitId, orgId]
    );
    if (!rows.length || (!rows[0].role && !collegeAdmin)) {
      if (rawHeader) throw new WorkspaceAccessError('UNIT_FORBIDDEN');
      req.workspace = { enabled: true, userId, orgId, userRole, unitId: null, role: null, collegeAdmin, ownPhotosOnly };
      return req.workspace;
    }
    role = rows[0].role || null;
  }
  req.workspace = { enabled: true, userId, orgId, userRole, unitId, role, collegeAdmin, ownPhotosOnly };
  return req.workspace;
}

function projectListScope(workspace, alias = 'p') {
  if (!workspace.enabled) {
    return { sql: `${alias}.unit_id IS NULL`, params: [] };
  }
  if (!workspace.unitId) return { sql: `${alias}.unit_id IS NULL`, params: [] };
  if (workspace.collegeAdmin) return { sql: `${alias}.unit_id = ?`, params: [workspace.unitId] };
  return {
    sql: `${alias}.unit_id = ? AND (${alias}.restricted_to_user_id IS NULL OR ${alias}.restricted_to_user_id = ?)`,
    params: [workspace.unitId, workspace.userId],
  };
}

async function hasInternalShare(workspace, resource, action = 'read', db = pool) {
  if (!workspace.enabled || !workspace.unitId) return false;
  const projectId = positiveId(resource.id || resource.project_id);
  const photoId = positiveId(resource.photo_id);
  if (!projectId && !photoId) return false;
  const allowedModes = action === 'read' ? ['read', 'collaborate']
    : action === 'edit' || action === 'upload' ? ['collaborate'] : [];
  if (!allowedModes.length) return false;
  const [rows] = await db.query(
    `SELECT 1 FROM internal_shares s
     LEFT JOIN internal_share_items si ON si.share_id = s.id AND si.photo_id = ?
     WHERE s.organization_id = ? AND ${LIVE_RECIPIENT_GRANT}
       AND s.mode IN (?)
       AND s.target_unit_id = ? AND (s.target_user_id IS NULL OR s.target_user_id = ?)
       AND ((s.share_type = 'album' AND s.project_id = ?)
         OR (s.share_type = 'collection' AND si.photo_id IS NOT NULL))
     LIMIT 1`,
    [photoId || 0, workspace.orgId, allowedModes, workspace.unitId, workspace.userId, projectId || 0]
  );
  return rows.length > 0;
}

async function canAccessProject(workspace, project, action = 'read', db = pool) {
  if (!project || positiveId(project.organization_id) !== workspace.orgId) return false;
  if (action === 'metadata') {
    const scope = metadataEditScope(workspace);
    if (scope === 'none' || !await canAccessProject(workspace, project, 'read', db)) return false;
    if (scope === 'organization' || (scope === 'unit' && positiveId(project.unit_id) === workspace.unitId)
      || (scope === 'own' && positiveId(project.admin_id) === workspace.userId)) return true;
    return hasInternalShare(workspace, project, 'edit', db);
  }
  if (!workspace.enabled) return !positiveId(project.unit_id);
  if (positiveId(project.restricted_to_user_id) && !workspace.collegeAdmin
    && positiveId(project.restricted_to_user_id) !== workspace.userId) return false;
  const ownerUnitId = positiveId(project.unit_id);
  if (!ownerUnitId) return action === 'read' || workspace.collegeAdmin;
  if (workspace.collegeAdmin) return true;
  if (ownerUnitId === workspace.unitId && unitRoleAllows(workspace.role, action)) return true;
  return hasInternalShare(workspace, project, action, db);
}

async function requireProjectAccess(req, projectId, action = 'read', db = pool) {
  const workspace = await resolveWorkspace(req, db);
  const [rows] = await db.query(
    'SELECT id, organization_id, unit_id, restricted_to_user_id, admin_id FROM projects WHERE id = ? LIMIT 1', [projectId]
  );
  if (!rows.length || !await canAccessProject(workspace, rows[0], action, db)) {
    throw new WorkspaceAccessError('PROJECT_NOT_FOUND', 404);
  }
  return rows[0];
}

async function requirePhotoAccess(req, photoId, action = 'read', db = pool) {
  if (action === 'delete' || action === 'metadata') {
    const [photo] = await requirePhotosAccess(req, [photoId], action, db);
    return { ...photo, photo_id: photo.id };
  }
  const workspace = await resolveWorkspace(req, db);
  const [rows] = await db.query(
    `SELECT ph.id AS photo_id, ph.project_id, ph.organization_id, ph.photographer_id,
            COALESCE(p.unit_id, ph.unit_id) AS unit_id,
            p.restricted_to_user_id
     FROM photos ph LEFT JOIN projects p ON p.id = ph.project_id
     WHERE ph.id = ? LIMIT 1`, [photoId]
  );
  if (!rows.length || positiveId(rows[0].organization_id) !== workspace.orgId) {
    throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
  }
  const photo = rows[0];
  if (workspace.ownPhotosOnly && positiveId(photo.photographer_id) !== workspace.userId) {
    throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
  }
  if (!workspace.enabled) {
    if (positiveId(photo.unit_id)) throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
    return photo;
  }
  if (positiveId(photo.restricted_to_user_id) && !workspace.collegeAdmin
    && positiveId(photo.restricted_to_user_id) !== workspace.userId) {
    throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
  }
  const unitId = positiveId(photo.unit_id);
  if (!unitId && (action === 'read' || workspace.collegeAdmin)) return photo;
  if (workspace.collegeAdmin) return photo;
  if (unitId === workspace.unitId && unitRoleAllows(workspace.role, action)) return photo;
  if (await hasInternalShare(workspace, { id: photo.project_id, photo_id: photo.photo_id }, action, db)) return photo;
  throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
}

async function requirePhotosAccess(req, photoIds, action = 'read', db = pool) {
  const ids = Array.from(new Set((photoIds || []).map(positiveId).filter(Boolean)));
  if (!ids.length || ids.length > 2000) throw new WorkspaceAccessError('INVALID_PHOTO_IDS', 400);
  const workspace = await resolveWorkspace(req, db);
  const [rows] = await db.query(
    `SELECT ph.id, ph.project_id, ph.organization_id, ph.photographer_id,
            COALESCE(p.unit_id, ph.unit_id) AS unit_id,
            p.restricted_to_user_id
     FROM photos ph LEFT JOIN projects p ON p.id = ph.project_id
     WHERE ph.id IN (?)`, [ids]
  );
  if (rows.length !== ids.length || rows.some((row) => positiveId(row.organization_id) !== workspace.orgId)) {
    throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
  }
  if (workspace.ownPhotosOnly && rows.some(row => positiveId(row.photographer_id) !== workspace.userId)) {
    throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
  }
  if (action === 'metadata' && metadataEditScope(workspace) === 'none') throw new WorkspaceAccessError('PHOTO_EDIT_FORBIDDEN');
  if (!workspace.enabled) {
    if (rows.some(row => positiveId(row.unit_id))) throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
    if (action === 'delete') assertPhotoDeleteOwnership(workspace, rows);
    if (action === 'metadata') {
      const scope = metadataEditScope(workspace);
      if (scope === 'none' || (scope === 'own' && rows.some(row => positiveId(row.photographer_id) !== workspace.userId))) {
        throw new WorkspaceAccessError('PHOTO_EDIT_FORBIDDEN');
      }
    }
    return rows;
  }
  if (workspace.collegeAdmin) return rows;
  if (rows.some((row) => positiveId(row.restricted_to_user_id)
    && positiveId(row.restricted_to_user_id) !== workspace.userId)) {
    throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
  }
  const unowned = rows.filter((row) => {
    const unitId = positiveId(row.unit_id);
    if (!unitId) return action !== 'read';
    const allowed = action === 'delete' ? photoDeleteScope(workspace) !== 'none'
      : action === 'metadata' ? metadataEditScope(workspace) !== 'none' : unitRoleAllows(workspace.role, action);
    if (action === 'metadata' && metadataEditScope(workspace) === 'own'
      && positiveId(row.photographer_id) !== workspace.userId) return true;
    return unitId !== workspace.unitId || !allowed;
  });
  if (!unowned.length) {
    if (action === 'delete') assertPhotoDeleteOwnership(workspace, rows);
    return rows;
  }
  const allowedModes = action === 'read' ? ['read', 'collaborate']
    : ['edit', 'upload', 'metadata'].includes(action) ? ['collaborate'] : [];
  if (!allowedModes.length || !workspace.unitId) throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
  const [shares] = await db.query(
    `SELECT DISTINCT ph.id
     FROM photos ph
     JOIN internal_shares s ON s.organization_id = ph.organization_id
       AND ${LIVE_RECIPIENT_GRANT}
       AND s.mode IN (?) AND s.target_unit_id = ?
       AND (s.target_user_id IS NULL OR s.target_user_id = ?)
       AND ((s.share_type = 'album' AND s.project_id = ph.project_id)
         OR (s.share_type = 'collection' AND EXISTS
           (SELECT 1 FROM internal_share_items si WHERE si.share_id = s.id AND si.photo_id = ph.id)))
     WHERE ph.id IN (?)`,
    [allowedModes, workspace.unitId, workspace.userId, unowned.map((row) => row.id)]
  );
  const sharedIds = new Set(shares.map((row) => Number(row.id)));
  if (unowned.some((row) => !sharedIds.has(Number(row.id)))) {
    throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
  }
  return rows;
}

async function assertNoActiveCopySource(db, photoIds) {
  if (process.env.ORGANIZATION_UNITS_ACTIVE !== '1' || !photoIds.length) return;
  const [rows] = await db.query(
    `SELECT 1 FROM internal_share_items si
     JOIN organization_copy_jobs j ON j.share_id = si.share_id
     WHERE si.photo_id IN (?) AND j.status IN ('queued', 'copying') LIMIT 1`,
    [photoIds]
  );
  if (rows.length) throw new WorkspaceAccessError('COPY_IN_PROGRESS', 409);
}

function workspaceUnitScope(workspace) {
  if (!workspace.enabled) return { sql: '', params: [] };
  return workspace.unitId
    ? { sql: ' AND unit_id = ?', params: [workspace.unitId] }
    : { sql: ' AND unit_id IS NULL', params: [] };
}

function sendWorkspaceError(res, err) {
  if (!(err instanceof WorkspaceAccessError)) return false;
  res.status(err.status).json({ error: err.code });
  return true;
}

module.exports = {
  workspaceUnitScope,
  WorkspaceAccessError,
  positiveId,
  unitRoleAllows,
  photoDeleteScope,
  assertPhotoDeleteOwnership,
  metadataEditScope,
  hasInternalShare,
  resolveWorkspace,
  projectListScope,
  canAccessProject,
  requireProjectAccess,
  requirePhotoAccess,
  requirePhotosAccess,
  assertNoActiveCopySource,
  sendWorkspaceError,
};
