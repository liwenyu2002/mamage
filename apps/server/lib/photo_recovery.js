const { withTransaction } = require('./db_transaction');
const { resolveWorkspace, listReadablePhotos, WorkspaceAccessError } = require('./workspace_access');
const { parseRecordId } = require('./record_id');
const { listRecoveryPhotoDetails } = require('./queries/photo_recovery');
const { buildMediaUrl } = require('./media_access');
const { photoMediaFields } = require('./photo_response_fields');
const { readPhotoTags } = require('./photo_tags');
const { getMediaKind } = require('./editor_shared/mediaKind.mjs');

const MAX_RECOVERY_PHOTOS = 30;

function parseRecoveryIds(value) {
  if (typeof value !== 'string') throw new WorkspaceAccessError('INVALID_PHOTO_IDS', 400);
  const parts = value.split(',', MAX_RECOVERY_PHOTOS + 1);
  if (parts.length > MAX_RECOVERY_PHOTOS) throw new WorkspaceAccessError('TOO_MANY_PHOTOS', 413);
  const ids = parts.map(parseRecordId);
  if (ids.includes(null)) throw new WorkspaceAccessError('INVALID_PHOTO_IDS', 400);
  return ids;
}

async function readRecoveryPhotos(pool, req, ids) {
  return withTransaction(pool, async db => {
    const workspace = await resolveWorkspace(req, db);
    if (!workspace.orgId) return [];
    const rows = await listRecoveryPhotoDetails(db, [...new Set(ids)], workspace.orgId);
    const photos = rows.filter(row => getMediaKind(row) !== 'video' && (row.url || row.thumbUrl));
    const readable = await listReadablePhotos(req, photos.map(photo => photo.id), db);
    const allowed = new Set(readable.map(photo => Number(photo.id)));
    const display = new Map(photos.filter(photo => allowed.has(Number(photo.id))).map(photo => {
      const resolve = raw => raw ? buildMediaUrl(raw, { userId: req.user.id, photoId: photo.id, workspaceId: workspace.unitId }) : null;
      return [Number(photo.id), { ...photo, ...photoMediaFields(photo, resolve), tags: readPhotoTags(photo.tags, null) }];
    }));
    return ids.flatMap(id => display.has(id) ? [display.get(id)] : []);
  });
}

module.exports = { parseRecoveryIds, readRecoveryPhotos };
