const { mapConcurrent } = require('./editor_shared/mapConcurrent.mjs');
const { chinaDay } = require('./activity_candidates');
const { fetchDiscoveryArticle } = require('./activity_web_publication');
const { createSourceBackoff } = require('./activity_web_backoff');
const { publicUrl } = require('./activity_web_source');
const { buildQuery, isDuplicate, assess, linkKey, textCopies } = require('./activity_web_policy');
const { nextPoll, recentPublication, createScheduler } = require('./activity_web_schedule');
const { configuredWebScopes, providerOptions } = require('./activity_web_config');
const { createDeepseek } = require('./activity_web_deepseek');
const dao = require('./queries/activity_web');
const { isRejectedEdition } = require('./activity_web_feedback');
const { albumSample, albumDay } = require('./queries/activity_web_album');
const { albumContext, datedEvent, evidenceRecord, evidenceRefs, readRefs, supportFor } = require('./activity_web_context');
const { MAX_VISUAL_IMAGES, visualMatches } = require('./activity_web_visual');

const MAX_PAGES = 4;
const MAX_JOBS = 3;
const VISUAL_RETRY_MS = 30 * 60 * 1000;
const MAX_VISUAL_RETRIES = 3;
const sourceBackoff = createSourceBackoff();

function galleryUrls(row) {
  return new Set((row.imageUrls || row.blocks?.filter(block => block.type === 'image').map(block => block.url) || [])
    .map(linkKey).filter(Boolean));
}

function independentGallery(row, refs, copies) {
  if (!refs.length) return false;
  const current = galleryUrls(row);
  const oldRefs = new Set();
  for (const prior of copies) {
    const urls = galleryUrls(prior);
    if (current.size && [...current].every(url => urls.has(url))) return false;
    for (const ref of evidenceRefs(prior.photoRefs)) oldRefs.add(ref);
  }
  return refs.some(ref => !oldRefs.has(ref));
}

function newApproval(job, previous, now) {
  if (!(job.approvalAt > job.lastSuccess)) return false;
  return previous.some(item => item.assetId != null && item.state === 'linked' &&
    Number(item.approvedAt) === job.approvalAt && item.plainText?.trim() &&
    recentPublication(item.publishedAt, job.lastSuccess, now) &&
    !known(item, previous.filter(other => other !== item)));
}

function known(row, previous) {
  // Compare both the independently bounded review history and discovery history.
  return isDuplicate(row, previous.slice(0, 60)) || isDuplicate(row, previous.slice(60));
}

function anchoredPhotos({ photos, repeated, steps, inOrder }) {
  return photos >= 2 && (repeated || steps >= 2 || inOrder);
}

