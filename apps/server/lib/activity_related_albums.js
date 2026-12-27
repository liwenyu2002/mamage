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
const photoKey = row => hash([row.projectId, row.id, row.thumbUrl, row.sectionId, row.day, String(row.mediaVersion ?? 0)]);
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

async function sources(db, ctx, project, { assetId, background = false } = {}) {
  const projectId = project.id;
  const lock = !!assetId && !background;
  const events = await activities.list(db, ctx, { projectId, unrestricted: true, lock });
  const eligible = new Map(events.filter(e => !e.albums.some(a => a.needsReview) &&
    (background ? e.albums.some(a => a.projectId === projectId) : e.canEdit)).map(e => [e.id, e]));
  const rows = await assets.linkedArticles(db, ctx.scope, [...eligible.keys()], assetId, lock);
  await loadArchives(db, ctx, rows, { persist: !background, capture: false });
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

async function candidatePlan(db, ctx, source, targetId) {
  if (!source.archive) return { targets: [], window: null };
  const targets = (await dao.targets(db, ctx, source, targetId ? [targetId] : undefined))
    .filter(target => compatibleTarget(source, target));
  const anchor = source.day || source.publishedAt;
  let window = null;
  const nearby = anchor && source.archive.blocks.filter(b => b.type === 'image' && b.url).length >= 2
    ? targets.filter(t => !t.day || (days(t.day, anchor) >= -(source.day ? 3 : AFTER) &&
        days(t.day, anchor) <= (source.day ? 3 : BEFORE))) : [];
  let photos = new Map();
  if (nearby.length) {
    window = { anchor, before: source.day ? 3 : AFTER, after: source.day ? 3 : BEFORE,
      dated: nearby.filter(t => t.day).map(t => t.projectId) };
    photos = await dao.photoRevisions(db, ctx, nearby.map(t => t.projectId), window);
  }
  return { window, targets: targets.map(target => {
    const { count = 0, checksum, total } = photos.get(target.projectId) || {};
    return { ...target, photoCount: Number(count),
      candidateVersion: hash([targetKey(target), target.eventId, target.eventDay, target.albumDay,
        Number(count), checksum == null ? null : String(checksum), total == null ? null : String(total)]) };
  }) };
}

// Compare changed albums only. Preserve the photo budget across each job;
// unprocessed albums stay eligible for the next poll instead of being cached as misses.
function scanBatch(source, changed, cached) {
  const distance = target => target.day ? Math.abs(days(target.day, source.day || source.publishedAt)) : Infinity;
  // Drain unseen albums before retries, then retry the oldest failure first.
  const retry = t => cached.failures?.[t.projectId]?.version === t.candidateVersion
    ? cached.failures[t.projectId].retryAt : 0;
  const ordered = [...changed].sort((a, b) =>
    retry(a) - retry(b) || distance(a) - distance(b) || a.projectId - b.projectId);
  let used = 0;
  return ordered.filter(target => {
    if (target.photoCount < 2) return true;
    if (used && used + target.photoCount > dao.PHOTO_SCAN_LIMIT) return false;
    used += target.photoCount;
    return true;
  });
}

async function discover(db, ctx, source, { targets, window }, match, readImage, signal) {
  const text = articleBody(source.archive.blocks.map(b => b.text || '').join('\n'));
  const sentences = text.split(/[\n。！？；]+/).filter(Boolean);
  const results = new Map();
  const failed = new Set();
  for (const target of targets) {
    if (matchesText(source, target, sentences)) {
      results.set(target.projectId, { projectId: target.projectId, candidateVersion: target.candidateVersion, photos: [] });
    }
  }

  const albums = new Map(targets.filter(t => t.photoCount >= 2).map(t => [t.projectId, { ...t, photos: [] }]));
  const rows = await dao.photos(db, ctx, [...albums.keys()], { window });
  const byId = new Map();
  for (const photo of rows) {
    albums.get(photo.projectId).photos.push(photo);
    byId.set(photo.id, photo);
  }
  const matches = rows.length ? await match({
    scope: ctx.scope, article: source, albums: [...albums.values()],
    readImage: (scope, url, imageSignal) => readImage(scope, url, imageSignal, source.id), signal,
    onIncomplete: projectId => {
      if (albums.has(projectId)) failed.add(projectId);
      else for (const id of albums.keys()) failed.add(id);
    },
  }) : [];
  for (const { projectId, photoIds } of matches) {
    const photos = [...new Set(photoIds)].filter(id => byId.get(id)?.projectId === projectId)
      .map(id => ({ id, key: photoKey(byId.get(id)) }));
    if (photos.length >= 2) results.set(projectId, {
      projectId, candidateVersion: albums.get(projectId).candidateVersion, photos,
    });
  }
  signal.throwIfAborted();
  return { results, failed };
}

function scanResult(scan, source) {
  if (scan?.fingerprint !== source.fingerprint) return {};
  const result = parsed(scan.matches, {});
  // Legacy scans had no per-album version; they are filled once on the next visit.
  return result?.versions ? result : {};
}

async function visible(db, ctx, source, cached, targets, forReview = false) {
  const live = new Map(targets.map(t => [t.projectId, t]));
  const matches = (cached.items || []).filter(m => m.candidateVersion && live.get(m.projectId)?.candidateVersion === m.candidateVersion);
  if (!matches.length) return [];
  const ids = matches.flatMap(m => m.photos.map(p => p.id));
  const rows = await dao.photos(db, ctx, matches.map(m => m.projectId), { ids, lock: forReview });
  const evidence = new Map(rows.map(p => [p.id, p]));
  return matches.flatMap(item => {
    const target = live.get(item.projectId);
    if (item.photos.some(p => !evidence.has(p.id) || photoKey(evidence.get(p.id)) !== p.key)) return [];
    const version = hash([source.fingerprint, item]);
    if (forReview) return [{ ...target, version }];
    const previews = item.photos.slice(0, 3).map(({ id }) => ({
      id, thumbUrl: buildMediaUrl(evidence.get(id).thumbUrl, { userId: ctx.workspace.userId, photoId: id }),
    }));
    return [{ assetId: source.id, projectId: target.projectId, title: target.title,
      day: target.day, count: item.photos.length, version, previews }];
  });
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
  const [source] = await sources(db, ctx, projects.get(projectId), { assetId });
  if (!source) throw stale();
  const scan = (await dao.scans(db, projectId, [assetId], true)).get(assetId);
  const { targets } = await candidatePlan(db, ctx, source, targetId);
  const [target] = await visible(db, ctx, source, scanResult(scan, source), targets, true);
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

// The router and the leader worker are constructed independently.
const scanners = new WeakMap();
function createRelatedAlbums({ pool, readImage, match }) {
  if (!scanners.has(pool)) scanners.set(pool, { busy: false });
  const scanner = scanners.get(pool);
  if (!match) {
    scanner.match ??= createRelatedMatcher();
    match = scanner.match;
  }

  async function run(ctx, { source, key, plan, batch, cached }) {
    try {
      let result;
      try {
        result = await discover(pool, ctx, source, { ...plan, targets: batch }, match, readImage, AbortSignal.timeout(90000));
      } catch (error) {
        console.warn('[activity-album-scan]', error.code || error.name);
        result = { results: new Map(), failed: new Set(batch.map(t => t.projectId)) };
      }
      const checkedAt = Date.now();
      const versions = {}, failures = {};
      const previous = new Map((cached.items || []).map(item => [item.projectId, item]));
      const scanned = new Set(batch.map(t => t.projectId));
      const items = [];
      for (const target of plan.targets) {
        const { projectId: id, candidateVersion: version } = target;
        if (scanned.has(id)) {
          versions[id] = version;
          if (result.failed.has(id)) failures[id] = { version, retryAt: checkedAt + RETRY_MS };
          const found = result.results.get(id);
          if (found) items.push(found);
        } else if (cached.versions?.[id] === version) {
          versions[id] = version;
          if (cached.failures?.[id]?.version === version) failures[id] = cached.failures[id];
          if (previous.has(id)) items.push(previous.get(id));
        }
      }
      items.sort((a, b) => b.photos.length - a.photos.length || a.projectId - b.projectId);
      const nextRun = Math.min(checkedAt + SCAN_TTL_MS, ...Object.values(failures).map(failure => failure.retryAt));
      await dao.finish(pool, source, key, { items, versions, failures }, nextRun);
    } catch (error) {
      console.warn('[activity-album-scan-cache]', error.code || error.name);
    } finally { scanner.busy = false; }
  }

  async function schedule(ctx, projectId, background) {
    let job;
    try {
      const response = await withTransaction(pool, async db => {
        let project;
        if (background) {
          // Recheck the native binding after the local pass. No shared or private albums.
          project = await assets.project(db, projectId);
          const { orgId, unitId } = ctx.workspace;
          if (!project || project.restricted_to_user_id != null ||
              Number(project.organization_id) !== orgId || Number(project.unit_id) !== unitId) return;
        } else {
          project = await authorize(db, ctx, projectId, false);
        }
        const articles = await sources(db, ctx, project, { assetId: background?.assetId, background: !!background });
        const scans = await dao.scans(db, projectId, articles.map(a => a.id));
        const suggestions = [];
        let pending = false;
        let retryAt = Infinity;
        for (const source of articles) {
          const scan = scans.get(source.id);
          const cached = scanResult(scan, source);
          const now = Date.now();
          if (scan?.fingerprint === source.fingerprint && scan.next_run > now && scan.matches == null) {
            pending = true;
            continue;
          }
          const plan = await candidatePlan(db, ctx, source);
          if (!background) suggestions.push(...await visible(db, ctx, source, cached, plan.targets));
          if (scan?.fingerprint === source.fingerprint && scan.next_run > now &&
              cached.running) {
            pending = true;
            continue;
          }
          const changed = plan.targets.filter(({ projectId: id, candidateVersion: version }) => {
            if (cached.versions?.[id] !== version) return true;
            const failure = cached.failures?.[id];
            if (failure?.version !== version) return false;
            if (failure.retryAt <= now) return true;
            retryAt = Math.min(retryAt, failure.retryAt);
            return false;
          });
          if (!changed.length) continue;
          pending = true;
          if (!scanner.busy && (!background || background.active())) {
            job = { source, key: randomUUID(), plan, batch: scanBatch(source, changed, cached), cached };
            scanner.busy = true;
            if (!await dao.claim(db, source, job.key, now, scan?.scan_key)) {
              job = null;
              scanner.busy = false;
            }
          }
        }
        return { pending, suggestions, scope: ctx.scope, ...(Number.isFinite(retryAt) && { retryAfterMs: Math.max(1, retryAt - Date.now()) }) };
      });
      if (background) {
        if (job) await run(ctx, job);
        return !!job;
      }
      if (job) setImmediate(() => run(ctx, job));
      return response;
    } catch (error) {
      if (job) scanner.busy = false;
      throw error;
    }
  }

  async function prepare({ orgId, unitId, projectId, assetId, reports }, active = () => true) {
    if (!active() || scanner.busy || !orgId || !unitId || !projectId || !assetId) return false;
    const workspace = { enabled: true, role: 'viewer', orgId, unitId, userId: null };
    return schedule({ scope: `${orgId}:${unitId}`, workspace, reports }, projectId, { assetId, active });
  }

  return { suggest: (ctx, projectId) => schedule(ctx, projectId), prepare, review };
}

module.exports = { createRelatedAlbums };
