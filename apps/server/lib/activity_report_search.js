const dao = require('./queries/activity_assets');
const { personPhotos, preparedPhotos, reportGalleries } = require('./queries/activity_report_search');
const { canViewPhotos } = require('./queries/activity_person');
const { getFacePermissions } = require('./face_access');
const { workspacePermission, unitRoleAllows } = require('./access_policy');
const { scopeFor } = require('./wechat_monitor_store');
const { hash, parsed } = require('./wechat_monitor_content');
const { loadArchives } = require('./activity_article_archive');
const { prepareArticle } = require('./activity_report_images');
const { articleScopeKey, articleMatchKey, sectionManifests } = require('./activity_photo_lookup');

// Bound the number of full gallery inventories held at once.
const GALLERY_BATCH = 8;

async function canSearchPeople(db, { workspace: w, scope }) {
  if (w.ownPhotosOnly || !workspacePermission(w, 'ai.generate', false) ||
      (w.enabled ? !w.unitId || (!w.collegeAdmin && !unitRoleAllows(w.role, 'read')) : w.unitId != null) ||
      scopeFor(w) !== scope) return false;
  return (await getFacePermissions(w, db)).search && await canViewPhotos(db, w);
}

// Require all recognized names on one photograph. A second image in the
// same article (or another edition using the same image URL) cannot help.
function namedPhotos(rows, terms) {
  const names = new Set(), photos = new Map();
  for (const { name, photoId, projectId, reviewed } of rows) {
    const term = terms.find(word => word.toLowerCase() === name.toLowerCase());
    if (!term) continue;
    names.add(term);
    if (!photos.has(photoId)) photos.set(photoId, { projectId, people: new Set(), reviewed: new Set() });
    const photo = photos.get(photoId);
    photo.people.add(term);
    if (reviewed) photo.reviewed.add(term);
  }
  const albums = new Map(), reviewedPhotos = new Set();
  for (const [photoId, { projectId, people, reviewed }] of photos) {
    if (people.size !== names.size) continue;
    if (!albums.has(projectId)) albums.set(projectId, new Set());
    albums.get(projectId).add(photoId);
    if (reviewed.size === names.size) reviewedPhotos.add(photoId);
  }
  return { names, albums, reviewedPhotos };
}

// Read just the worker slots for albums containing an authorized annotation.
// Interactive leases and cached-only lookup are deliberately outside search.
async function preparedPairs(db, scope, albums) {
  const keys = new Map([...albums.keys()].map(projectId =>
    [articleScopeKey({ scope, projectId, assetId: 'prepared' }), projectId]));
  const pairs = [], entries = new Map();
  for (const row of await preparedPhotos(db, [...keys.keys()])) {
    const projectId = keys.get(row.stateKey);
    const entry = parsed(row.payload);
    if (!projectId || entry?.state !== 'ready' || !Number.isSafeInteger(entry.expiresAt) ||
        entry.expiresAt <= Date.now() || entry.expiresAt !== Number(row.expiresAt)) continue;
    entries.set(projectId, entry);
    for (const saved of Object.values(entry.articles || {})) {
      const match = saved?.match;
      if (!Number.isSafeInteger(saved?.id) || match?.id !== saved.id ||
          !['ready', 'partial'].includes(match.state) || !Array.isArray(match.photoIds)) continue;
      const mapped = new Set(Object.values(match.imageMatches || {}));
      for (const photoId of match.photoIds) {
        if (mapped.has(photoId) && albums.get(projectId).has(photoId)) {
          pairs.push({ projectId, photoId, assetId: saved.id });
        }
      }
    }
  }
  return { pairs, entries };
}

