const activities = require('./activity_assets');
const dao = require('./queries/activity_writing');
const { unitRoleAllows } = require('./access_policy');
const { id, materialText } = require('./activity_values');
const { invalid } = require('./wechat_monitor_content');

async function forPhotos(db, ctx, photoIds) {
  const parts = typeof photoIds === 'string' ? photoIds.split(',', 31) : [];
  if (!parts.length || parts.length > 30 || parts.some(part => !part)) {
    throw invalid('INVALID_PHOTO_IDS', '请选择 1 至 30 张照片');
  }
  const ids = [...new Set(parts.map(id))];
  const w = ctx.workspace;
  if (w.enabled && !w.collegeAdmin && !unitRoleAllows(w.role, 'read')) return { events: [] };
  const photos = await dao.visiblePhotos(db, w, ids);
  if (!photos.length) return { events: [] };

  // Keep the full set of bindings for list's all-albums permission check.
  const projectIds = [...new Set(photos.map(photo => photo.projectId))];
  const events = await activities.list(db, ctx, { projectIds });
  function coversPhoto(album) {
    if (album.needsReview) return false;
    return photos.some(photo => Number(photo.projectId) === album.projectId &&
      (album.sectionId == null || photo.sectionId != null && Number(photo.sectionId) === Number(album.sectionId)));
  }
  return { events: events.filter(event => event.linkedCount > 0 && event.albums.some(coversPhoto)) };
}

async function material(db, ctx, eventId, query = {}) {
  if (query.assetId === undefined && query.sources !== '1') return activities.material(db, ctx, eventId);
  const assetId = query.assetId === undefined ? null : id(query.assetId);
  const event = await activities.detail(db, ctx, eventId);
  const linked = event.assets.filter(asset => asset.state === 'linked');
  if (assetId === null) {
    const sources = linked.map(({ id, title, url, channel, publishedAt, stale }) =>
      ({ id, title, url, channel, publishedAt, stale }));
    return { text: materialText(event, linked), sources };
  }

  const asset = linked.find(item => Number(item.id) === assetId);
  const saved = asset && await dao.confirmedText(db, ctx.scope, eventId, assetId);
  if (!saved) throw invalid('ACTIVITY_NOT_FOUND', '找不到对应报道', 404);
  const archived = Boolean(saved.archiveText?.trim());
  const original = archived ? saved.archiveText : saved.revisionText;
  const hasOriginal = Boolean(original?.trim());
  const partial = archived && Boolean(saved.partial);
  let text = materialText(event, [asset]);
  if (hasOriginal) text += '\n\n' + (partial ? '存档原文（节选）' : '存档原文') + '\n' + original;
  return { text, title: asset.title, url: asset.url, hasOriginal, partial, stale: asset.stale };
}

module.exports = { forPhotos, material };
