function isDemoRequest(req) {
  const raw = req && req.query ? String(req.query.demo || '').trim().toLowerCase() : '';
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'y';
}

function getScopedOrgIdFromReq(req) {
  const authOrgId = req && req.user && req.user.organization_id !== undefined && req.user.organization_id !== null
    ? parseInt(req.user.organization_id, 10)
    : null;
  if (authOrgId !== null && Number.isFinite(authOrgId)) return authOrgId;
  if (!isDemoRequest(req)) return null;
  const demoOrgRaw = process.env.DEMO_ORGANIZATION_ID || process.env.PUBLIC_ORGANIZATION_ID || '';
  const demoOrgId = parseInt(String(demoOrgRaw).trim(), 10);
  if (!Number.isFinite(demoOrgId) || demoOrgId <= 0) return null;
  return demoOrgId;
}

module.exports = { isDemoRequest, getScopedOrgIdFromReq };
