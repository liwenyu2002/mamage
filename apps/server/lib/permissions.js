const { pool } = require('../db');
const { bearerUserId } = require('./request_user');
const { findRequestUser } = require('./queries/users');
const { resolveWorkspace, sendWorkspaceError } = require('./workspace_access');
const { workspacePermission } = require('./access_policy');
const { getFacePermissions } = require('./face_access');

async function getRoleByUserId(userId) {
  const [rows] = await pool.query('SELECT role FROM users WHERE id = ? LIMIT 1', [userId]);
  if (!rows || rows.length === 0) return null;
  return rows[0].role;
}

async function hasPermissionForRole(role, permission) {
  const [rows] = await pool.query('SELECT 1 FROM role_permissions WHERE role = ? AND permission = ? LIMIT 1', [role, permission]);
  return rows && rows.length > 0;
}

async function hasPermissionForUserId(userId, permission) {
  const role = await getRoleByUserId(userId);
  if (!role) return false;
  return hasPermissionForRole(role, permission);
}

async function getPermissionsForRole(role) {
  if (!role) return [];
  const [rows] = await pool.query('SELECT permission FROM role_permissions WHERE role = ? ORDER BY permission', [role]);
  if (!rows) return [];
  return rows.map(r => r.permission);
}

async function getPermissionsForUserId(userId) {
  const role = await getRoleByUserId(userId);
  if (!role) return [];
  return getPermissionsForRole(role);
}

async function permissionUser(req) {
  if (req.user?.id) {
    const role = await getRoleByUserId(req.user.id);
    if (role) {
      req.user.role = role;
      return req.user;
    }
  } else {
    const id = bearerUserId(req);
    let user;
    try {
      user = await findRequestUser(pool, id);
    } catch (error) {
      if (error.code !== 'ER_BAD_FIELD_ERROR') throw error;
      const role = await getRoleByUserId(id);
      if (role) user = { id, role, organization_id: null };
    }
    if (user?.role) {
      req.user = user;
      return user;
    }
  }
  throw Object.assign(new Error('Invalid token (user not found)'), { status: 401 });
}

// Middleware factory: requirePermission('photos.delete')
function requirePermission(permission) {
  return async function (req, res, next) {
    try {
      const { id: userId, role } = await permissionUser(req);
      let ok = await hasPermissionForRole(role, permission);
      const scoped = ['projects.create', 'projects.update', 'projects.delete', 'upload.photo', 'photos.edit', 'photos.delete', 'ai.generate'];
      if (scoped.includes(permission) || permission.startsWith('users.') || permission.startsWith('faces.')) {
        const workspace = await resolveWorkspace(req);
        if (permission.startsWith('faces.')) {
          const faces = req.facePermissions || await getFacePermissions(workspace);
          ok = permission === 'faces.view' ? faces.search : faces.manage;
        } else ok = workspacePermission(workspace, permission, ok);
      }
      if (!ok) {
        console.warn('[permissions] forbidden', { userId, role, permission });
        return res.status(403).json({ error: 'forbidden' });
      }

      return next();
    } catch (err) {
      if (sendWorkspaceError(res, err)) return;
      if (err.status === 401) return res.status(401).json({ error: err.message });
      console.error('[permissions]', err && err.stack ? err.stack : err);
      return res.status(500).json({ error: 'server error' });
    }
  };
}

module.exports = {
  getRoleByUserId, hasPermissionForRole, hasPermissionForUserId, requirePermission,
  getPermissionsForRole, getPermissionsForUserId,
};
// Middleware: 只允许 admin 角色访问
function requireAdmin() {
  return async function (req, res, next) {
    try {
      const { role } = await permissionUser(req);
      if (role !== 'admin') return res.status(403).json({ error: 'forbidden' });
      return next();
    } catch (err) {
      if (err.status === 401) return res.status(401).json({ error: err.message });
      console.error('[permissions] requireAdmin error', err && err.stack ? err.stack : err);
      return res.status(500).json({ error: 'server error' });
    }
  };
}

module.exports.requireAdmin = requireAdmin;
