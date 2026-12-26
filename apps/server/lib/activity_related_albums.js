const { randomUUID } = require('node:crypto');
const { withTransaction } = require('./db_transaction');
const { buildMediaUrl } = require('./media_access');
const { hash, parsed, invalid } = require('./wechat_monitor_content');
const { id } = require('./activity_values');
const { loadArchives } = require('./activity_article_archive');
const { articleBody } = require('./activity_web_policy');
const { BEFORE, AFTER, mentionsAlbum } = require('./activity_candidates');
const { createRelatedMatcher } = require('./activity_related_photos');
const activities = require('./activity_assets');
const assets = require('./queries/activity_assets');
const dao = require('./queries/activity_related_albums');

const RETRY_MS = 5 * 60_000;
const SCAN_TTL_MS = 12 * 3600_000;

const stale = () => invalid('ACTIVITY_CHANGED', '相册或文章已变化，请刷新后再试', 409);
// A first approval can create the target's event. Other stories keep their
// evidence, but an open confirmation must still see the new destination.
const targetKey = row => hash([row.projectId, row.title, row.day, row.eventName || row.title]);
const photoKey = row => hash([row.projectId, row.id, row.thumbUrl, row.sectionId, row.day]);
const days = (a, b) => (Date.parse(a) - Date.parse(b)) / 86400000;
const nameKey = value => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function compatibleTarget(source, target) {
  if (source.day && target.day && source.day.slice(0, 4) !== target.day.slice(0, 4)) return false;
  if (target.eventDay && ((target.albumDay && target.albumDay !== target.eventDay) ||
      (source.eventDay && source.eventDay !== target.eventDay))) return false;
  return !target.eventName || nameKey(target.eventName) === nameKey(target.title) ||
    Boolean(source.eventDay && source.eventDay === target.eventDay && nameKey(source.eventName) === nameKey(target.eventName));
}

function hasExplicitDay(sentence, day) {
  const dates = sentence.normalize('NFKC').matchAll(/(?<!\d)(\d{4})(?:年(\d{1,2})月(\d{1,2})[日号]|[./-](\d{1,2})[./-](\d{1,2})(?!\d))/g);
  return [...dates].some(([, year, month, date, isoMonth, isoDate]) =>
    [year, (month || isoMonth).padStart(2, '0'), (date || isoDate).padStart(2, '0')].join('-') === day);
}

function matchesText(source, target, sentences) {
  if (!target.day || (source.eventDay && source.eventDay !== target.day)) return false;
  // A month and day can borrow a year only from the source occurrence or
  // the existing publication window, never from an otherwise unrelated target.
  const dated = source.day || source.publishedAt ? sentences : sentences.filter(s => hasExplicitDay(s, target.day));
  return mentionsAlbum(target, source, dated);
}

async function authorize(db, ctx, projectId, write) {
  const project = await activities.album(db, ctx, projectId, write);
  if (!activities.canSuggestAlbums(ctx, project)) throw invalid('ACTIVITY_ADMIN_ONLY', '需要工作空间管理权限', 403);
  return project;
}

async function sources(db, ctx, project, assetId) {
  const projectId = project.id;
  const events = await activities.list(db, ctx, { projectId, unrestricted: true, lock: !!assetId });
  const eligible = new Map(events.filter(e => e.canEdit && !e.albums.some(a => a.needsReview)).map(e => [e.id, e]));
  const rows = await assets.linkedArticles(db, ctx.scope, [...eligible.keys()], assetId, !!assetId);
  await loadArchives(db, ctx, rows);
  const fallback = !project.albumDate && rows.some(a => !eligible.get(a.eventId).date)
    ? await dao.captureDay(db, ctx, projectId) : null;
  return rows.filter(a => a.archive?.blocks.length || a.illustrationUrls?.length || (a.intelId && !a.stale)).map(article => {
    const event = eligible.get(article.eventId);
    const day = event.date || project.albumDate || fallback;
    if (!article.archive && article.illustrationUrls?.length) {
      article.archive = { partial: true, blocks: article.illustrationUrls.map(url => ({ type: 'image', url })) };
    }
    const fingerprint = hash([2, ctx.scope, projectId, event.id, event.name, event.date, day, event.albums, article.id, article.title,
      article.publishedAt, article.url, article.revisionId, article.intelId, article.webId,
      article.archive?.blocks, article.archive?.imageKeys]);
    return { ...article, projectId, day, eventDay: event.date, eventName: event.name, fingerprint };
  });
}

