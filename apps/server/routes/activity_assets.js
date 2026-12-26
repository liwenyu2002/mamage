const express = require('express');
const { pool } = require('../db');
const { withTransaction } = require('../lib/db_transaction');
const { requirePermission } = require('../lib/permissions');
const { resolveWorkspace, sendWorkspaceError } = require('../lib/workspace_access');
const { scopeFor } = require('../lib/wechat_monitor_store');
const { id } = require('../lib/activity_values');
const activities = require('../lib/activity_assets');
const writing = require('../lib/activity_writing');
const { forPerson } = require('../lib/activity_person');
const { insertAccessAudit } = require('../lib/queries/faces');
const { matchArticlePhotos } = require('../lib/activity_article_photos');
const { forReader } = require('../lib/activity_article_content');
const { enrich } = require('../lib/activity_article_archive');
const { readImage } = require('../lib/activity_article_images');
const { createRelatedAlbums } = require('../lib/activity_related_albums');
const { configuredFeeds } = require('../lib/activity_intel_config');
const { configuredReports } = require('../lib/activity_reports');
const { configuredWebScopes } = require('../lib/activity_web_config');

function createRouter(dependencies = {}) {
  const db = dependencies.pool || pool;
  const feeds = dependencies.intelFeeds || configuredFeeds();
  const reports = dependencies.reports || configuredReports();
  const webScopes = dependencies.webScopes || configuredWebScopes();
  const images = dependencies.readImage || readImage;
  const related = createRelatedAlbums({ pool: db, readImage: images, match: dependencies.matchRelatedPhotos });
  const loadContent = article => enrich(db, article);
  const router = express.Router();
  router.use(dependencies.requirePermission || requirePermission('ai.generate'));
  router.use(async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const workspace = await (dependencies.resolveWorkspace || resolveWorkspace)(req, db);
      const scope = scopeFor(workspace);
      req.activity = { workspace, scope, reports: reports.get(scope), web: webScopes.get(scope),
        intelKeys: [...(feeds.get(scope)?.keys() || [])].sort() };
      next();
    } catch (error) { next(error); }
  });

  // Keep the access checks and the data they authorize in the same snapshot.
  const run = (fn, status = 200) => async (req, res, next) => {
    try {
      const result = await withTransaction(db, conn => fn(conn, req.activity, req.params, req.body || {}, req.query));
      res.status(status).json(result);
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
    activities.linkArticle(conn, ctx, id(p.projectId), body), 201));
  router.delete('/albums/:projectId/articles/:assetId', run((conn, ctx, p, body) =>
    activities.unlinkArticle(conn, ctx, id(p.projectId), id(p.assetId), body)));
  const readingCopy = (req, options) => withTransaction(db, conn => activities.articles(conn, req.activity,
    id(req.params.projectId), false, id(req.params.assetId), options));
  router.get('/albums/:projectId/articles/:assetId', async (req, res, next) => {
    try {
      const article = await readingCopy(req, { includeLayout: true });
      await loadContent(article);
      res.json(forReader({ blocks: [], summary: article.summary, ...article.archive }));
    } catch (error) { next(error); }
  });
  router.get('/albums/:projectId/articles/:assetId/images/:key', async (req, res, next) => {
    try {
      const url = await withTransaction(db, conn => activities.articleImage(conn, req.activity,
        id(req.params.projectId), id(req.params.assetId), req.params.key));
      if (res.destroyed) return;
      const bytes = await images(req.activity.scope, url);
      res.set('X-Content-Type-Options', 'nosniff').type('image/webp').send(bytes);
    } catch (error) { next(error); }
  });
  router.get('/albums/:projectId/article-photos', async (req, res, next) => {
    try {
      const projectId = id(req.params.projectId);
      const cachedOnly = req.query.cached === '1';
      const input = await withTransaction(db, conn => cachedOnly
        ? activities.articleMatchInput(conn, req.activity, projectId, id(req.query.assetId))
        : activities.articles(conn, req.activity, projectId, true));
      // Release the connection before fetching thumbnails or comparing images.
      if (res.destroyed) return;
      res.json(await (dependencies.matchArticlePhotos || matchArticlePhotos)(
        { ...input, enrich: loadContent, readImage: images }, { background: true, ...(cachedOnly && { cachedOnly }) }));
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
    activities.search(conn, ctx, q.q, { reports: true, preview: q.preview === '1' })));
  router.get('/events/:eventId', run((conn, ctx, p) => activities.detail(conn, ctx, id(p.eventId))));
  router.get('/events/:eventId/candidates', run((conn, ctx, p) => activities.candidates(conn, ctx, id(p.eventId))));
  router.get('/events/:eventId/material', run((conn, ctx, p, body, q) => writing.material(conn, ctx, id(p.eventId), q)));
  router.post('/events/:eventId/assets', run((conn, ctx, p, body) => activities.add(conn, ctx, id(p.eventId), body), 201));
  router.patch('/events/:eventId/assets/:assetId', run((conn, ctx, p, body) =>
    activities.update(conn, ctx, id(p.eventId), id(p.assetId), body)));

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
