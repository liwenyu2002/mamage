const { realpath, stat } = require('node:fs/promises');
const { sep } = require('node:path');
const { withTransaction } = require('./db_transaction');
const { getMediaKind, mediaPath } = require('./editor_shared/mediaKind.mjs');
const { requirePhotosAccess, resolveWorkspace, WorkspaceAccessError } = require('./workspace_access');
const { parseRecordId } = require('./record_id');
const { listOriginalPhotoSources } = require('./queries/photos');
const { buildMediaUrl, currentMediaUser } = require('./media_access');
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
  // The signed image proxy reads COS whenever it is configured. A local
  // replica can have different bytes for the same key.
  if (storage.isConfigured()) {
    const metadata = await storage.headObject(key, { signal });
    if (metadata && isPhotoStorageType(metadata.ContentType)) return metadata.ContentLength;
    return;
  }

  const file = localUploadPath(key);
  if (!file) return;
  const resolved = await realpath(file);
  if (signal.aborted) return;
  const root = await realpath(uploadRoot);
  if (!signal.aborted && resolved.startsWith(root + sep)) {
    const info = await stat(resolved);
    if (info.isFile()) return info.size;
  }
}

async function probeSize(key, deadline, signal) {
  const remaining = deadline - performance.now();
  if (signal?.aborted || remaining <= 0 || activeSizeProbes >= MAX_SIZE_PROBES) return;
  activeSizeProbes++;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  const stopped = new Promise(resolve => controller.signal.addEventListener('abort', () => resolve(), { once: true }));
  const timer = setTimeout(cancel, Math.min(remaining, SIZE_PROBE_TIMEOUT_MS));
  // Keep the slot reserved until the underlying operation actually settles.
  const read = readStoredSize(key, controller.signal).catch(() => undefined).finally(() => { activeSizeProbes--; });
  try {
    const bytes = await Promise.race([read, stopped]);
    if (!controller.signal.aborted && Number.isSafeInteger(bytes) && bytes > 0) return bytes;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

async function probeSizes(renditions, signal) {
  const keys = [...new Set([...renditions.values()].flatMap(({ original, display }) => [original, display]))];
  const deadline = performance.now() + SIZE_BATCH_TIMEOUT_MS;
  const sizes = new Map();
  await mapConcurrent(keys, MAX_SIZE_PROBES, async key => {
    const bytes = await probeSize(key, deadline, signal);
    if (bytes !== undefined) sizes.set(key, bytes);
  });
  return sizes;
}

async function readSources(db, req, ids, includeSizes) {
  const workspace = await resolveWorkspace(req, db);
  const requestedUnit = req.get('x-mamage-unit-id');
  if (requestedUnit && requestedUnit !== 'legacy' && parseRecordId(requestedUnit) !== workspace.unitId) {
    throw new WorkspaceAccessError('UNIT_FORBIDDEN');
  }
  const allowed = await requirePhotosAccess(req, ids, 'read', db);
  const units = includeSizes ? new Map(allowed.map(row => [Number(row.id), row.unit_id])) : null;
  const rows = await listOriginalPhotoSources(db, ids, workspace.orgId, { includeAdjustments: includeSizes });
  const byId = new Map(rows.map(row => [Number(row.id), row]));
  const sources = new Map();
  const renditions = new Map();
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
    if (getMediaKind(row) === 'video') throw new WorkspaceAccessError('PHOTOS_ONLY', 422);
    const key = storage.keyFromUrlOrPath(mediaPath(row.url));
    if (!key?.startsWith('uploads/') || !storage.isSafeKey(key)) {
      throw new WorkspaceAccessError('PHOTO_ORIGINAL_UNAVAILABLE', 409);
    }
    sources.set(id, { id, url: row.url });
    if (includeSizes) {
      const variants = verifiedPhotoRenditions(row, units.get(id));
      // The signed display URL is based on the original source.
      if (variants.original) renditions.set(id, variants);
    }
  }
  return { sources, renditions, workspace };
}

function signedItems(ids, snapshot, previous, sizes) {
  const { sources, renditions, workspace } = snapshot;
  for (const item of sources.values()) {
    const { id } = item;
    const signed = buildMediaUrl(item.url, {
      photoId: id, userId: workspace.userId, workspaceId: workspace.unitId, maxAgeSeconds: 300,
    });
    const source = new URL(editableSourceUrl(signed), 'http://localhost');
    item.url = source.pathname + source.search;
    const current = renditions.get(id), measured = previous?.get(id);
    if (current && measured) {
      if (current.original === measured.original && sizes.has(current.original)) item.originalBytes = sizes.get(current.original);
      if (current.display === measured.display && sizes.has(current.display)) item.displayBytes = sizes.get(current.display);
    }
  }
  return ids.map(id => sources.get(id));
}

async function readPhotoDeliverySources(pool, req, signal) {
  const values = req.body?.photoIds;
  if (!Array.isArray(values) || !values.length) throw new WorkspaceAccessError('INVALID_PHOTO_IDS', 400);
  if (values.length > 30) throw new WorkspaceAccessError('TOO_MANY_PHOTOS', 413);
  const ids = values.map(parseRecordId);
  if (ids.includes(null)) throw new WorkspaceAccessError('INVALID_PHOTO_IDS', 400);
  const uniqueIds = [...new Set(ids)];
  const includeSizes = req.body.includeSizes === true;
  const issuedAt = Date.now();

  const initial = await withTransaction(pool, db => readSources(db, req, uniqueIds, includeSizes));
  signal?.throwIfAborted();
  if (!initial.renditions.size) return signedItems(ids, initial);

  // The first transaction has released its connection before any storage I/O.
  const sizes = await probeSizes(initial.renditions, signal);
  signal?.throwIfAborted();
  const current = await withTransaction(pool, async db => {
    const { userId, orgId, unitId } = initial.workspace;
    const user = await currentMediaUser(userId, issuedAt, db, 'photos.view');
    if (!user || Number(user.organization_id) !== orgId) throw new WorkspaceAccessError('PHOTO_DELIVERY_FORBIDDEN');
    const access = { user, get: name => name === 'x-mamage-unit-id' ? String(unitId ?? 'legacy') : req.get(name) };
    return readSources(db, access, uniqueIds, true);
  });
  signal?.throwIfAborted();
  return signedItems(ids, current, initial.renditions, sizes);
}

module.exports = { readPhotoDeliverySources };
