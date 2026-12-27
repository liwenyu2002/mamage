const express = require('express');
const { pool } = require('../db');
const { withTransaction } = require('../lib/db_transaction');
const { requirePermission } = require('../lib/permissions');
const { resolveWorkspace, sendWorkspaceError } = require('../lib/workspace_access');
const { scopeFor } = require('../lib/wechat_monitor_store');
const { id } = require('../lib/activity_values');
const { resolveEdition } = require('../lib/activity_archive_storage');
const activities = require('../lib/activity_assets');
const writing = require('../lib/activity_writing');
const { forPerson } = require('../lib/activity_person');
const { insertAccessAudit } = require('../lib/queries/faces');
const { createArticlePhotoLookup, matchArticlePhotos } = require('../lib/activity_article_photos');
const { preparedStore } = require('../lib/activity_photo_lookup');
const { currentMediaUser } = require('../lib/media_access');
const { forReader } = require('../lib/activity_article_content');
const { workspacePermission } = require('../lib/access_policy');
const { archiveImageResult, captureArchiveImages } = require('../lib/activity_article_images');
const { archivedImage, archiveApprovalId } = require('../lib/queries/activity_assets');
const { archiveLinked } = require('../lib/activity_article_archive');
const { hash, invalid } = require('../lib/wechat_monitor_content');
const { createRelatedAlbums } = require('../lib/activity_related_albums');
const { configuredFeeds } = require('../lib/activity_intel_config');
const { configuredReports } = require('../lib/activity_reports');
const { configuredReviewScopes } = require('../lib/activity_web_config');

