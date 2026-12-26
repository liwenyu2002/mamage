const express = require('express');
const { pool } = require('../db');
const { requirePermission } = require('../lib/permissions');
const { resolveWorkspace, sendWorkspaceError, WorkspaceAccessError } = require('../lib/workspace_access');
const { verifiedRenderOutputKey } = require('../lib/video_editor_storage');
const dao = require('../lib/queries/video_publications');
const { publicationId, publicationItem, validatePublicationUpdate, savePublication } = require('../lib/video_publications');

// Mount on the existing /api/video-projects router.
const router = express.Router();

async function publicationAccess(req) {
  const { orgId, unitId } = await resolveWorkspace(req);
  const exactUnit = unitId == null ? null : publicationId(unitId);
  if (unitId != null && !exactUnit) throw new WorkspaceAccessError('INVALID_UNIT', 400);
  return { userId: req.user.id, orgId: orgId ?? null, unitId: exactUnit };
}

function privatePublication(handler) {
  return async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      await handler(req, res);
    } catch (error) {
      if (sendWorkspaceError(res, error)) return;
      if (error.code === 'INVALID_VIDEO_PUBLICATION' || error.code === 'VIDEO_PUBLICATION_TOO_LARGE') {
        return res.status(error.status).json({ error: error.code });
      }
      throw error;
    }
  };
}

router.get('/:id/publications', requirePermission('ai.generate'), privatePublication(async (req, res) => {
  const projectId = publicationId(req.params.id);
  const rows = projectId && await dao.listProjectPublications(pool, { ...await publicationAccess(req), projectId });
  if (!rows) return res.status(404).json({ error: 'VIDEO_PROJECT_NOT_FOUND' });
  res.json({ items: rows.map(publicationItem) });
}));

router.put('/:id/publications/:platform', requirePermission('ai.generate'), privatePublication(async (req, res) => {
  const projectId = publicationId(req.params.id);
  if (!projectId) return res.status(404).json({ error: 'VIDEO_PROJECT_NOT_FOUND' });
  const access = await publicationAccess(req);
  const update = validatePublicationUpdate(req.params.platform, req.body);
  const result = await savePublication(pool, { ...access, projectId }, update);
  if (!result) return res.status(404).json({ error: 'VIDEO_PROJECT_NOT_FOUND' });
  const { conflict, item } = result;
  if (conflict) return res.status(409).json({ error: 'VIDEO_PUBLICATION_CHANGED', item });
  res.json({ item });
}));

router.get('/renders/:jobId/publications', requirePermission('ai.generate'), privatePublication(async (req, res) => {
  const jobId = publicationId(req.params.jobId);
  const access = await publicationAccess(req);
  const result = jobId && await dao.listRenderPublications(pool, { ...access, jobId });
  const render = result?.render;
  if (!render || !verifiedRenderOutputKey({ ...access, projectId: render.project_id, jobId },
    render.output_path?.trim() || render.output_url)) {
    return res.status(404).json({ error: 'VIDEO_RENDER_NOT_FOUND' });
  }
  res.json({ items: result.publications.map(publicationItem) });
}));

module.exports = router;