// Date narrows the thumbnail search, but is never evidence by itself.
async function discover(db, ctx, source, match, readImage, signal) {
  const targets = (await dao.targets(db, ctx, source)).filter(target => compatibleTarget(source, target));
  const blocks = source.archive.blocks;
  const text = articleBody(blocks.map(b => b.text || '').join('\n'));
  const sentences = text.split(/[\n。！？；]+/).filter(Boolean);
  const results = new Map();
  let incomplete = false;
  for (const target of targets) {
    if (matchesText(source, target, sentences)) {
      results.set(target.projectId, { projectId: target.projectId, key: targetKey(target), photos: [] });
    }
  }

  const anchor = source.day || source.publishedAt;
  if (anchor && blocks.filter(b => b.type === 'image' && b.url).length >= 2) {
    const before = source.day ? 3 : AFTER, after = source.day ? 3 : BEFORE;
    const distance = target => target.day ? Math.abs(days(anchor, target.day)) : Infinity;
    const nearby = targets.filter(t => !t.day || (days(t.day, anchor) >= -before && days(t.day, anchor) <= after))
      .sort((a, b) => distance(a) - distance(b));
    const albums = new Map(nearby.map(t => [t.projectId, { ...t, photos: [] }]));
    const dated = nearby.filter(t => t.day).map(t => t.projectId);
    const rows = await dao.photos(db, ctx, [...albums.keys()], { window: { anchor, before, after, dated } });
    const byId = new Map();
    for (const photo of rows) {
      albums.get(photo.projectId).photos.push(photo);
      byId.set(photo.id, photo);
    }
    const matches = rows.length ? await match({
      scope: ctx.scope, article: source, albums: [...albums.values()],
      readImage: (scope, url, imageSignal) => readImage(scope, url, imageSignal, source.id), signal,
      onIncomplete: () => { incomplete = true; },
    }) : [];
    for (const { projectId, photoIds } of matches) {
      const photos = [...new Set(photoIds)].filter(id => byId.get(id)?.projectId === projectId)
        .map(id => ({ id, key: photoKey(byId.get(id)) }));
      if (photos.length >= 2) results.set(projectId, { projectId, key: targetKey(albums.get(projectId)), photos });
    }
  }
  signal.throwIfAborted();
  return { matches: [...results.values()].sort((a, b) => b.photos.length - a.photos.length), incomplete };
}

// Treat the cache as hints only. Revalidate visibility, binding, dismissal,
// edition and photo membership both for display and on final confirmation.
function scanResult(scan) {
  const result = parsed(scan.matches, []);
  return Array.isArray(result?.items) ? result : { items: Array.isArray(result) ? result : [] };
}

async function visible(db, ctx, source, scan, targetId) {
  const suggestions = [];
  let invalidated = false;
  if (!scan || scan.fingerprint !== source.fingerprint || scan.next_run <= Date.now()) return { suggestions, invalidated };
  const matches = scanResult(scan).items.filter(m => !targetId || m.projectId === targetId);
  if (!matches.length) return { suggestions, invalidated };
  const targets = await dao.targets(db, ctx, source, matches.map(m => m.projectId));
  const live = new Map(targets.map(t => [t.projectId, t]));
  const ids = matches.flatMap(m => m.photos.map(p => p.id));
  const rows = await dao.photos(db, ctx, [...live.keys()], { ids, lock: !!targetId });
  const evidence = new Map(rows.map(p => [p.id, p]));
  for (const item of matches) {
    const target = live.get(item.projectId);
    if (!target) continue; // A dismissal or access change does not warrant another scan.
    if (!compatibleTarget(source, target) || targetKey(target) !== item.key ||
        item.photos.some(p => !evidence.has(p.id) || photoKey(evidence.get(p.id)) !== p.key)) {
      invalidated = true;
      continue;
    }
    const version = hash([source.fingerprint, item, target.eventId, target.eventDay, target.albumDay]);
    if (targetId) suggestions.push({ ...target, version });
    else {
      const previews = item.photos.slice(0, 3).map(({ id }) => ({
        id, thumbUrl: buildMediaUrl(evidence.get(id).thumbUrl, { userId: ctx.workspace.userId, photoId: id }),
      }));
      suggestions.push({ assetId: source.id, projectId: target.projectId, title: target.title,
        day: target.day, count: item.photos.length, version, previews });
    }
  }
  return { suggestions, invalidated };
}

