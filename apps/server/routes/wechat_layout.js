const { hash } = require('../lib/wechat_monitor_content');
const aiJobsDao = require('../lib/queries/ai_news');
const { createEditorAiSubmission } = require('../lib/editor_ai_submission');
const { availableStyles, buildLayoutRequest } = require('../lib/wechat_layout');
const { buildRevisionRequest } = require('../lib/news_revision');
const { buildTemplateRequest } = require('../lib/wechat_content_template');
const { loadObservedStyleLibrary } = require('../lib/wechat_observed_styles');
const { hydrateNewsPhotoContext } = require('../lib/news_photo_context');
const { assertNewsSourceAccess, explicitActivitySources, snapshotNewsSources, readJobNewsSources,
  ACTIVITY_SOURCE_UNAVAILABLE } = require('../lib/news_activity_evidence');
const { readJsonColumn } = require('../lib/json_column');

function registerWechatLayoutRoutes(router, { pool, requirePermission, resolveWorkspace, enqueueJob, checkAndReserveQuota, sendWorkspaceError,
  hydratePhotoContext = hydrateNewsPhotoContext }) {
  const submit = createEditorAiSubmission({ pool, checkAndReserveQuota, enqueueJob });
  for (const task of ['layout', 'revision', 'content-template']) {
    const purpose = `wechat-${task}`;
    const taskName = task === 'layout' ? '排版' : task === 'revision' ? '改稿' : '内容结构';
    router.get(`/${task}/:clientRequestId`, requirePermission('ai.generate'), async (req, res) => {
      const id = String(req.params.clientRequestId || '');
      if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return res.status(400).json({ error: 'INVALID_REQUEST_ID' });
      try {
        const workspace = await resolveWorkspace(req);
        const organizationId = req.user.organization_id ?? null;
        const row = await aiJobsDao.findLayoutJob(pool, { userId: req.user.id, clientRequestId: id,
          unitId: workspace.enabled ? workspace.unitId : null, purpose,
          organizationId, orgScope: String(organizationId ?? 'none'), includeResult: task !== 'revision' });
        if (!row) return res.status(404).json({ error: 'JOB_NOT_FOUND' });
        res.set('Cache-Control', 'private, no-store');
        if (task === 'revision' && row.status === 'succeeded') {
          try {
            const sources = readJobNewsSources(row, { purpose, newsSourceScope: readJsonColumn(row.newsSourceScope, null) });
            await assertNewsSourceAccess(pool, workspace, { sources });
          } catch (error) {
            if (error.code !== ACTIVITY_SOURCE_UNAVAILABLE) throw error;
            return res.json({ jobId: row.id, status: 'failed', result: null, errorCode: error.code, error: error.message });
          }
        }
        const saved = task === 'revision' && row.status === 'succeeded'
          ? await aiJobsDao.readLayoutJobResult(pool, row.id) : row.extra;
        const extra = typeof saved === 'string' ? JSON.parse(saved) : saved;
        res.json({ jobId: row.id, status: row.status, result: row.status === 'succeeded' ? extra : null,
          error: row.status === 'failed' ? (row.failure_code && row.error) || `AI ${taskName}未完成，原稿已保留，请重试` : null,
          ...(row.failure_code && { errorCode: row.failure_code }) });
      } catch (error) {
        if (sendWorkspaceError(res, error)) return;
        console.error(`[wechat.${task}.lookup]`, error.code || 'AI_TASK_LOOKUP_FAILED');
        res.status(503).json({ error: 'AI_TASK_LOOKUP_FAILED', message: `暂时无法读取${taskName}任务` });
      }
    });
    router.post(`/${task}`, requirePermission('ai.generate'), async (req, res) => {
      try {
        const body = req.body || {}, id = String(body.clientRequestId || '');
        if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return res.status(400).json({ error: 'INVALID_REQUEST_ID' });
        const workspace = await resolveWorkspace(req), org = req.user.organization_id ?? null;
        let input, newsSourceScope;
        if (task === 'layout') {
          const rows = await aiJobsDao.listStyleBlocksForLayout(pool, { orgId: org,
            unitScopeSql: workspace.enabled ? (workspace.unitId ? 'AND unit_id = ?' : 'AND unit_id IS NULL') : '',
            params: workspace.enabled && workspace.unitId ? [workspace.unitId] : [] });
          let observed = [];
          try { observed = (await loadObservedStyleLibrary(pool, workspace)).blocks; }
          catch (error) { console.warn('[wechat.layout.observed]', error.code || 'OBSERVED_STYLES_UNAVAILABLE'); }
          input = buildLayoutRequest(body, availableStyles([...rows, ...observed]));
        } else if (task === 'revision') {
          const activitySources = explicitActivitySources(body.form?.activitySources);
          await assertNewsSourceAccess(pool, workspace, { activitySources });
          const { photoContext, selectedPhotos } = await hydratePhotoContext(req, body, { db: pool });
          input = buildRevisionRequest(body, { photoContext });
          newsSourceScope = snapshotNewsSources(photoContext, selectedPhotos);
          if (activitySources.length) {
            newsSourceScope.activitySources = activitySources;
            input.fingerprint = hash([input.fingerprint, activitySources]);
          }
        }
        else input = buildTemplateRequest(body);
        const unitId = workspace.enabled ? workspace.unitId : null;
        const options = { purpose, inputFingerprint: input.fingerprint, organizationScope: String(org ?? 'none'), [task]: input,
          ...(newsSourceScope && { newsSourceScope }) };
        const result = await submit({ userId: req.user.id, unitId, organizationId: org,
          prompt: input.prompt, options, clientRequestId: id });
        if (!result) return res.status(409).json({ error: 'LAYOUT_SOURCE_CHANGED', message: '材料或要求已变化，请重新提交' });
        res.status(202).json(result);
      } catch (error) {
        if (error.code === ACTIVITY_SOURCE_UNAVAILABLE) return res.status(409).json({ code: error.code, message: error.message });
        if (sendWorkspaceError(res, error)) return;
        const status = error.status || error.statusCode || 503;
        if (status >= 500) console.error(`[wechat.${task}.submit]`, error.code || 'AI_TASK_FAILED');
        res.status(status).json({ error: 'LAYOUT_FAILED', message: status < 500 ? error.message : `AI ${taskName}暂不可用，原稿已保留` });
      }
    });
  }
}
module.exports = { registerWechatLayoutRoutes };