function createRouter(dependencies = {}) {
  const db = dependencies.pool || pool;
  const feeds = dependencies.intelFeeds || configuredFeeds();
  const reports = dependencies.reports || configuredReports();
  const webScopes = dependencies.webScopes || configuredReviewScopes();
  const capture = dependencies.captureArchiveImages || captureArchiveImages;
  const resolveActivityWorkspace = dependencies.resolveWorkspace || resolveWorkspace;
  const readMatchingUser = dependencies.currentMediaUser || currentMediaUser;
  const readArchived = (scope, url, signal, assetId) => archivedImage(db, scope, assetId, hash(url), signal);
  const matcher = dependencies.matchArticlePhotos || matchArticlePhotos;
  const lookupArticlePhotos = createArticlePhotoLookup({ db, matcher, prepared: preparedStore(db) });
  const related = createRelatedAlbums({ pool: db, readImage: readArchived, match: dependencies.matchRelatedPhotos });
  const router = express.Router();
  router.use(dependencies.requirePermission || requirePermission('ai.generate'));
  router.use(async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const workspace = await resolveActivityWorkspace(req, db);
      const scope = scopeFor(workspace);
      req.activity = { workspace, scope, reports: reports.get(scope), web: webScopes.get(scope),
        intelKeys: [...(feeds.get(scope)?.keys() || [])].sort() };
      next();
    } catch (error) { next(error); }
  });

  // Keep the access checks and the data they authorize in the same snapshot.
  const run = (fn, status = 200, captureImages = false, finish = null) => async (req, res, next) => {
    try {
      const result = await withTransaction(db, conn => fn(conn, req.activity, req.params, req.body || {}, req.query));
      if (!captureImages) return res.status(status).json(finish ? await finish(req.activity.scope, result) : result);
      const { archiveCapture, ...response } = result;
      if (archiveCapture) {
        response.eventId = archiveCapture.eventId;
        const scope = req.activity.scope;
        try {
          response.images = await capture(db, scope, archiveCapture, async conn => {
            try {
              // Resolve again without the request's cached workspace after the public reads.
              const workspace = await resolveActivityWorkspace({ user: req.user, get: req.get.bind(req) }, conn);
              if (scopeFor(workspace) !== scope || !workspacePermission(workspace, 'ai.generate', false)) return false;
              await activities.getEvent(conn, { workspace, scope }, archiveCapture.eventId, true);
              return true;
            } catch (error) {
              if (error.status >= 400 && error.status < 500) return false;
              throw error;
            }
          });
        } catch (error) {
          console.warn('[activity-archive-images]', error.code || error.name);
          response.images = archiveImageResult(archiveCapture);
        }
      }
      res.status(status).json(response);
    } catch (error) { next(error); }
  };
  router.get('/albums/:projectId', run((conn, ctx, p) => activities.forAlbum(conn, ctx, id(p.projectId))));
  router.get('/albums/:projectId/articles', run((conn, ctx, p) => activities.articles(conn, ctx, id(p.projectId))));
  router.get('/albums/:projectId/article-albums', async (req, res, next) => {
    try { res.json(await related.suggest(req.activity, id(req.params.projectId))); }
    catch (error) { next(error); }
  });
  router.post('/albums/:projectId/articles/:assetId/related-albums', run((conn, ctx, p, body) =>
    related.review(conn, ctx, id(p.projectId), id(p.assetId), body)));
  router.post('/albums/:projectId/articles', run((conn, ctx, p, body) =>
    activities.linkArticle(conn, ctx, id(p.projectId), body), 201, true));
  router.delete('/albums/:projectId/articles/:assetId', run((conn, ctx, p, body) =>
    activities.unlinkArticle(conn, ctx, id(p.projectId), id(p.assetId), body)));
  router.get('/albums/:projectId/articles/:assetId', run(async (conn, ctx, p) => {
    const article = await activities.articles(conn, ctx, id(p.projectId), false, id(p.assetId),
      { includeLayout: true, capture: true });
    const data = forReader({ blocks: [], summary: article.summary, partial: !article.archive, ...article.archive });
    if (article.canEditArchive && article.capture && archiveImageResult(article.capture).retryable &&
        await archiveApprovalId(conn, article.eventId, article.id) != null) {
      data.archiveRetry = { eventId: article.eventId };
    }
    return data;
  }, 200, false, resolveEdition));
  router.get('/albums/:projectId/articles/:assetId/images/:key', async (req, res, next) => {
    try {
      // One SQL statement authorizes the exact revision. Release the connection before object I/O.
      const bytes = await activities.articleImage(db, req.activity,
        id(req.params.projectId), id(req.params.assetId), req.params.key);
      if (res.destroyed) return;
      res.set('X-Content-Type-Options', 'nosniff').type('image/webp').send(bytes);
    } catch (error) { next(error); }
  });
  router.get('/albums/:projectId/article-photos', async (req, res, next) => {
    try {
      const projectId = id(req.params.projectId);
      const cachedOnly = req.query.cached === '1';
      const { activity } = req;
      const { workspace } = activity;
      const identity = { projectId, scope: activity.scope,
        ownPhotoUserId: workspace.ownPhotosOnly ? workspace.userId : null,
        viewerUserId: workspace.unitId && !workspace.collegeAdmin ? workspace.userId : null };
      if (cachedOnly || req.query.assetId !== undefined) {
        const assetId = id(req.query.assetId);
        const authorizedAt = Date.now();
        const headers = { ...req.headers, 'x-mamage-unit-id': String(activity.workspace.unitId || 'legacy') };
        delete headers.authorization;
        delete headers.cookie;
        const forbidden = () => invalid('MATCH_FORBIDDEN', '配图匹配权限已变化', 403);
        async function freshWorkspace(conn) {
          // Jobs have no bearer token. Re-read the initiating account and
          // grant with the exact workspace pinned by the original request.
          const previous = activity.workspace;
          const user = await readMatchingUser(previous.userId, authorizedAt, conn);
          if (!user) throw forbidden();
          const workspace = await resolveActivityWorkspace({ user, get: name => headers[name.toLowerCase()] }, conn);
          if (scopeFor(workspace) !== activity.scope || workspace.userId !== previous.userId ||
              Boolean(workspace.ownPhotosOnly) !== Boolean(previous.ownPhotosOnly) ||
              !workspacePermission(workspace, 'ai.generate', false)) throw forbidden();
          return workspace;
        }
        const load = withPhotos => withTransaction(db, async conn => {
          const ctx = withPhotos === true ? { ...activity, workspace: await freshWorkspace(conn) } : activity;
          const verifyManifest = async input => {
            if (!withPhotos(input)) return false;
            const workspace = await freshWorkspace(conn);
            // Album and event visibility were already checked in this
            // transaction. Reuse that check only under the same grant.
            if (['role', 'userRole', 'enabled', 'collegeAdmin'].some(key => workspace[key] !== activity.workspace[key])) {
              throw forbidden();
            }
            return true;
          };
          const input = await activities.articleMatchInput(conn, ctx, projectId, assetId,
            { withPhotos: typeof withPhotos === 'function' ? verifyManifest : withPhotos });
          return { ...input, readArchived };
        });
        const result = await lookupArticlePhotos({ ...identity, assetId }, load,
          { cachedOnly, canStart: () => !res.destroyed });
        if (!res.destroyed) res.json(result);
        return;
      }
      const load = withPhotos => withTransaction(db, async conn => ({
        ...await activities.articles(conn, activity, projectId, withPhotos), readArchived,
      }));
      const result = await lookupArticlePhotos.album(identity, load, { canStart: () => !res.destroyed });
      if (!res.destroyed) res.json(result);
    } catch (error) { next(error); }
  });
  router.post('/albums/:projectId/events', run((conn, ctx, p, body) => activities.attach(conn, ctx, id(p.projectId), body), 201));
  router.delete('/albums/:projectId/events/:eventId', run((conn, ctx, p) => activities.detach(conn, ctx, id(p.projectId), id(p.eventId))));
  router.get('/events', run(async (conn, ctx, p, body, q) => {
    if (q.personId !== undefined) {
      const personId = id(q.personId);
      const result = await forPerson(conn, ctx, personId);
      await insertAccessAudit(conn, { ...ctx.workspace, personId });
      return result;
    }
    if (q.photoIds !== undefined) return writing.forPhotos(conn, ctx, q.photoIds);
    return activities.search(conn, ctx, q.q, { attachMode: q.attach === '1' });
  }));
  router.get('/search', run((conn, ctx, p, body, q) =>
    activities.search(conn, ctx, q.q, { reports: true, preview: q.preview === '1',
      projectId: q.projectId === undefined ? null : id(q.projectId) })));
  router.get('/events/:eventId', run((conn, ctx, p) => activities.detail(conn, ctx, id(p.eventId))));
  router.get('/events/:eventId/candidates', run((conn, ctx, p) => activities.candidates(conn, ctx, id(p.eventId))));
  router.get('/events/:eventId/material', run((conn, ctx, p, body, q) => writing.material(conn, ctx, id(p.eventId), q)));
  router.post('/events/:eventId/assets', run((conn, ctx, p, body) => activities.add(conn, ctx, id(p.eventId), body), 201, true));
  router.patch('/events/:eventId/assets/:assetId', run(async (conn, ctx, p, body) => {
    const eventId = id(p.eventId), assetId = id(p.assetId);
    if (body.action !== 'retryArchiveImages') return activities.update(conn, ctx, eventId, assetId, body);
    await activities.getEvent(conn, ctx, eventId, true);
    const approvalId = await archiveApprovalId(conn, eventId, assetId);
    const archive = approvalId != null && await archiveLinked(conn, ctx, eventId, assetId, { capture: true, persist: false });
    if (!archive) throw invalid('ARCHIVE_IMAGES_UNAVAILABLE', '这篇报道暂无可重试的已确认图文存档', 409);
    return { id: assetId, state: 'linked', archiveCapture: { ...archive, eventId, approvalId } };
  }, 200, true));

  router.use((error, req, res, next) => {
    if (sendWorkspaceError(res, error)) return;
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'DUPLICATE_ASSET', message: '该链接已在本场资料中，请检查待核对、已关联和已排除列表' });
    }
    if (error.status >= 400 && error.status < 500 && error.code) {
      return res.status(error.status).json({ error: error.code, message: error.message });
    }
    console.error('[activity-assets]', error.code || error.name);
    res.status(500).json({ error: 'ACTIVITY_ERROR', message: '活动资料暂时不可用，请稍后再试' });
  });
  return router;
}

module.exports = createRouter();
module.exports.createRouter = createRouter;
