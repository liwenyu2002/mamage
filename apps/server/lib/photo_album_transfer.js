const { getMediaKind, mediaPath } = require('./editor_shared/mediaKind.mjs');
const { createHash, randomUUID } = require('node:crypto');
const { pool } = require('../db');
const storage = require('./cos_storage');
const { unitIdFromKey } = require('./media_access');
const { getBakedEdit } = require('./photo_tone/artifacts.cjs');
const { workspacePolicy } = require('./access_policy');
const { json } = require('./album_desktop');
const { parseProjectPhotoIds, updateProjectPhotoIds } = require('./queries/photos');
const { MEDIA_FIELDS, sameMediaFiles, copiedAdjustments, planCopiedRender, copyPhotoAnalysis, startLegacyAnalysis } = require('./photo_copy_metadata');
const { captureTransferObservations, restoreTransferObservations } = require('./photo_person_observations');
const dao = require('./queries/photo_album_transfer');
const { parseRecordId } = require('./record_id');
const { WorkspaceAccessError, resolveWorkspace, projectListScope, requirePhotosAccess, listCopyablePhotos,
  assertPhotoDeleteOwnership, assertNoActiveCopySource } = require('./workspace_access');

const { ALBUM_TRANSFER_LIMIT } = require('./editor_shared/albumTransferBatch.mjs');
const PHOTO_TYPES = new Set(['normal', 'cover', 'photo', 'image']);
const denied = (code, status) => new WorkspaceAccessError(code, status);

function normalizeTransfer(body) {
  const { photoIds, targetProjectId, mode } = body || {};
  const targetId = parseRecordId(targetProjectId);
  if (!targetId || !['copy', 'move'].includes(mode)) {
    throw denied('INVALID_ALBUM_TRANSFER', 400);
  }
  return { ids: normalizeIds(photoIds), targetId, mode };
}

function normalizeIds(values) {
  if (!Array.isArray(values) || !values.length) throw denied('INVALID_PHOTO_IDS', 400);
  if (values.length > ALBUM_TRANSFER_LIMIT) throw denied('ALBUM_TRANSFER_LIMIT', 413);
  const ids = values.map(parseRecordId);
  if (ids.some(value => !value)) throw denied('INVALID_PHOTO_IDS', 400);
  return [...new Set(ids)];
}

async function writableAlbums(req, db = pool, targetId) {
  const workspace = await resolveWorkspace(req, db);
  if (!workspacePolicy(workspace).canUpload) throw denied('ALBUM_TRANSFER_FORBIDDEN', 403);
  const albums = await dao.listTransferAlbums(db, { workspace, local: projectListScope(workspace), targetId });
  return { workspace, albums };
}

async function getTarget(req, db, targetId) {
  const { albums, workspace } = await writableAlbums(req, db, targetId);
  if (!albums.length) throw denied('ALBUM_TRANSFER_TARGET_UNAVAILABLE', 404);
  return { target: albums[0], workspace };
}

async function checkSources(req, db, ids, workspace, target, mode) {
  const sources = await requirePhotosAccess(req, ids, 'read', db);
  if (sources.some(photo => Number(photo.project_id) === target.id)) throw denied('ALBUM_TRANSFER_SAME_ALBUM', 400);
  const outsideWorkspace = sources.filter(photo => (photo.unit_id || null) !== (workspace.unitId || null));
  if (mode === 'move') {
    // A collaborative grant permits adding to that album, not removing photos from it.
    if (outsideWorkspace.length || sources.some(photo => !photo.project_id)) throw denied('ALBUM_TRANSFER_MOVE_FORBIDDEN', 403);
    assertPhotoDeleteOwnership(workspace, sources);
    const crossUnit = sources.filter(photo => (photo.unit_id || null) !== (target.unitId || null)).map(photo => photo.id);
    if (crossUnit.length) {
      await assertNoActiveCopySource(db, crossUnit);
      if (await dao.hasLiveSelectionShare(db, crossUnit, workspace.orgId)) throw denied('ALBUM_TRANSFER_PHOTO_SHARED', 409);
    }
  } else if (outsideWorkspace.length && !workspace.collegeAdmin) {
    // A view-only department share is not a grant to create permanent library copies.
    await requirePhotosAccess(req, outsideWorkspace.map(photo => photo.id), 'upload', db);
  }
}

async function copyMedia(copies, created) {
  // Wait for all in-flight copies before cleaning up any partial batch.
  for (let index = 0; index < copies.length; index += 8) {
    const results = await Promise.allSettled(copies.slice(index, index + 8).map(async ({ source, key }) => {
      created.add(key);
      await storage.copyObject(source, key);
    }));
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.some(result => storage.copySourceChanged(result.reason))) throw denied('ALBUM_TRANSFER_SOURCE_CHANGED', 409);
    if (failures.length) throw denied('ALBUM_TRANSFER_STORAGE_ERROR', 502);
  }
}