async function discover({ db, job, event, context, photos, query, history, now, provider, fetchArticle, comparePhotos, backoff, active }) {
  const { previous, confirmed } = history;
  const results = await provider.search(query);
  const candidates = [];
  for (const result of results) {
    let url;
    try { url = publicUrl(result.url).href; } catch { continue; }
    if (backoff.pending(job.scope, linkKey(url), now) || known({ url }, previous) || isDuplicate({ url }, candidates)) continue;
    // Search snippets and provider-rendered text are not evidence. Verify against
    // the publisher's page and preserve the block order from that same response.
    candidates.push({ url, title: result.title, publishedAt: result.publishedAt || null });
  }
  const links = await dao.unseen(db, job, candidates);
  if (!links.length || !active()) return [];
  // Always read the top two. Rotate the rest independently of the odd/even
  // abbreviation cycle, so an alternate name cannot lose all of its top hits.
  const tail = links.slice(2);
  const start = (Math.floor(job.round / 2) + job.failures) * (MAX_PAGES - 2) % (tail.length || 1);
  const ordered = [...links.slice(0, 2), ...tail.slice(start), ...tail.slice(0, start)];
  const read = async row => {
    if (!active()) return;
    try {
      const { blocks, partial, layout, title: sourceTitle, publishedAt: sourceDay } = await fetchArticle(row, { now });
      const title = row.title || sourceTitle;
      if (!title?.trim() || title.length > 255) return;
      if (sourceDay && sourceDay > chinaDay(now)) return { skipped: true };
      const plainText = blocks.map(b => b.text).filter(Boolean).join('\n');
      const publishedAt = sourceDay || (row.publishedAt <= chinaDay(now) ? row.publishedAt : null);
      if (plainText) return { ...row, title, blocks, partial, plainText, layout, publishedAt, sourceDated: Boolean(sourceDay) };
    } catch (error) {
      backoff.defer(job.scope, linkKey(row.url), error, now);
    }
  };
  const fetched = await mapConcurrent(ordered.slice(0, MAX_PAGES), 2, read);
  // URL-only results can be index pages. Fill vacant slots from the same
  // search, without sending extra queries or increasing the image budget.
  const vacancies = MAX_PAGES - fetched.filter(page => page?.plainText).length;
  if (active() && vacancies && ordered.length > MAX_PAGES && ordered.every(row => row.title === '')) {
    const spare = ordered.slice(MAX_PAGES, MAX_PAGES + vacancies)
      .filter(row => !backoff.pending(job.scope, linkKey(row.url), now));
    fetched.push(...await mapConcurrent(spare, 2, read));
  }
  if (!active()) return [];
  if (!fetched.some(Boolean)) throw Error('NO_READABLE_PAGES');
  const pages = fetched.filter(page => page && !page.skipped);
  if (!pages.length) return [];
  // Compare all pages in a single bounded local batch. No query contains an
  // image, OCR fragment, path or photographer. Image outages leave text intact.
  let matches = new Map();
  const incomplete = new Set();
  const onIncomplete = url => {
    if (url) incomplete.add(url);
    else for (const page of pages) incomplete.add(page.url);
  };
  if (context.byId.size && pages.some(p => p.blocks.some(b => b.type === 'image'))) {
    try {
      matches = await comparePhotos({ scope: job.scope, projectId: job.projectId, sectionId: job.sectionId,
        photos, pages, active, onIncomplete });
    } catch { onIncomplete(); }
  }
  if (!active()) return [];
  // Compare reprints before choosing a source. A copy can have a different
  // gallery, so its images and local references must stay with its own URL.
  const rejected = job.eventId && [...matches.values()].some(ids => ids.length >= 2)
    ? await dao.rejectedEditions(db, job) : [];
  if (!active()) return [];
  const sources = pages.map(row => ({
    row,
    ...supportFor(context, row.plainText, matches.get(row.url) || [], event.date),
  })).filter(({ row, refs, signals }) => !rejected.length || !isRejectedEdition(event, {
    ...row, imageCount: row.blocks.filter(block => block.type === 'image').length, discoveredAt: now,
  }, { refs, signals }, rejected));
  if (!sources.length) return [];
  sources.sort((a, b) => Number(anchoredPhotos(b.signals)) - Number(anchoredPhotos(a.signals)) ||
    b.signals.photos - a.signals.photos || Number(b.signals.inOrder) - Number(a.signals.inOrder) ||
    Number(Boolean(a.row.partial)) - Number(Boolean(b.row.partial)));
  const evidence = sources.map(({ row: { title, plainText, publishedAt }, signals }) =>
    ({ title, plainText, publishedAt, ...(signals.photos && { signals }) }));
  const verdicts = await provider.verify(event, confirmed, evidence);
  const accepted = [];
  for (const vote of verdicts.toSorted((a, b) => a.index - b.index)) {
    const source = sources[vote.index];
    if (!source) continue;
    const { row, refs, signals } = source;
    const decision = assess(event, confirmed, row, vote, signals);
    if (!decision) continue;
    const copies = [...textCopies(row, previous), ...textCopies(row, accepted)];
    if (copies.length && !independentGallery(row, refs, copies)) continue;
    const inferredDate = !job.event.date && event.date;
    const recordPhotos = context.byId.size > 0 && row.blocks.some(block => block.type === 'image');
    const photoEvidence = recordPhotos || refs.length || inferredDate ? evidenceRecord(context, refs) : null;
    if (photoEvidence && copies.length) photoEvidence.textCopy = true;
    if (photoEvidence && incomplete.has(row.url)) {
      photoEvidence.retryAt = now + VISUAL_RETRY_MS;
      photoEvidence.retryCount = 0;
    }
    accepted.push({ ...row, novel: !copies.length, evidence: vote.evidence,
      ...(photoEvidence && { photoRefs: refs, photoEvidence }) });
  }
  return accepted;
}

