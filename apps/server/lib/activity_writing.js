const activities = require('./activity_assets');
const dao = require('./queries/activity_writing');
const { unitRoleAllows } = require('./access_policy');
const { id, materialText } = require('./activity_values');
const { hash, invalid } = require('./wechat_monitor_content');
const { recoverPinnedArchiveText } = require('./activity_article_archive');

async function forPhotos(db, ctx, photoIds, { requireAll = false } = {}) {
  const parts = typeof photoIds === 'string' ? photoIds.split(',', 31) : [];
  if (!parts.length || parts.length > 30 || parts.some(part => !part)) {
    throw invalid('INVALID_PHOTO_IDS', '请选择 1 至 30 张照片');
  }
  const ids = [...new Set(parts.map(id))];
  const w = ctx.workspace;
  if (w.enabled && !w.collegeAdmin && !unitRoleAllows(w.role, 'read')) return { events: [] };
  const photos = await dao.visiblePhotos(db, w, ids);
  if (!photos.length || (requireAll && photos.length !== ids.length)) return { events: [] };

  // Keep the full set of bindings for list's all-albums permission check.
  const projectIds = [...new Set(photos.map(photo => photo.projectId))];
  const events = await activities.list(db, ctx, { projectIds });
  function covered(event, photo) {
    return event.albums.some(album => !album.needsReview && Number(photo.projectId) === album.projectId &&
      (album.sectionId == null || photo.sectionId != null && Number(photo.sectionId) === Number(album.sectionId)));
  }
  const matching = events.filter(event => event.linkedCount > 0 && photos.some(photo => covered(event, photo)));
  if (!requireAll || !matching.length) return { events: matching };
  const complete = matching.filter(event => photos.every(photo => covered(event, photo)));
  return complete.length === 1 ? { events: complete } : { events: [], ambiguous: true };
}

// Keep the checked archive and its limitations identical in the writer and the fact checker.
async function archivedSources(db, ctx, eventId, assetIds) {
  const rows = await dao.confirmedTexts(db, ctx.scope, eventId, assetIds);
  return new Map(rows.map(saved => [Number(saved.assetId), originalText(saved)]));
}

function originalText(saved) {
  const archived = Boolean(saved.archiveText?.trim());
  const recovery = !archived && !saved.revisionText?.trim() && saved.savedBlocks
    ? recoverPinnedArchiveText(saved) : null;
  const original = archived ? saved.archiveText : recovery?.original || saved.revisionText;
  return { original, hasOriginal: Boolean(original?.trim()),
    partial: archived ? Boolean(saved.partial) : Boolean(recovery?.partial) };
}

const reportMissing = () => invalid('ACTIVITY_NOT_FOUND', '找不到对应报道', 404);
const textDigest = text => typeof text === 'string' ? hash(text) : null;

function sourceVersion(event, asset, archiveDigest, revisionDigest) {
  return hash([event.id, event.name, event.date, asset.id, asset.title, asset.url,
    asset.channel, asset.summary, asset.publishedAt, Boolean(asset.stale), Boolean(asset.partial),
    archiveDigest, revisionDigest, ...(asset.legacyDigest ? [asset.legacyDigest] : [])]);
}

async function material(db, ctx, eventId, query = {}) {
  if (query.assetId === undefined && query.sources !== '1') return activities.material(db, ctx, eventId);
  const assetId = query.assetId === undefined ? null : id(query.assetId);
  const versioned = query.versioned === '1';
  const ifVersion = versioned && typeof query.ifVersion === 'string' && /^[a-f0-9]{64}$/.test(query.ifVersion)
    ? query.ifVersion : null;
  const event = await activities.getEvent(db, ctx, eventId);
  if (assetId === null) {
    const linked = await dao.linkedSources(db, ctx.scope, event.id);
    const sources = linked.map(({ id, title, url, channel, publishedAt, stale }) =>
      ({ id, title, url, channel, publishedAt, stale: Boolean(stale) }));
    const text = materialText(event, linked);
    if (!versioned) return { text, sources };
    const version = hash([event.id, text, sources]);
    return version === ifVersion ? { unchanged: true } : { text, sources, version };
  }

  if (ifVersion) {
    const row = await dao.confirmedMaterial(db, ctx.scope, event.id, assetId, { digestOnly: true });
    if (!row) throw reportMissing();
    if (sourceVersion(event, row, row.archiveDigest, row.revisionDigest) === ifVersion) return { unchanged: true };
  }
  const asset = await dao.confirmedMaterial(db, ctx.scope, event.id, assetId);
  if (!asset) throw reportMissing();
  const { original, hasOriginal, partial } = originalText(asset);
  let text = materialText(event, [asset]);
  if (hasOriginal) text += '\n\n' + (partial ? '存档原文（节选）' : '存档原文') + '\n' + original;
  return { text, title: asset.title, url: asset.url, hasOriginal, partial, stale: Boolean(asset.stale),
    ...(versioned && { version: sourceVersion(event, asset, textDigest(asset.archiveText), textDigest(asset.revisionText)) }) };
}

module.exports = { forPhotos, material, archivedSources };