function planMedia(rows, target, mode) {
  const batch = randomUUID();
  const prefix = target.unitId ? `uploads/units/${target.unitId}/album-transfers/${batch}` : `uploads/album-transfers/${batch}`;
  const copies = [];
  const mediaById = new Map(rows.map(photo => {
    const media = {};
    const copied = new Map();
    for (const field of MEDIA_FIELDS) {
      media[field] = photo[field] || null;
      if (!photo[field]) continue;
      const sourcePath = mediaPath(photo[field]);
      const source = storage.keyFromUrlOrPath(sourcePath);
      const sourceUnit = unitIdFromKey(source || '');
      if (mode === 'move' && (!sourceUnit || sourceUnit === target.unitId)) continue;
      if (!source?.startsWith('uploads/') || !storage.isSafeKey(source)
        || (sourceUnit && sourceUnit !== photo.unit_id)) throw denied('ALBUM_TRANSFER_SOURCE_UNAVAILABLE', 422);
      let key = copied.get(source);
      if (!key) {
        key = `${prefix}/${photo.id}/${field}${storage.extFromFilenameOrMime(source, null, '.bin')}`;
        copied.set(source, key);
        copies.push({ source: sourcePath, key });
      }
      media[field] = `/${key}`;
    }
    return [photo.id, media];
  }));
  return { mediaById, copies };
}

function transferAttribution(photo, target, mode) {
  if (photo.unit_id === target.unitId) return null;
  const original = json(photo.source_attribution, null);
  const prior = original && typeof original === 'object' && !Array.isArray(original)
    ? original : original == null ? {} : { previousAttribution: original };
  const imported = prior.type === 'external_import';
  const at = new Date().toISOString();
  return JSON.stringify({ ...prior,
    // External providers use sourcePhotoId for their own ID. Keep gallery IDs distinct.
    ...(imported ? { localSourcePhotoId: prior.localSourcePhotoId ?? photo.id } : { sourcePhotoId: prior.sourcePhotoId ?? photo.id }),
    sourceOrganizationId: prior.sourceOrganizationId ?? photo.organization_id,
    sourceUnitId: Object.hasOwn(prior, 'sourceUnitId') ? prior.sourceUnitId : photo.unit_id,
    sourceProjectId: Object.hasOwn(prior, 'sourceUnitId') ? prior.sourceProjectId ?? null : photo.project_id,
    sourcePhotoUuid: prior.sourcePhotoUuid ?? photo.uuid,
    ...(mode === 'copy' ? { copiedAt: prior.copiedAt || at } : { movedAt: at }),
  });
}

function snapshotStillCurrent(before, after) {
  return before.id === after.id && before.project_id === after.project_id && before.unit_id === after.unit_id
    && before.type === after.type && sameMediaFiles(before, after)
    && JSON.stringify(before.adjustments ?? null) === JSON.stringify(after.adjustments ?? null);
}

async function cleanup(keys) {
  if (!keys.size) return;
  try {
    const result = await storage.deleteObjects([...keys]);
    if (result?.errors?.length || result?.skipped?.length) console.error('[album-transfer] object cleanup incomplete');
  } catch (error) {
    console.error('[album-transfer] object cleanup failed:', error.message);
  }
}

async function transferPhotos(req) {
  const input = normalizeTransfer(req.body);
  const destination = await getTarget(req, pool, input.targetId);
  const requestId = req.body.clientRequestId;
  if (requestId == null) return performTransfer(req, input, destination);
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(requestId)) {
    throw denied('INVALID_ALBUM_TRANSFER', 400);
  }
  const { orgId, unitId } = destination.workspace;
  const hash = createHash('sha256').update(JSON.stringify([orgId, unitId, input.targetId, input.mode, input.ids])).digest('hex');
  const receipt = { userId: req.user.id, requestId, hash };
  const readCompleted = async () => {
    const row = await dao.findReceipt(pool, receipt.userId, requestId);
    if (!row) return null;
    if (row.request_hash !== hash) throw denied('ALBUM_TRANSFER_REQUEST_CONFLICT', 409);
    const photoIds = json(row.result_photo_ids, []);
    await requirePhotosAccess(req, photoIds, 'read');
    return { mode: input.mode, photoIds, targetProjectId: input.targetId };
  };
  const previous = await readCompleted();
  if (previous) return previous;
  try {
    return await performTransfer(req, input, destination, receipt);
  } catch (error) {
    // Another request may have committed while this one was staging files or waiting on the source row.
    const completed = await readCompleted();
    if (completed) return completed;
    throw error;
  }
}