async function refreshPhotoEvidence(db, job, context, photos, event, comparePhotos, now, active) {
  if (!job.lastSuccess || !context.byId.size || !active()) return { changes: [], more: false };
  const { sample } = evidenceRecord(context, []);
  const queued = await dao.refreshableCandidates(db, job, sample, now);
  const pages = queued.slice(0, 2);
  if (!pages.length || !active()) return { changes: [], more: false };
  let matches = new Map();
  const incomplete = new Set();
  const onIncomplete = url => {
    if (url) incomplete.add(url);
    else for (const page of pages) incomplete.add(page.url);
  };
  try {
    matches = await comparePhotos({ scope: job.scope, projectId: job.projectId, sectionId: job.sectionId,
      photos, pages, active, onIncomplete });
  } catch { onIncomplete(); }
  if (!active()) return { changes: [], more: false };
  const changes = pages.map(row => {
    // On a missing visual result keep only evidence still pinned to the current photo version.
    const ids = incomplete.has(row.url) ? readRefs(context, row.photoRefs) : matches.get(row.url) || [];
    const { refs } = supportFor(context, row.plainText, ids, event.date);
    const evidence = evidenceRecord(context, refs);
    if (row.photoRefs?.textCopy === true) evidence.textCopy = true;
    if (incomplete.has(row.url)) {
      const previous = row.photoRefs?.sample === sample ? Number(row.photoRefs.retryCount) || 0 : 0;
      evidence.retryCount = previous + 1;
      if (evidence.retryCount < MAX_VISUAL_RETRIES) evidence.retryAt = now + VISUAL_RETRY_MS;
    }
    return { reportKey: row.reportKey, evidence };
  });
  return { changes, more: queued.length > pages.length };
}

function jobVisualBudget(comparePhotos) {
  let remaining = MAX_VISUAL_IMAGES;
  return async (input, limit = remaining) => {
    const imageBudget = Math.min(remaining, limit);
    if (!imageBudget) {
      input.onIncomplete?.();
      return new Map();
    }
    let slots = imageBudget;
    try {
      return await comparePhotos({ ...input, imageBudget, onImageSlots: count => {
        if (Number.isInteger(count) && count >= 0 && count <= imageBudget) slots = count;
      } });
    } finally { remaining -= slots; }
  };
}

// The scheduler passes its locked connection. No fetch or image comparison
// runs inside this transaction.
async function evidenceTransaction(db, write) {
  await db.beginTransaction();
  try {
    await write();
    await db.commit();
  } catch (error) { await db.rollback(); throw error; }
}

