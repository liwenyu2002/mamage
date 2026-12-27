const { realpath, stat } = require('node:fs/promises');
const { sep } = require('node:path');
const { withTransaction } = require('./db_transaction');
const { getMediaKind, mediaPath } = require('./editor_shared/mediaKind.mjs');
const { requirePhotosAccess, resolveWorkspace, WorkspaceAccessError } = require('./workspace_access');
const { parseRecordId } = require('./record_id');
const { listOriginalPhotoSources } = require('./queries/photos');
const { buildMediaUrl } = require('./media_access');
const { editableSourceUrl } = require('./photo_tone/artifacts.cjs');
const storage = require('./cos_storage');
const { localUploadPath, uploadRoot } = require('./photo_files');
const { verifiedPhotoRenditions, isPhotoStorageType } = require('./article_photo_pack');
const { mapConcurrent } = require('./editor_shared/mapConcurrent.mjs');

const MAX_SIZE_PROBES = 4;
const SIZE_PROBE_TIMEOUT_MS = 500;
const SIZE_BATCH_TIMEOUT_MS = 1200;
let activeSizeProbes = 0;

async function readStoredSize(key, signal) {
  const file = localUploadPath(key);
  if (file) {
    try {
      const resolved = await realpath(file);
      if (signal.aborted) return;
      const root = await realpath(uploadRoot);
      if (!signal.aborted && resolved.startsWith(root + sep)) {
        const info = await stat(resolved);
        if (info.isFile()) return info.size;
      }
    } catch { /* Local copies are optional. */ }
  }
  if (!signal.aborted && storage.isConfigured()) {
    const metadata = await storage.headObject(key, { signal });
    if (metadata && isPhotoStorageType(metadata.ContentType)) return metadata.ContentLength;
  }
}

async function probeSize(key, deadline) {
  const remaining = deadline - performance.now();
  if (remaining <= 0 || activeSizeProbes >= MAX_SIZE_PROBES) return;
  activeSizeProbes++;
  const controller = new AbortController();
  let timer;
  const expiry = new Promise(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve(); }, Math.min(remaining, SIZE_PROBE_TIMEOUT_MS));
  });
  // Hold the shared slot until the underlying operation actually settles.
  const read = readStoredSize(key, controller.signal).catch(() => undefined).finally(() => { activeSizeProbes--; });
  try {
    const bytes = await Promise.race([read, expiry]);
    if (Number.isSafeInteger(bytes) && bytes > 0) return bytes;
  } finally { clearTimeout(timer); }
}

async function addSizeHints(sources, renditions) {
  const keys = [...new Set([...renditions.values()].flatMap(({ original, display }) => [original, display]))];
  const deadline = performance.now() + SIZE_BATCH_TIMEOUT_MS;
  const sizes = new Map();
  await mapConcurrent(keys, MAX_SIZE_PROBES, async key => {
    const bytes = await probeSize(key, deadline);
    if (bytes !== undefined) sizes.set(key, bytes);
  });
  for (const [id, { original, display }] of renditions) {
    const source = sources.get(id);
    if (sizes.has(original)) source.originalBytes = sizes.get(original);
    if (sizes.has(display)) source.displayBytes = sizes.get(display);
  }
}

async function readPhotoDeliverySources(pool, req) {
  const values = req.body?.photoIds;
  if (!Array.isArray(values) || !values.length) throw new WorkspaceAccessError('INVALID_PHOTO_IDS', 400);
  if (values.length > 30) throw new WorkspaceAccessError('TOO_MANY_PHOTOS', 413);
  const ids = values.map(parseRecordId);
  if (ids.includes(null)) throw new WorkspaceAccessError('INVALID_PHOTO_IDS', 400);
  const uniqueIds = [...new Set(ids)];
  const includeSizes = req.body.includeSizes === true;

  const { sources, renditions } = await withTransaction(pool, async db => {
    const workspace = await resolveWorkspace(req, db);
    const requestedUnit = req.get('x-mamage-unit-id');
    if (requestedUnit && requestedUnit !== 'legacy' && parseRecordId(requestedUnit) !== workspace.unitId) {
      throw new WorkspaceAccessError('UNIT_FORBIDDEN');
    }
    const allowed = await requirePhotosAccess(req, uniqueIds, 'read', db);
    const units = includeSizes ? new Map(allowed.map(row => [Number(row.id), row.unit_id])) : null;
    const rows = await listOriginalPhotoSources(db, uniqueIds, workspace.orgId, { includeAdjustments: includeSizes });
    const byId = new Map(rows.map(row => [Number(row.id), row]));
    const sources = new Map();
    const renditions = new Map();
    for (const id of uniqueIds) {
      const row = byId.get(id);
      if (!row) throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
      if (getMediaKind(row) === 'video') throw new WorkspaceAccessError('PHOTOS_ONLY', 422);
      const key = storage.keyFromUrlOrPath(mediaPath(row.url));
      if (!key?.startsWith('uploads/') || !storage.isSafeKey(key)) {
        throw new WorkspaceAccessError('PHOTO_ORIGINAL_UNAVAILABLE', 409);
      }
      const signed = buildMediaUrl(row.url, { photoId: id, userId: workspace.userId, workspaceId: workspace.unitId, maxAgeSeconds: 300 });
      const source = new URL(editableSourceUrl(signed), 'http://localhost');
      sources.set(id, { id, url: source.pathname + source.search });
      if (includeSizes) {
        const variants = verifiedPhotoRenditions(row, units.get(id));
        // The signed display URL is based on the original source.
        if (variants.original) renditions.set(id, variants);
      }
    }
    return { sources, renditions };
  });
  if (renditions.size) await addSizeHints(sources, renditions);
  return ids.map(id => sources.get(id));
}

module.exports = { readPhotoDeliverySources };