async function performTransfer(req, { ids, targetId, mode }, { target, workspace }, receipt) {
  await checkSources(req, pool, ids, workspace, target, mode);
  const before = await dao.loadPhotos(pool, ids);
  if (before.length !== ids.length || before.some(photo => Number(photo.organization_id) !== workspace.orgId)) {
    throw denied('PHOTO_NOT_FOUND', 404);
  }
  if (before.some(photo => !PHOTO_TYPES.has(photo.type) || getMediaKind(photo) === 'video')) throw denied('ALBUM_TRANSFER_PHOTOS_ONLY', 400);
  const { mediaById, copies } = planMedia(before, target, mode);
  const created = new Set();
  let commitAttempted = false;
  try {
    await copyMedia(copies, created);
    const conn = await pool.getConnection();
    try {
      await dao.useCurrentPermissionReads(conn);
      await conn.beginTransaction();
      const rows = await dao.loadPhotos(conn, ids, true);
      if (rows.length !== before.length || !rows.every((photo, index) => snapshotStillCurrent(before[index], photo))) {
        throw denied('ALBUM_TRANSFER_SOURCE_CHANGED', 409);
      }
      const sources = [...new Set(rows.map(photo => photo.project_id).filter(Boolean))];
      const albums = await dao.lockAlbums(conn, mode === 'move' ? [...sources, targetId] : [targetId]);
      const currentReq = { user: req.user, get: name => name === 'x-mamage-unit-id' ? (workspace.unitId || 'legacy') : req.get(name) };
      const current = await getTarget(currentReq, conn, targetId);
      if (current.target.unitId !== target.unitId) throw denied('ALBUM_TRANSFER_TARGET_UNAVAILABLE', 404);
      await checkSources(currentReq, conn, ids, current.workspace, current.target, mode);

      const observations = mode === 'move' ? await captureTransferObservations(conn, ids) : [];
      let legacyJobs = [];
      const transferred = new Map();
      const bakedCopies = [];
      for (const photo of rows) {
        const media = mediaById.get(photo.id);
        const attribution = transferAttribution(photo, target, mode);
        if (mode === 'move') {
          await dao.movePhoto(conn, photo.id, target, media, attribution);
          transferred.set(photo.id, photo.id);
        } else {
          const baked = getBakedEdit(photo);
          const adjustments = copiedAdjustments(photo);
          const newId = await dao.copyPhoto(conn, photo, target, media, adjustments ? JSON.stringify(adjustments) : null, attribution);
          transferred.set(photo.id, newId);
          if (baked) {
            const edit = planCopiedRender(photo, newId);
            bakedCopies.push({ source: baked.url, key: edit.url }, { source: baked.thumbUrl, key: edit.thumbUrl });
            await dao.saveCopiedEdits(conn, newId, JSON.stringify({ ...adjustments, baked: edit }));
          }
        }
      }
      await copyMedia(bakedCopies, created);
      if (bakedCopies.length) {
        const freshReq = { user: currentReq.user, get: currentReq.get };
        const fresh = await getTarget(freshReq, conn, targetId);
        await checkSources(freshReq, conn, ids, fresh.workspace, fresh.target, mode);
      }
      const photoIds = ids.map(photoId => transferred.get(photoId));
      if (mode === 'move') {
        await dao.movePhotoFaces(conn, ids, targetId);
        await restoreTransferObservations(conn, observations, transferred);
      } else {
        legacyJobs = await copyPhotoAnalysis(conn, rows.map(source => ({
          source, photoId: transferred.get(source.id), media: mediaById.get(source.id),
        })), targetId, workspace.orgId, rows);
      }
      for (const album of albums) {
        const previous = parseProjectPhotoIds(album.photo_ids);
        const next = album.id === targetId ? [...new Set([...previous, ...photoIds])]
          : previous.filter(photoId => !transferred.has(photoId));
        await updateProjectPhotoIds(conn, album.id, next);
      }
      if (receipt) await dao.saveReceipt(conn, receipt, photoIds);
      // After a commit starts, an ambiguous connection failure must not delete referenced copies.
      commitAttempted = true;
      await conn.commit();
      startLegacyAnalysis(legacyJobs);
      return { mode, photoIds, targetProjectId: targetId };
    } catch (error) {
      await conn.rollback().catch(() => {});
      throw error;
    } finally { conn.release(); }
  } catch (error) {
    if (!commitAttempted) await cleanup(created);
    throw error;
  }
}

async function listPhotoTransferTargets(req) {
  const { albums, workspace } = await writableAlbums(req);
  const rawIds = req.query.photoIds;
  if (rawIds != null && typeof rawIds !== 'string') throw denied('INVALID_PHOTO_IDS', 400);
  const ids = rawIds ? normalizeIds(rawIds.split(',')) : [];
  const preview = req.query.sourceAvailability === '1';
  const listSources = preview ? listCopyablePhotos : requirePhotosAccess;
  const sources = ids.length ? await listSources(req, ids) : [];
  const sourceAlbumIds = new Set(sources.map(photo => Number(photo.project_id)));
  const available = new Set(sources.map(photo => Number(photo.id)));
  return {
    maxPhotos: ALBUM_TRANSFER_LIMIT,
    ...(preview && { availablePhotoIds: ids.filter(id => available.has(id)) }),
    albums: (ids.length && !sources.length ? [] : albums).filter(album => !sourceAlbumIds.has(album.id))
      .map(album => ({ ...album, shared: Boolean(album.unitId && album.unitId !== workspace.unitId) })),
  };
}

module.exports = { listPhotoTransferTargets, transferPhotos };