async function review(db, ctx, projectId, assetId, body) {
  const targetId = id(body.projectId);
  if (targetId === projectId || !['link', 'dismiss'].includes(body.action) || typeof body.version !== 'string') {
    throw invalid('INVALID_SUGGESTION', '请选择有效的相册和操作');
  }
  // Serialize reciprocal confirmations in the same project order.
  const projects = new Map();
  for (const key of [projectId, targetId].sort((a, b) => a - b)) {
    projects.set(key, await authorize(db, ctx, key, true));
  }
  const [source] = await sources(db, ctx, projects.get(projectId), assetId);
  if (!source) throw stale();
  const scan = (await dao.scans(db, projectId, [assetId], true)).get(assetId);
  const { suggestions: [target] } = await visible(db, ctx, source, scan, targetId);
  if (!target || target.version !== body.version) throw stale();
  if (body.action === 'link') {
    let { eventId } = target;
    if (eventId) {
      const event = await activities.getEvent(db, ctx, eventId, true);
      if (event.albums.length !== 1 || event.albums[0].projectId !== targetId || event.albums[0].sectionId != null ||
          event.name !== target.eventName || event.date !== target.eventDay) throw stale();
    } else {
      if (await assets.hasBinding(db, targetId)) throw stale();
      ({ id: eventId } = await activities.attach(db, ctx, targetId, { name: target.title, date: target.day }));
    }
    await dao.copyArticle(db, ctx, source, eventId);
  }
  await assets.record(db, ctx, source.eventId, body.action + '_album', { assetId, projectId: targetId });
  return { ok: true };
}

function createRelatedAlbums({ pool, readImage, match = createRelatedMatcher() }) {
  // At most one comparison in this process. Other readers can use completed
  // results immediately and poll for the remaining work while the page is open.
  let busy = false;

  function store(source, key, items, incomplete) {
    const checkedAt = Date.now();
    return dao.finish(pool, source, key, { items, checkedAt, incomplete },
      checkedAt + (incomplete ? RETRY_MS : SCAN_TTL_MS));
  }

  async function run(ctx, { source, key }) {
    try {
      const { matches, incomplete } = source.archive
        ? await discover(pool, ctx, source, match, readImage, AbortSignal.timeout(90000)) : { matches: [] };
      await store(source, key, matches, incomplete);
    } catch (error) {
      console.warn('[activity-album-scan]', error.code || error.name);
      await store(source, key, [], true).catch(() => {});
    } finally { busy = false; }
  }

  async function suggest(ctx, projectId) {
    let job;
    try {
      const response = await withTransaction(pool, async db => {
        const project = await authorize(db, ctx, projectId, false);
        const articles = await sources(db, ctx, project);
        const scans = await dao.scans(db, projectId, articles.map(a => a.id));
        const suggestions = [];
        let pending = false;
        let retryAt = Infinity;
        for (const source of articles) {
          const scan = scans.get(source.id);
          const now = Date.now();
          let invalidatedScanKey;
          if (scan?.fingerprint === source.fingerprint && scan.next_run > now) {
            if (scan.matches == null) {
              pending = true;
              continue;
            }
            const cached = scanResult(scan);
            const live = await visible(db, ctx, source, scan);
            suggestions.push(...live.suggestions);
            if (cached.incomplete) retryAt = Math.min(retryAt, scan.next_run);
            if (live.invalidated) {
              const due = Math.min(scan.next_run, cached.checkedAt + RETRY_MS);
              if (due <= now) invalidatedScanKey = scan.scan_key;
              else if (due > now) retryAt = Math.min(retryAt, due);
            }
            if (!invalidatedScanKey) continue;
          }
          pending = true;
          if (!busy) {
            busy = true;
            job = { source, key: randomUUID() };
            if (!await dao.claim(db, source, job.key, now, invalidatedScanKey)) {
              job = null;
              busy = false;
            }
          }
        }
        return { pending, suggestions, ...(Number.isFinite(retryAt) && { retryAfterMs: Math.max(1, retryAt - Date.now()) }) };
      });
      if (job) setImmediate(() => run(ctx, job));
      return response;
    } catch (error) {
      if (job) busy = false;
      throw error;
    }
  }

  return { suggest, review };
}

module.exports = { createRelatedAlbums };
