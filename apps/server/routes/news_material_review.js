const { prepareMaterialReview, reviewNewsMaterial } = require('../lib/news_material_review');

function registerNewsMaterialReview(router, { requirePermission, hydrateNewsPhotoContext, sendWorkspaceError, quota,
  review = reviewNewsMaterial }) {
  router.post('/material-review', requirePermission('ai.generate'), async (req, res) => {
    try {
      const body = req.body || {};
      const form = body.form ?? {};
      if (typeof form !== 'object' || Array.isArray(form)) return res.status(400).json({ message: '补充信息格式不正确' });
      const { photoContext } = await hydrateNewsPhotoContext(req, { selectedPhotos: body.selectedPhotos });
      const material = prepareMaterialReview(form, body.interviewText, photoContext);
      const orgId = req.user.organization_id;
      let result;
      if (!material.longSources.length) result = await review(material);
      else {
        await quota.checkAndReserveQuota(orgId, 1);
        await quota.acquire();
        try {
          if (res.destroyed) return;
          result = await review(material);
        } finally { quota.release(); }
      }
      if (result.tokens) quota.recordTokens(orgId, result.tokens).catch(error => {
        console.warn('news material review quota:', error.code || error.name);
      });
      res.set('Cache-Control', 'private, no-store').json({ groups: result.groups,
        albumInfo: material.albumInfo, photosWithoutAlbumInfo: material.photosWithoutAlbumInfo });
    } catch (error) {
      if (res.destroyed || sendWorkspaceError(res, error)) return;
      const status = error.status || error.statusCode || 503;
      if (status >= 500) console.warn('news material review:', error.code || error.name);
      res.status(status).json({ message: status < 500 ? error.message : '有效信息暂时无法整理，请稍后重试' });
    }
  });
}

module.exports = { registerNewsMaterialReview };