function currentMatch(scope, entry, article, rows, reviewedPhotos) {
  const { projectId, sectionId } = rows[0];
  if (!article.archive?.imageKeys.length) return;
  const source = prepareArticle({ ...article, sectionId });
  if (source.unavailable) return;
  const version = articleMatchKey({ scope, projectId }, source);
  const saved = entry.articles[version];
  const match = saved?.match;
  if (saved?.id !== article.id || match?.id !== article.id ||
      !['ready', 'partial'].includes(match.state) || !Array.isArray(match.photoIds)) return;
  const keys = new Set(article.archive.imageKeys);
  const mapped = new Map();
  for (const block of article.archive.blocks) {
    if (block.type !== 'image' || !block.url) continue;
    const key = hash(block.url);
    if (keys.has(key)) mapped.set(match.imageMatches?.[key], key);
  }
  const usable = rows.filter(row => mapped.has(row.photoId) && match.photoIds.includes(row.photoId));
  const hit = usable.find(row => reviewedPhotos.has(row.photoId)) || usable[0];
  if (hit) return { id: article.id, photoId: hit.photoId, imageKey: mapped.get(hit.photoId), sectionId, manifest: saved.manifest };
}

async function verifiedHits(db, ctx, query, legacyBodies, projectId, terms) {
  const rows = await personPhotos(db, ctx, terms, projectId);
  const { names, albums, reviewedPhotos } = namedPhotos(rows, terms);
  if (!albums.size) return new Map();
  const { pairs, entries } = await preparedPairs(db, ctx.scope, albums);
  if (!pairs.length) return new Map();
  const candidates = await dao.illustratedReports(db, ctx, query, legacyBodies, projectId, names, pairs);
  const articles = new Map(candidates.map(row => [row.id, row]));
  await loadArchives(db, ctx, [...articles.values()], { persist: false, matchVersion: true });

  const hits = new Map(), pending = new Map(), pendingIds = new Set();
  async function verifyBatch() {
    if (!pending.size) return;
    const sections = new Map();
    for (const [id, rows] of pending) sections.set(id, [...new Set(rows.map(row => row.sectionId))]);
    const galleries = pending.size > 1 ? await reportGalleries(db, ctx.workspace, sections) : null;
    for (const [albumId, rows] of pending) {
      const entry = entries.get(albumId);
      const gallery = galleries?.get(albumId) ??
        await dao.albumThumbnails(db, ctx.workspace, albumId, sections.get(albumId));
      const manifest = sectionManifests(gallery);
      for (const row of rows) {
        if (row.manifest !== manifest(row.sectionId) || entry.expiresAt <= Date.now()) continue;
        const reviewed = reviewedPhotos.has(row.photoId);
        if (reviewed || !hits.has(row.id)) hits.set(row.id, { photoId: row.photoId, imageKey: row.imageKey, names, reviewed });
      }
    }
    pending.clear();
    pendingIds.clear();
  }

  for (const [albumId, group] of Map.groupBy(candidates, row => row.projectId)) {
    // Resolve an earlier copy first so a reviewed hit still skips later albums.
    if (pending.size === GALLERY_BATCH || group.some(row => pendingIds.has(row.id))) await verifyBatch();
    const entry = entries.get(albumId);
    if (!entry) continue;
    const valid = [];
    for (const [id, rows] of Map.groupBy(group, row => row.id)) {
      if (hits.get(id)?.reviewed) continue;
      const match = currentMatch(ctx.scope, entry, articles.get(id), rows, reviewedPhotos);
      if (match) valid.push(match);
    }
    if (!valid.length) continue;
    pending.set(albumId, valid);
    for (const row of valid) pendingIds.add(row.id);
  }
  await verifyBatch();
  return hits;
}

async function reportPhotoHits(db, ctx, query, legacyBodies, projectId) {
  const { url, terms } = dao.reportQuery(query);
  const possibleNames = terms.filter(word => word.length >= 2 && word.length <= 120);
  if (!url && possibleNames.length) {
    try {
      if (await canSearchPeople(db, ctx)) return await verifiedHits(db, ctx, query, legacyBodies, projectId, possibleNames);
    } catch (error) {
      // A text-only installation may not have the optional face tables.
      if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
    }
  }
  return new Map();
}

module.exports = { reportPhotoHits };
