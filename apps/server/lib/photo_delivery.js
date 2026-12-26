const { withTransaction } = require('./db_transaction');
const { getMediaKind, mediaPath } = require('./editor_shared/mediaKind.mjs');
const { requirePhotosAccess, resolveWorkspace, WorkspaceAccessError } = require('./workspace_access');
const { parseRecordId } = require('./record_id');
const { listOriginalPhotoSources } = require('./queries/photos');
const { buildMediaUrl } = require('./media_access');
const { editableSourceUrl } = require('./photo_tone/artifacts.cjs');
const { keyFromUrlOrPath, isSafeKey } = require('./cos_storage');

async function readPhotoDeliverySources(pool, req) {
  const values = req.body?.photoIds;
  if (!Array.isArray(values) || !values.length) throw new WorkspaceAccessError('INVALID_PHOTO_IDS', 400);
  if (values.length > 30) throw new WorkspaceAccessError('TOO_MANY_PHOTOS', 413);
  const ids = values.map(parseRecordId);
  if (ids.includes(null)) throw new WorkspaceAccessError('INVALID_PHOTO_IDS', 400);
  const uniqueIds = [...new Set(ids)];

  return withTransaction(pool, async db => {
    const workspace = await resolveWorkspace(req, db);
    const requestedUnit = req.get('x-mamage-unit-id');
    if (requestedUnit && requestedUnit !== 'legacy' && parseRecordId(requestedUnit) !== workspace.unitId) {
      throw new WorkspaceAccessError('UNIT_FORBIDDEN');
    }
    await requirePhotosAccess(req, uniqueIds, 'read', db);
    const rows = await listOriginalPhotoSources(db, uniqueIds, workspace.orgId);
    const byId = new Map(rows.map(row => [Number(row.id), row]));
    const urls = new Map();
    for (const id of uniqueIds) {
      const row = byId.get(id);
      if (!row) throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
      if (getMediaKind(row) === 'video') throw new WorkspaceAccessError('PHOTOS_ONLY', 422);
      const key = keyFromUrlOrPath(mediaPath(row.url));
      if (!key?.startsWith('uploads/') || !isSafeKey(key)) {
        throw new WorkspaceAccessError('PHOTO_ORIGINAL_UNAVAILABLE', 409);
      }
      const signed = buildMediaUrl(row.url, { photoId: id, userId: workspace.userId, workspaceId: workspace.unitId, maxAgeSeconds: 300 });
      const source = new URL(editableSourceUrl(signed), 'http://localhost');
      urls.set(id, source.pathname + source.search);
    }
    return ids.map(id => ({ id, url: urls.get(id) }));
  });
}

module.exports = { readPhotoDeliverySources };