async function runBatch({ db, scopes, provider, active = () => true, clock = Date.now,
  fetchArticle = fetchDiscoveryArticle, comparePhotos = visualMatches, backoff = sourceBackoff, logger = console }) {
  backoff.prune(clock());
  const stats = { searched: 0, added: 0, failed: 0 };
  for (const [scope, config] of scopes) {
    if (!active()) break;
    const legacy = await dao.legacyPhotoEvidence(db, scope);
    if (legacy.length && active()) await evidenceTransaction(db, () => dao.normalizePhotoEvidence(db, scope, legacy));
    const batchNow = clock();
    const budget = await dao.remaining(db, scope, chinaDay(batchNow), config.dailyLimit);
    const jobs = await dao.targets(db, scope, config, { now: batchNow, limit: MAX_JOBS, localOnly: !budget });
    for (const job of jobs) {
      if (!active()) return stats;
      let now = clock();
      if (job.inherited) {
        await dao.inheritBoundPoll(db, job, now);
      }
      const remaining = job.due !== false && budget && await dao.remaining(db, scope, chinaDay(now), config.dailyLimit);
      if (!remaining && !job.localDue && !job.photoChanged) continue;
      const photos = await albumSample(db, job);
      const needsDay = photos.length && (!job.event.date || remaining);
      const context = albumContext(photos, needsDay ? await albumDay(db, job) : null);
      const event = datedEvent(job.event, context);
      const history = remaining && active() ? await dao.history(db, job) : null;
      const query = history ? buildQuery(event, history.confirmed, job.round, context) : null;
      const approved = history && newApproval(job, history.previous, now);
      const canSearch = remaining && (!job.approvalOnly || approved);
      const compareInJob = jobVisualBudget(comparePhotos);
      const compareEarlier = input => compareInJob(input, query && canSearch ? MAX_VISUAL_IMAGES / 2 : MAX_VISUAL_IMAGES);
      const { changes, more } = await refreshPhotoEvidence(db, job, context, photos, event, compareEarlier, now, active);
      if ((changes.length || job.localDue) && active()) {
        let current;
        await evidenceTransaction(db, async () => {
          [current] = await dao.targets(db, scope, config, { projectId: job.projectId, eventId: job.eventId });
          if (!active() || current?.fingerprint !== job.fingerprint || current.photoId !== job.photoId) return;
          if (changes.length) await dao.savePhotoEvidence(db, job, changes);
          if (job.localDue && job.pollFingerprint && !more) await dao.markVisualProgress(db, job, now);
        });
        if (current?.fingerprint !== job.fingerprint || current.photoId !== job.photoId) continue;
      }
      if (!canSearch || !active()) continue;
      let accepted = [];
      job.noQuery = !query;
      if (query && active()) {
        const startedAt = clock();
        if (chinaDay(startedAt) !== chinaDay(now) &&
            !await dao.remaining(db, scope, chinaDay(startedAt), config.dailyLimit)) break;
        now = startedAt;
        if (!active()) return stats;
        await dao.reserve(db, job, now);
        if (!active()) return stats;
        stats.searched++;
        try {
          accepted = await discover({ db, job, event, context, photos, query, history, now, provider, fetchArticle, comparePhotos: compareInJob, backoff, active });
          // Search-provider dates and new galleries on old text are not publication events.
          if (job.lastSuccess && accepted.some(row =>
            row.novel && row.sourceDated && recentPublication(row.publishedAt, job.lastSuccess, now))) {
            job.lastNovelAt = now;
          }
          if (job.lastSuccess && approved) {
            job.lastNovelAt = Math.max(job.lastNovelAt, job.approvalAt);
          }
          job.round++;
          job.lastSuccess = now;
          job.failures = 0;
        } catch (error) {
          stats.failed++;
          job.failures = Math.min(7, job.failures + 1);
          const code = /^(HTTP_\d{3}|TIMEOUT|REQUEST_FAILED)$/.test(error.code) ? error.code : 'DISCOVERY_FAILED';
          logger.error('[activity-web]', code);
        }
      }
      if (!active()) return stats;
      const [current] = await dao.targets(db, scope, config, { projectId: job.projectId, eventId: job.eventId });
      if (current?.fingerprint !== job.fingerprint) continue;
      const seed = [scope, job.projectId, job.eventId].join(':');
      const next = nextPoll({ now, createdAt: job.createdAt, lastNovelAt: job.lastNovelAt, failures: job.failures, seed });
      await dao.finish(db, job, now, next, accepted, !!query);
      stats.added += accepted.length;
    }
  }
  return stats;
}

let instance;
function start(isLeader) {
  if (instance) return;
  const scopes = configuredWebScopes();
  if (!scopes.size) return;
  instance = createScheduler({
    pool: require('../db').pool, isLeader,
    runBatch: async context => {
      const provider = createDeepseek(await providerOptions());
      return runBatch({ ...context, scopes, provider });
    },
  });
  instance.start();
}

module.exports = { runBatch, start, stop: () => instance?.stop() };
