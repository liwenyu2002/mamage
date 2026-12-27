const activities = require('./activity_assets');
const dao = require('./queries/activity_writing');
const { unitRoleAllows } = require('./access_policy');
const { id, materialText } = require('./activity_values');
const { hash, invalid, parsed } = require('./wechat_monitor_content');
const { recoverPinnedArchiveText } = require('./activity_article_archive');

async function forPhotos(db, ctx, photoIds, { requireAll = false } = {}) {
  const parts = typeof photoIds === 'string' ? photoIds.split(',', 31) : [];
  if (!parts.length || parts.length > 30 || parts.some(part => !part)) {
    throw invalid('INVALID_PHOTO_IDS', '请选择 1 至 30 张照片');
  }
  const ids = [...new Set(parts.map(id))];
  const workspace = ctx.workspace;
  const empty = requireAll ? { events: [] } : { events: [], photos: [] };
  if (workspace.enabled && !workspace.collegeAdmin && !unitRoleAllows(workspace.role, 'read')) return empty;

  const visible = await dao.visiblePhotos(db, workspace, ids, { includeFilename: !requireAll });
  if (!visible.length || (requireAll && visible.length !== ids.length)) return empty;
  const byId = new Map(visible.map(photo => [Number(photo.photoId), photo]));
  const photos = ids.flatMap(photoId => {
    const photo = byId.get(photoId);
    return photo ? [{ photoId, projectId: Number(photo.projectId),
      sectionId: photo.sectionId == null ? null : Number(photo.sectionId), originalFilename: photo.originalFilename }] : [];
  });

  // Keep the full set of bindings for list's all-albums permission check.
  const projectIds = [...new Set(photos.map(photo => photo.projectId))];
  const events = await activities.list(db, ctx, { projectIds });
  const matches = events.flatMap(event => {
    if (!event.linkedCount) return [];
    const bindings = new Map(event.albums.filter(album => !album.needsReview).map(album => [album.projectId, album]));
    const matchedPhotoIds = photos.filter(photo => {
      const binding = bindings.get(photo.projectId);
      return binding && (binding.sectionId == null || Number(binding.sectionId) === photo.sectionId);
    }).map(photo => photo.photoId);
    return matchedPhotoIds.length ? [{ event, matchedPhotoIds }] : [];
  });
  if (!matches.length) return empty;
  if (requireAll) {
    const complete = matches.filter(match => match.matchedPhotoIds.length === ids.length);
    return complete.length === 1 ? { events: [complete[0].event] } : { events: [], ambiguous: true };
  }

  // Equal coverage retains the activity list's date and ID ordering.
  matches.sort((a, b) => b.matchedPhotoIds.length - a.matchedPhotoIds.length);
  const matchedIds = new Set(matches.flatMap(match => match.matchedPhotoIds));
  return {
    events: matches.map(({ event, matchedPhotoIds }) => ({ ...event, matchedPhotoIds })),
    photos: photos.filter(photo => matchedIds.has(photo.photoId)).map(({ photoId, projectId, originalFilename }) =>
      ({ photoId, projectId, originalFilename })),
  };
}

// Older archives flattened image alt into the text index. Inspect only the
// selected sources, in one batch. A single line longer than the 256-character
// alt limit cannot have come from that projection.
async function originalTexts(db, scope, eventId, rows) {
  const ids = rows.filter(({ archiveText }) => archiveText?.trim() &&
    (archiveText.length <= 256 || archiveText.includes('\n'))).map(row => row.assetId ?? row.id);
  const [legacy] = ids.length ? await db.query(`SELECT a.id AS assetId,c.blocks AS altBlocks
    FROM activity_assets a JOIN activity_events e ON e.id=a.event_id
    JOIN activity_article_archives c ON c.asset_id=a.id
    WHERE e.scope_key=? AND e.id=? AND a.state='linked' AND a.id IN (?)
      AND JSON_CONTAINS_PATH(c.blocks,'one','$[*].alt')`, [scope, eventId, ids]) : [[]];
  const byId = new Map(legacy.map(row => [Number(row.assetId), parsed(row.altBlocks, [])]));
  return new Map(rows.map(row => {
    const assetId = Number(row.assetId ?? row.id);
    return [assetId, originalText(row, byId.get(assetId))];
  }));
}

// Keep the checked archive and its limitations identical in the writer and the fact checker.
async function archivedSources(db, ctx, eventId, assetIds) {
  const rows = await dao.confirmedTexts(db, ctx.scope, eventId, assetIds);
  return originalTexts(db, ctx.scope, eventId, rows);
}

function originalText(saved, blocks) {
  let { archiveText } = saved;
  // Keep independently edited text and the stored version digest intact.
  if (Array.isArray(blocks) && blocks.some(block => block?.type === 'image' && block.alt) &&
      blocks.map(block => block?.text || block?.alt).filter(Boolean).join('\n') === archiveText) {
    archiveText = blocks.filter(block => block?.type !== 'image').map(block => block?.text).filter(Boolean).join('\n');
  }
  const archived = Boolean(archiveText?.trim());
  const recovery = !archived && !saved.revisionText?.trim() && saved.savedBlocks
    ? recoverPinnedArchiveText(saved) : null;
  const original = archived ? archiveText : recovery?.original || saved.revisionText;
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
    const catalogOnly = query.catalog === '1';
    const attributed = versioned && query.attribute === '1' && !catalogOnly;
    const linked = await dao.linkedSources(db, ctx.scope, event.id, { catalogOnly, withVersions: attributed });
    const sources = linked.map(({ id, title, url, channel, publishedAt, stale }) =>
      ({ id, title, url, channel, publishedAt, stale: Boolean(stale) }));
    if (catalogOnly) return { sources };
    const text = materialText(event, linked);
    if (!versioned) return { text, sources };
    if (attributed && linked.length) {
      const firstStart = text.indexOf('\n\n', event.name.length) + 2;
      let nextStart = firstStart;
      linked.forEach((asset, index) => {
        // materialText places a blank line before each report's material.
        const fragment = materialText(event, [asset]).slice(firstStart);
        const start = nextStart;
        const end = start + fragment.length;
        Object.assign(sources[index], { start, end, version: sourceVersion(event, asset, asset.archiveDigest, asset.revisionDigest) });
        nextStart = end + 2;
      });
    }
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
  const texts = await originalTexts(db, ctx.scope, event.id, [asset]);
  const { original, hasOriginal, partial } = texts.get(assetId);
  let text = materialText(event, [asset]);
  if (hasOriginal) text += '\n\n' + (partial ? '存档原文（节选）' : '存档原文') + '\n' + original;
  return { text, title: asset.title, url: asset.url, hasOriginal, partial, stale: Boolean(asset.stale),
    ...(versioned && { version: sourceVersion(event, asset, textDigest(asset.archiveText), textDigest(asset.revisionText)) }) };
}

module.exports = { forPhotos, material, archivedSources, sourceVersion };
