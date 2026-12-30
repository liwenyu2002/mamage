const { withTransaction } = require('./db_transaction');
const { listReadablePhotos, resolveWorkspace, WorkspaceAccessError } = require('./workspace_access');
const { unitRoleAllows } = require('./access_policy');
const { listStationPhotoDetails } = require('./queries/photos');
const { parseRecordId } = require('./record_id');
const { readPhotoTags } = require('./photo_tags');
const { getMediaKind, isImageUrl, mediaFileExtension, mediaPath, videoFileSource } = require('./editor_shared/mediaKind.mjs');
const { keyFromUrlOrPath, isSafeKey } = require('./cos_storage');
const { buildMediaUrl } = require('./media_access');

const MAX_STATION_ITEMS = 200;
const MEDIA_TYPES = new Map(Object.entries({
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.gif': 'image/gif', '.avif': 'image/avif', '.heic': 'image/heic', '.heif': 'image/heif',
  '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.svg': 'image/svg+xml',
  '.apng': 'image/apng', '.jxl': 'image/jxl', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.ogg': 'video/ogg', '.ogv': 'video/ogg', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.mts': 'video/mp2t', '.m2ts': 'video/mp2t', '.3gp': 'video/3gpp',
}));

function stationPhotoPermissions(access, workspace) {
  const sourceUnit = parseRecordId(access.unit_id);
  const canReadLocalDetails = sourceUnit === workspace.unitId &&
    (!workspace.enabled || workspace.collegeAdmin || !sourceUnit || unitRoleAllows(workspace.role, 'read'));
  const canReadProject = !sourceUnit || canReadLocalDetails || workspace.collegeAdmin || access.hasAlbumShare;
  return { canReadLocalDetails, canReadProject };
}

function presentStationItem(row, access, workspace, maxAgeSeconds) {
  const id = Number(row.id);
  const resolve = raw => {
    const key = keyFromUrlOrPath(mediaPath(raw));
    if (!key?.startsWith('uploads/') || !isSafeKey(key)) return null;
    return buildMediaUrl(raw, { userId: workspace.userId, photoId: id, workspaceId: workspace.unitId, maxAgeSeconds });
  };
  const mediaType = getMediaKind(row);
  const isVideo = mediaType === 'video';
  const original = isVideo ? videoFileSource(row.url, row.playbackUrl)?.url : row.url;
  const playback = isVideo && row.playbackUrl && !isImageUrl(row.playbackUrl) ? row.playbackUrl : null;
  const thumbnail = row.thumbUrl || (isVideo && isImageUrl(row.url) ? row.url : null);
  const url = resolve(original);
  const thumbUrl = thumbnail === original ? url : resolve(thumbnail);
  const playbackUrl = playback === original ? url : resolve(playback);
  const mimeSource = url ? original : playbackUrl ? playback : !isVideo && thumbUrl ? thumbnail : null;
  const { canReadLocalDetails, canReadProject } = stationPhotoPermissions(access, workspace);

  return {
    id, url, thumbUrl, playbackUrl,
    projectId: row.projectId ?? null,
    projectTitle: canReadProject ? row.projectTitle ?? null : null,
    eventDate: canReadProject ? row.eventDate ?? null : null,
    originalFilename: canReadProject ? row.originalFilename ?? null : null,
    mediaType, mimeType: MEDIA_TYPES.get(mediaFileExtension(mimeSource)) || 'application/octet-stream',
    ...(canReadLocalDetails && row.photographerName ? { photographerName: row.photographerName } : {}),
    ...(canReadLocalDetails && !isVideo ? {
      description: row.description ?? null, tags: readPhotoTags(row.tags),
      descriptionSource: row.descriptionSource ?? null, tagsSource: row.tagsSource ?? null,
    } : {}),
  };
}

async function readStationItems(pool, req) {
  const values = req.body?.photoIds;
  if (!Array.isArray(values) || !values.length) throw new WorkspaceAccessError('INVALID_PHOTO_IDS', 400);
  if (values.length > MAX_STATION_ITEMS) throw new WorkspaceAccessError('TOO_MANY_PHOTOS', 413);
  if (values.some(id => !Number.isSafeInteger(id) || id < 1)) throw new WorkspaceAccessError('INVALID_PHOTO_IDS', 400);
  return readStationPhotos(pool, req, values, { maxAgeSeconds: req.body.projection === 'editor' ? null : 300 });
}

async function readStationPhotos(pool, req, ids, { maxAgeSeconds } = {}) {
  const ordered = [...new Set(ids)];
  const { rows, accessById, workspace } = await withReadableStationPhotos(pool, req, ordered, async (db, workspace, accessById) => {
    const rows = accessById.size ? await listStationPhotoDetails(db, [...accessById.keys()], workspace.orgId) : [];
    return { rows, accessById, workspace };
  });
  // Release the snapshot connection before signing a whole batch of media URLs.
  const byId = new Map(rows.map(row => [Number(row.id), row]));
  return ordered.flatMap(id => byId.has(id) ? [presentStationItem(byId.get(id), accessById.get(id), workspace, maxAgeSeconds)] : []);
}

function withReadableStationPhotos(pool, req, ids, read) {
  return withTransaction(pool, async db => {
    // Re-read membership and own-only in the same snapshot as the items.
    const accessRequest = { user: req.user, get: name => req.get(name) };
    const workspace = await resolveWorkspace(accessRequest, db);
    const requested = req.get('x-mamage-unit-id');
    const requestedUnit = parseRecordId(requested);
    const previous = req.workspace;
    if ((previous && (previous.unitId !== workspace.unitId || previous.userId !== workspace.userId ||
        previous.orgId !== workspace.orgId)) ||
        (requested != null && (requestedUnit !== workspace.unitId || (requestedUnit === null && requested !== 'legacy')))) {
      throw new WorkspaceAccessError('UNIT_FORBIDDEN');
    }
    const readable = await listReadablePhotos(accessRequest, ids, db, { includeAlbumShares: true });
    // The legacy reader skips the album restriction. Do not recover a private
    // album's historical metadata through the station when that flag is set.
    const visible = workspace.enabled ? readable : readable.filter(row => {
      const restricted = parseRecordId(row.restricted_to_user_id);
      return !restricted || restricted === workspace.userId;
    });
    const accessById = new Map(visible.map(row => [Number(row.id), row]));
    return read(db, workspace, accessById);
  });
}

module.exports = { readStationItems, readStationPhotos, withReadableStationPhotos, stationPhotoPermissions };
