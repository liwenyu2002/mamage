const { WorkspaceAccessError } = require('./workspace_access');
const { withReadableStationPhotos, stationPhotoPermissions } = require('./photo_station');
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
  return withReadableStationPhotos(pool, req, [...new Set(ids)], async (db, workspace, accessById) => {
    if (!accessById.size) return [];
    const rows = await listRecoveryPhotoDetails(db, [...accessById.keys()], workspace.orgId);
    const display = new Map();
    for (const photo of rows) {
      if (getMediaKind(photo) === 'video' || !(photo.url || photo.thumbUrl)) continue;
      const resolve = raw => raw ? buildMediaUrl(raw, { userId: workspace.userId, photoId: photo.id, workspaceId: workspace.unitId }) : null;
      const { canReadLocalDetails, canReadProject } = stationPhotoPermissions(accessById.get(Number(photo.id)), workspace);
      const { id, projectId, type, timelineSectionId, timelineSectionTime, captureTime, createdAt, updatedAt,
        description, tags, photographerId, photographerName } = photo;
      display.set(Number(id), { id, projectId, type, ...photoMediaFields(photo, resolve),
        ...(canReadProject ? { timelineSectionId, timelineSectionTime } : {}),
        ...(canReadLocalDetails ? { captureTime, createdAt, updatedAt, description, tags: readPhotoTags(tags, null),
          photographerId, photographerName } : {}) });
    }
    return ids.flatMap(id => display.has(id) ? [display.get(id)] : []);
  });
}

module.exports = { parseRecoveryIds, readRecoveryPhotos };
