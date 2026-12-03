const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('../config/keys');
const { findRequestUser } = require('./queries/users');

function bearerUserId(req) {
  const match = String(req.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  if (!match) throw Object.assign(new Error('Missing Authorization Bearer token'), { status: 401 });
  try {
    const payload = jwt.verify(match[1], JWT_SECRET);
    if (payload?.id) return payload.id;
  } catch { /* Expired and invalid tokens receive the same response. */ }
  throw Object.assign(new Error('Invalid token'), { status: 401 });
}

async function populateReqUserFromAuthIfPresent(req) {
  if (req.user?.id != null) return;
  try {
    const id = bearerUserId(req);
    const user = await findRequestUser(require('../db').pool, id);
    if (user) req.user = { id: user.id, role: user.role || null, organization_id: user.organization_id == null ? null : Number(user.organization_id) };
  } catch { /* These routes also accept unauthenticated gallery views. */ }
}

module.exports = { bearerUserId, populateReqUserFromAuthIfPresent };
