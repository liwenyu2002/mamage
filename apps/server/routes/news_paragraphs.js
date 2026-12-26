const crypto = require('node:crypto');
const aiJobsDao = require('../lib/queries/ai_news');
const { withTransaction } = require('../lib/db_transaction');
const { createSharedStore } = require('../lib/shared_runtime_state');
const { compareParagraphSources, buildParagraphRewrite } = require('../lib/news_paragraphs');
const { photoContextPrompt } = require('../lib/news_photo_context');

function registerNewsParagraphRoutes(router, { pool, requirePermission, hydrateNewsPhotoContext, resolveWorkspace, checkAndReserveQuota, enqueueJob }) {
  const lock = createSharedStore('news-paragraph', { db: pool });
  router.get('/rewrites/:clientRequestId', requirePermission('ai.generate'), async (req, res) => {
    const id = String(req.params.clientRequestId || '');
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return res.status(400).json({ error: 'INVALID_REQUEST_ID' });
    try {
      const workspace = await resolveWorkspace(req, pool);
      const job = await aiJobsDao.findParagraphRewriteJob(pool, { userId: req.user.id, clientRequestId: id,
        unitId: workspace.enabled ? workspace.unitId : null, organizationId: workspace.orgId });
      if (!job) return res.status(404).json({ error: 'JOB_NOT_FOUND' });
      res.set('Cache-Control', 'no-store').json({ jobId: job.id, status: job.status,
        error: job.status === 'failed' ? '局部改写未完成，原文已保留' : null,
        result: job.markdown ? { markdown: job.markdown } : null });
    } catch (error) {
      console.error('[news.rewriteLookup]', error.code || 'LOOKUP_FAILED');
      res.status(503).json({ error: 'JOB_LOOKUP_FAILED' });
    }
  });
  router.post('/sources', requirePermission('ai.generate'), (req, res) => {
    try {
      res.json(compareParagraphSources(req.body?.markdown, req.body || {}));
    } catch { res.status(400).json({ error: 'INVALID_NEWS_SOURCES', message: '请检查正文和现场材料，单份内容不能超过 50000 字' }); }
  });

  router.post('/rewrite', requirePermission('ai.generate'), async (req, res) => {
    try {
      const body = req.body || {};
      const clientId = String(body.clientRequestId || '');
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(clientId)) return res.status(400).json({ error: 'INVALID_REQUEST_ID' });
      let rewrite;
      try { rewrite = buildParagraphRewrite(body); }
      catch { return res.status(400).json({ error: 'INVALID_NEWS_SELECTION', message: '请提供现场材料并选择一个不超过 4000 字的正文段落' }); }
      const { workspace, photoContext } = await hydrateNewsPhotoContext(req, body, { db: pool });
      const unitId = workspace.enabled ? workspace.unitId : null;
      const organizationId = workspace.orgId;
      rewrite.prompt += photoContextPrompt(photoContext);
      const fingerprint = crypto.createHash('sha256').update(JSON.stringify([rewrite.documentHash,
        rewrite.selection.start, rewrite.selection.end, rewrite.mode, rewrite.sourceText, photoContext])).digest('hex');
      const result = await lock.withLock(`${req.user.id}:${clientId}`, async () => {
        const existing = await aiJobsDao.findJobByClientRequestId(pool, { userId: req.user.id, clientRequestId: clientId });
        if (existing) {
          const options = typeof existing.options === 'string' ? JSON.parse(existing.options) : existing.options;
          if (options?.purpose !== 'paragraph-rewrite' || options.inputFingerprint !== fingerprint ||
              Number(existing.organization_id) !== organizationId || (Number(existing.unit_id) || null) !== unitId) return null;
          return { jobId: existing.id, status: 'pending' };
        }
        const options = { purpose: 'paragraph-rewrite', maxTokens: 2200, inputFingerprint: fingerprint,
          channelTemplate: { prompt_fragments: { systemRules: ['仅改写选中的正文段落，不生成标题、图片或其他段落。'] } },
          rewrite: { sourceText: rewrite.sourceText, original: rewrite.selection.text, documentHash: rewrite.documentHash } };
        const inserted = await withTransaction(pool, async conn => {
          await checkAndReserveQuota(organizationId, 1, conn);
          return aiJobsDao.insertAiJob(conn, { userId: req.user.id, projectId: body.projectId,
            unitId, organizationId, prompt: rewrite.prompt, options, clientRequestId: clientId });
        });
        try { await enqueueJob(inserted.insertId); }
        catch (error) { console.error('[news.rewrite] committed job wake failed', error.code || error.name); }
        return { jobId: inserted.insertId, status: 'pending' };
      });
      if (!result) return res.status(409).json({ error: 'REQUEST_CONTENT_CHANGED', message: '这次修改的材料已变化，请重新提交' });
      return res.status(202).json(result);
    } catch (error) {
      if (error.status || error.statusCode) return res.status(error.status || error.statusCode).json({ error: 'NEWS_REWRITE_REJECTED', message: error.message });
      console.error('[news.rewrite]', error.code || 'NEWS_REWRITE_FAILED');
      return res.status(503).json({ error: 'NEWS_REWRITE_FAILED', message: '局部改写暂不可用，原文已保留' });
    }
  });
}

module.exports = { registerNewsParagraphRoutes };
