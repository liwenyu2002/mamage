const router = require('express').Router();
const { pool } = require('../db');
const { readPhotoMediaInOrganization } = require('../lib/queries/photos');
const { requirePermission } = require('../lib/permissions');
const { parseRecordId } = require('../lib/record_id');
const { resolveWorkspace, requirePhotoAccess, requirePhotosAccess, WorkspaceAccessError, sendWorkspaceError } = require('../lib/workspace_access');
const { buildMediaUrl } = require('../lib/media_access');
const { editableSourceUrl } = require('../lib/photo_tone/artifacts.cjs');

router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.vary('Authorization');
  res.vary('x-mamage-unit-id');
  next();
});

function handler(fn) {
  return async (req, res) => {
    try { return await fn(req, res); }
    catch (error) {
      if (sendWorkspaceError(res, error)) return;
      console.error('[group_rescue] request failed:', error.code || error.message);
      return res.status(500).json({ error: 'Internal server error' });
    }
  };
}

function photoIds(values) {
  return Array.isArray(values) ? values.map(parseRecordId).filter(Boolean) : [];
}

router.post('/', requirePermission('photos.edit'), requirePermission('photos.view'), handler(async (req, res) => {
  const workspace = await resolveWorkspace(req);
  if (workspace.enabled || workspace.ownPhotosOnly) {
    return res.status(403).json({ error: 'GROUP_RESCUE_UNAVAILABLE_IN_WORKSPACE' });
  }
  const body = req.body || {};
  const basePhotoId = parseRecordId(body.basePhotoId);
  const referencePhotoIds = photoIds(body.referencePhotoIds);
  const legacyIds = photoIds(body.photoIds);
  let params;
  if (basePhotoId) {
    if (referencePhotoIds.length > 4) return res.status(413).json({ error: 'TOO_MANY_REFERENCES', maxReferences: 4 });
    await requirePhotosAccess(req, [basePhotoId, ...referencePhotoIds], 'read');
    params = { basePhotoId, referencePhotoIds };
  } else if (legacyIds.length >= 2) {
    if (legacyIds.length > 5) return res.status(413).json({ error: 'TOO_MANY_PHOTOS', maxPhotoIds: 5 });
    await requirePhotosAccess(req, legacyIds, 'read');
    params = { photoIds: legacyIds };
  } else {
    return res.status(400).json({ error: 'NEED_BASE_PHOTO' });
  }
  const jobId = require('../lib/group_rescue').startJob(params, workspace.orgId, workspace.userId);
  return res.json({ ok: true, jobId });
}));

function photoPreview(photo, workspace, url = photo.url || photo.thumb_url) {
  return {
    photoId: photo.id,
    title: photo.title,
    originalUrl: editableSourceUrl(buildMediaUrl(url, { photoId: photo.id, userId: workspace.userId, workspaceId: workspace.unitId })),
  };
}

async function sourcePreview(req, source, workspace, mediaIdentity) {
  try { await requirePhotoAccess(req, source.photoId, 'read'); }
  catch (error) {
    if (error instanceof WorkspaceAccessError && [403, 404].includes(error.status)) return null;
    throw error;
  }
  const photo = await readPhotoMediaInOrganization(pool, source.photoId, workspace.orgId);
  if (!photo) return null;
  const url = [photo.url, photo.thumb_url].find(path => path && mediaIdentity(path) === source.mediaKey);
  return url ? { ...photoPreview(photo, workspace, url), thumbnailOnly: url !== photo.url } : null;
}

router.get('/results/:resultPhotoId', requirePermission('photos.edit'), requirePermission('photos.view'), handler(async (req, res) => {
  const resultPhotoId = parseRecordId(req.params.resultPhotoId);
  if (!resultPhotoId) return res.status(400).json({ error: 'INVALID_PHOTO_ID' });
  const workspace = await resolveWorkspace(req);
  // The result inherits the base photographer, so its creator may have read access only.
  await requirePhotoAccess(req, resultPhotoId, 'read');
  const photo = await readPhotoMediaInOrganization(pool, resultPhotoId, workspace.orgId);
  const { getResultReceipt, mediaIdentity } = require('../lib/group_rescue');
  const receipt = photo && await getResultReceipt(photo);
  if (!receipt) return res.status(404).json({ error: 'GROUP_RESCUE_RESULT_NOT_FOUND' });

  const [base, references] = await Promise.all([
    sourcePreview(req, receipt.base, workspace, mediaIdentity),
    Promise.all(receipt.references.map(async ref => {
      const preview = await sourcePreview(req, ref, workspace, mediaIdentity);
      return preview && { ...preview, source: ref.source, replacedCount: ref.replacedCount };
    })),
  ]);
  return res.json({
    result: {
      ...photoPreview(photo, workspace),
      thumbUrl: buildMediaUrl(photo.thumb_url, { photoId: photo.id, userId: workspace.userId, workspaceId: workspace.unitId }),
      replacedCount: receipt.references.reduce((total, ref) => total + ref.replacedCount, 0),
    },
    base,
    references: references.filter(Boolean),
    sourcesUnavailable: !base || references.some(ref => !ref),
  });
}));

router.get('/:jobId', requirePermission('photos.edit'), requirePermission('photos.view'), handler(async (req, res) => {
  const workspace = await resolveWorkspace(req);
  if (workspace.ownPhotosOnly) return res.status(403).json({ error: 'GROUP_RESCUE_UNAVAILABLE_IN_WORKSPACE' });
  const job = require('../lib/group_rescue').getJob(req.params.jobId, workspace.orgId, workspace.userId);
  if (!job) return res.status(404).json({ error: 'JOB_NOT_FOUND' });
  return res.json(job);
}));

module.exports = router;
