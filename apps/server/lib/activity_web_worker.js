const { mapConcurrent } = require('./editor_shared/mapConcurrent.mjs');
const { chinaDay } = require('./activity_candidates');
const { fetchWebContent } = require('./activity_article_content');
const { publicUrl } = require('./activity_web_source');
const { buildQuery, isDuplicate, assess } = require('./activity_web_policy');
const { nextPoll, createScheduler } = require('./activity_web_schedule');
const { configuredWebScopes, deepseekKey } = require('./activity_web_config');
const { createDeepseek } = require('./activity_web_deepseek');
const dao = require('./queries/activity_web');
const { isRejectedEdition } = require('./activity_web_feedback');
const { albumSample } = require('./queries/activity_web_album');
const { albumContext, datedEvent, evidenceRecord, readRefs, supportFor } = require('./activity_web_context');
const { visualMatches } = require('./activity_web_visual');

const MAX_PAGES = 4;
const MAX_JOBS = 3;
const VISUAL_RETRY_MS = 30 * 60 * 1000;

function known(row, previous) {
  // Compare both the independently bounded review history and discovery history.
  return isDuplicate(row, previous.slice(0, 60)) || isDuplicate(row, previous.slice(60));
}

function anchoredPhotos({ photos, repeated, steps, inOrder }) {
  return photos >= 2 && (repeated || steps >= 2 || inOrder);
}

async function discover({ db, job, event, context, photos, query, history, now, provider, fetchArticle, comparePhotos, active }) {
  const { previous, confirmed } = history;
  const results = await provider.search(query);
  const candidates = [];
  for (const result of results) {
    if (result.publishedAt && result.publishedAt > chinaDay(now)) continue;
    let url;
    try { url = publicUrl(result.url).href; } catch { continue; }
    if (known({ url }, previous) || isDuplicate({ url }, candidates)) continue;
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
  const selected = [...links.slice(0, 2), ...tail.slice(start), ...tail.slice(0, start)].slice(0, MAX_PAGES);
  const fetched = await mapConcurrent(selected, 2, async row => {
    if (!active()) return;
    try {
      const { blocks, partial, layout } = await fetchArticle(row);
      const plainText = blocks.map(b => b.text).filter(Boolean).join('\n');
      if (plainText) return { ...row, blocks, partial, plainText, layout };
    } catch { /* An unreadable page must not block other publishers. */ }
  });
  if (!active()) return [];
  if (!fetched.some(Boolean)) throw Error('NO_READABLE_PAGES');
  const pages = fetched.filter(page => page && !known(page, previous));
  if (!pages.length) return [];
  // Compare all pages in a single bounded local batch. No query contains an
  // image, OCR fragment, path or photographer. Image outages leave text intact.
  let matches = new Map();
  if (context.byId.size && pages.some(p => p.blocks.some(b => b.type === 'image'))) {
    try {
      matches = await comparePhotos({ scope: job.scope, projectId: job.projectId, sectionId: job.sectionId,
        photos, pages, active });
    } catch { /* No positive visual evidence. */ }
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
    if (!decision || isDuplicate(row, accepted)) continue;
    const inferredDate = !job.event.date && event.date;
    const recordPhotos = context.byId.size > 0 && row.blocks.some(block => block.type === 'image');
    accepted.push({ ...row, evidence: vote.evidence, ...((recordPhotos || refs.length || inferredDate) &&
      { photoRefs: refs, photoEvidence: evidenceRecord(context, refs) }) });
  }
  return accepted;
}

async function refreshPhotoEvidence(db, job, context, photos, event, comparePhotos, now, active) {
  if (!job.lastSuccess || !context.byId.size || !active()) return [];
  const { sample } = evidenceRecord(context, []);
  const pages = await dao.refreshableCandidates(db, job, sample, now);
  if (!pages.length || !active()) return [];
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
  if (!active()) return [];
  return pages.map(row => {
    // On a missing visual result keep only evidence still pinned to the current photo version.
    const ids = incomplete.has(row.url) ? readRefs(context, row.photoRefs) : matches.get(row.url) || [];
    const { refs } = supportFor(context, row.plainText, ids, event.date);
    const evidence = evidenceRecord(context, refs);
    if (incomplete.has(row.url)) evidence.retryAt = now + VISUAL_RETRY_MS;
    return { reportKey: row.reportKey, evidence };
  });
}

async function runBatch({ db, scopes, provider, active = () => true, clock = Date.now,
  fetchArticle = fetchWebContent, comparePhotos = visualMatches, logger = console }) {
  const stats = { searched: 0, added: 0, failed: 0 };
  for (const [scope, config] of scopes) {
    if (!active()) break;
    const jobs = await dao.targets(db, scope, config, { now: clock(), limit: MAX_JOBS });
    for (const job of jobs) {
      if (!active()) return stats;
      let now = clock();
      if (job.inherited) {
        await dao.inheritBoundPoll(db, job, now);
        if (!job.due) continue;
      }
      const remaining = await dao.remaining(db, scope, chinaDay(now), config.dailyLimit);
      if (!remaining && !job.photoChanged) continue;
      const photos = await albumSample(db, job);
      const context = albumContext(photos);
      const event = datedEvent(job.event, context);
      const changes = await refreshPhotoEvidence(db, job, context, photos, event, comparePhotos, now, active);
      if (changes.length && active()) {
        const [current] = await dao.targets(db, scope, config, { projectId: job.projectId, eventId: job.eventId });
        if (current?.fingerprint !== job.fingerprint) continue;
        await dao.savePhotoEvidence(db, job, changes);
      }
      if (!remaining || !active()) continue;
      const history = await dao.history(db, job);
      const query = buildQuery(event, history.confirmed, job.round, context);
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
          accepted = await discover({ db, job, event, context, photos, query, history, now, provider, fetchArticle, comparePhotos, active });
          // A verified, previously unseen report without a publication date
          // uses its discovery time for cadence only. A body date could refer
          // to the event, and known backfills still keep their slower cadence.
          if (job.lastSuccess && accepted.some(row => !row.publishedAt || row.publishedAt >= chinaDay(job.lastSuccess))) {
            job.lastNovelAt = now;
          }
          if (job.lastSuccess && job.approvalAt > job.lastSuccess) {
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
      const provider = createDeepseek({ apiKey: await deepseekKey() });
      return runBatch({ ...context, scopes, provider });
    },
  });
  instance.start();
}

module.exports = { runBatch, start, stop: () => instance?.stop() };
