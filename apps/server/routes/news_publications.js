const dao = require('../lib/queries/news_publications');
const { positiveInteger, parsePublication, parseListQuery, publicationItem } = require('../lib/news_publications');

function registerNewsPublicationRoutes(router, { pool, requirePermission, resolveWorkspace, sendWorkspaceError }) {
  const scoped = handler => async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const header = req.get('x-mamage-unit-id');
      if (header !== 'legacy' && !positiveInteger(header)) {
        return res.status(400).json({ message: '请明确选择工作空间' });
      }
      const workspace = await resolveWorkspace(req, pool);
      const { userId, orgId, unitId } = workspace;
      if (!orgId || !userId || orgId !== Number(req.user.organization_id) || userId !== Number(req.user.id) ||
          header !== String(unitId ?? 'legacy')) {
        return res.status(403).json({ message: '无权访问该工作空间' });
      }
      const id = positiveInteger(req.params.id);
      if (req.params.id !== undefined && !id) return res.status(400).json({ message: '稿件编号无效' });
      return await handler(req, res, workspace, id);
    } catch (error) {
      if (sendWorkspaceError(res, error)) return;
      return res.status(500).json({ message: '已发稿库暂不可用，请稍后重试' });
    }
  };
  const missing = res => res.status(404).json({ message: '未找到该稿件' });

  router.get('/publications', requirePermission('ai.generate'), scoped(async (req, res, workspace) => {
    const query = parseListQuery(req.query, dao.PAGE_SIZE);
    if (!query) return res.status(400).json({ message: '请检查搜索条件和页码' });
    const { items, hasMore } = await dao.listPublications(pool, workspace, query);
    res.json({ items: items.map(row => publicationItem(row, workspace.userId)), hasMore });
  }));

  router.get('/publications/:id', requirePermission('ai.generate'), scoped(async (_req, res, workspace, id) => {
    const row = await dao.findPublication(pool, workspace, id);
    if (!row) return missing(res);
    res.json(publicationItem(row, workspace.userId));
  }));

  router.post('/publications', requirePermission('ai.generate'), scoped(async (req, res, workspace) => {
    const publication = parsePublication(req.body);
    if (!publication) return res.status(400).json({ message: '请检查平台、标题、纯文本正文、原文链接和发布日期' });
    try {
      const id = await dao.insertPublication(pool, workspace, publication);
      res.status(201).json(publicationItem({ ...publication, id, created_by: workspace.userId }, workspace.userId));
    } catch (error) {
      if (error.code !== 'ER_DUP_ENTRY') throw error;
      const existingId = await dao.findExistingPublicationId(pool, workspace, publication);
      res.status(409).json({ message: '该稿件或原文链接已收录', ...(existingId && { existingId }) });
    }
  }));

  router.delete('/publications/:id', requirePermission('ai.generate'), scoped(async (_req, res, workspace, id) => {
    if (!await dao.deletePublication(pool, workspace, id)) return missing(res);
    res.json({ ok: true });
  }));
}

module.exports = { registerNewsPublicationRoutes };
