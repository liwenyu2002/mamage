const { mapConcurrent } = require('./editor_shared/mapConcurrent.mjs');
const { chinaDay } = require('./activity_candidates');
const { fetchDiscoveryArticle } = require('./activity_web_publication');
const { createSourceBackoff } = require('./activity_web_backoff');
const { publicUrl } = require('./activity_web_source');
const { createListingReader, listedSources } = require('./activity_web_listing');
const { buildQuery, dateSearch, verificationTarget, trySeries, isDuplicate, assess, linkKey, textCopies } = require('./activity_web_policy');
const { nextPoll, recentPublication, createScheduler } = require('./activity_web_schedule');
const { configuredWebScopes, providerOptions } = require('./activity_web_config');
const { configuredFeeds } = require('./activity_intel_config');
const { createDeepseek } = require('./activity_web_deepseek');
const dao = require('./queries/activity_web');
const { isRejectedEdition } = require('./activity_web_feedback');
const { albumSample, albumDay } = require('./queries/activity_web_album');
const { datedEvent, evidenceRecord, evidenceRefs, supportFor } = require('./activity_web_context');
const { createAlbumSample } = require('./activity_web_sample');
const { comparePages, jobVisualBudget, refreshPhotoEvidence, VISUAL_RETRY_MS } = require('./activity_web_evidence');
const { MAX_VISUAL_IMAGES, visualMatches } = require('./activity_web_visual');
const { verifyGroup, groupRevision, preferredGroupPhoto } = require('./activity_web_group');
const { nearbySources, activeSources, sourceKey, publishedSeriesQuery } = require('./queries/activity_web_seeds');

const MAX_PAGES = 4;
const readPublicListings = createListingReader();
const MAX_JOBS = 3;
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

// Single-event equivalent of confirmedByEvent in queries/activity_web.
// Refresh the linked reports without reloading either duplicate-history window.
async function confirmedForVerification(db, { eventId, scope }) {
  if (!eventId) return [];
  const [rows] = await db.query(`SELECT a.title, DATE_FORMAT(a.published_at,'%Y-%m-%d') AS publishedAt,
    LEFT(c.plain_text,1600) AS plainText
    FROM activity_assets a JOIN activity_events e ON e.id=a.event_id
    JOIN activity_article_archives c ON c.asset_id=a.id AND c.plain_text<>''
    WHERE a.event_id=? AND e.scope_key=? AND a.state='linked'
    ORDER BY a.id DESC LIMIT 3`, [eventId, scope]);
  return rows;
}

// Publisher URLs from an active subscription are local leads, not web search
// results. Never accept provenance, summaries or signals from a model.
async function orderSources(db, job, results, nearby, previous, backoff, now, keys) {
  const candidates = [];
  const directories = new Map(nearby.filter(item => !item.feed).map(item => [linkKey(item.url), item]));
  const search = results.map(item => directories.get(linkKey(item.url)) || item);
  const webUrls = new Set();
  for (const result of [...search, ...nearby]) {
    let url;
    try { url = publicUrl(result.url).href; } catch { continue; }
    if (backoff.pending(job.scope, linkKey(url), now) || known({ url }, previous) || isDuplicate({ url }, candidates)) continue;
    if (search.includes(result)) webUrls.add(url);
    // Search snippets and provider-rendered text are not evidence. Verify against
    // the publisher's page and preserve the block order from that same response.
    candidates.push({ url, title: result.title, publishedAt: result.publishedAt || null,
      ...(nearby.includes(result) && (result.feed ? { feed: result.feed } : { directory: true })) });
  }
  const unseen = await dao.unseen(db, job, candidates, keys);
  const links = unseen.filter(row => webUrls.has(row.url));
  const extra = unseen.filter(row => !webUrls.has(row.url));
  // Always read the top two. Rotate the rest independently of the odd/even
  // abbreviation cycle, so an alternate name cannot lose all of its top hits.
  const tail = links.slice(2);
  const slots = MAX_PAGES - Number(extra.length > 0);
  const start = (Math.floor(job.round / 2) + job.failures) * (slots - 2) % (tail.length || 1);
  // Keep the first two web hits. Reserve a rotating slot for a different
  // headline, filling any remaining slots from the same authorized window.
  const web = [...links.slice(0, 2), ...tail.slice(start), ...tail.slice(0, start)];
  const first = Math.min(web.length, slots);
  return [...web.slice(0, first), ...extra.slice(0, MAX_PAGES - first), ...web.slice(first), ...extra.slice(MAX_PAGES - first)];
}

async function searchPages(provider, query, nearby) {
  try {
    return { results: await provider.search(query) };
  } catch (error) {
    // The search and verification endpoints can fail independently. Never
    // continue past authentication errors, throttling or malformed results.
    const code = error?.code;
    if (!nearby || typeof code !== 'string' || !/^(TIMEOUT|HTTP_5\d\d)$/.test(code)) throw error;
    return { results: [], unavailable: error };
  }
}

async function discover({ db, job, event, album, results, history, now, verify, fetchArticle, comparePhotos,
  backoff, active, isCurrent, keys, groupFaces, listings, readListings, explore, fallbackOnly }) {
  const { previous } = history;
  if (!active()) return null;
  let nearby = [];
  if (explore) {
    // A popular day can have more than four stories. Alternate sources
    // before rotating their contents so neither loses its only open slot.
    const turn = job.round + job.failures;
    const round = listings?.length && keys.length ? Math.floor(turn / 2) : turn;
    const feeds = await nearbySources(db, { scope: job.scope, keys, date: event.date, round });
    const pages = listings?.length && active()
      ? listedSources(await readListings(listings), event.date, chinaDay(now), round, results) : [];
    for (let i = 0; i < Math.max(feeds.length, pages.length); i++) {
      const pair = turn % 2 ? [feeds[i], pages[i]] : [pages[i], feeds[i]];
      nearby.push(...pair.filter(Boolean));
    }
  }
  if (!active()) return null;
  const ordered = await orderSources(db, job, results, nearby, previous, backoff, now, keys);
  if (!ordered.length || !active()) return [];
  // Concurrent readers share only an in-flight check. Never reuse it for a later URL.
  let checking, revoked = false;
  const read = async row => {
    if (revoked || !active()) return;
    checking ??= isCurrent().finally(() => { checking = null; });
    if (!await checking || !active()) {
      revoked = true;
      return;
    }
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
  if (revoked) return null;
  // URL-only results can be index pages. Fill vacant slots from the same
  // search, without sending extra queries or increasing the image budget.
  const vacancies = MAX_PAGES - fetched.filter(page => page?.plainText).length;
  if (active() && vacancies && ordered.length > MAX_PAGES && ordered.every(row => row.title === '')) {
    const spare = ordered.slice(MAX_PAGES, MAX_PAGES + vacancies)
      .filter(row => !backoff.pending(job.scope, linkKey(row.url), now));
    fetched.push(...await mapConcurrent(spare, 2, read));
    if (revoked) return null;
  }
  if (!active()) return [];
  if (!fetched.some(Boolean)) {
    // Let runBatch report the original search outage when no fallback page was readable.
    if (fallbackOnly) return [];
    throw Error('NO_READABLE_PAGES');
  }
  const readable = fetched.filter(page => page && !page.skipped);
  // An edition can be replaced while its publisher is responding. Reserve the
  // image budget and optional group check for editions we can still review.
  const current = await activeSources(db, job.scope, keys, readable);
  const pages = readable.filter(page => !page.feed || current.has(sourceKey(page)));
  if (!pages.length) return [];
  // Compare all pages in a single bounded local batch. No query contains an
  // image, OCR fragment, path or photographer. Image outages leave text intact.
  const visual = album.base.byId.size && pages.some(p => p.blocks.some(b => b.type === 'image'));
  if (visual && (!await isCurrent() || !active())) return null;
  const { photos, context } = visual ? await album.gallery() : { photos: [], context: album.base };
  // Advance an extra slot every four rounds so queries that alternate
  // between abbreviations and series titles can also change the winner.
  const groupOffset = job.round + Math.floor(job.round / MAX_PAGES);
  const { matches, incomplete, scenes, deferred, illustrations } = await comparePages({
    job, pages: visual ? pages : [], photos, active, comparePhotos, groupOffset, illustrationRound: album.illustrationRound,
  });
  if (!active()) return [];
  // Compare reprints before choosing a source. A copy can have a different
  // gallery, so its images and local references must stay with its own URL.
  const rejected = job.eventId && [...matches.values()].some(ids => ids.length >= 2)
    ? await dao.rejectedEditions(db, job) : [];
  if (!active()) return [];
  const activeFeeds = await activeSources(db, job.scope, keys, pages);
  const target = verificationTarget(event);
  const sources = pages.flatMap(row => {
    if (row.feed && !activeFeeds.has(sourceKey(row))) return [];
    const scene = !row.partial && !incomplete.has(row.url) && scenes.get(row.url);
    const revision = groupFaces ? scene?.revision : null;
    const support = supportFor(context, row.plainText, matches.get(row.url) || [], event.date, scene?.ids, revision, scene?.multiple);
    // A date alone is not a reason to send an unrelated report to the verifier.
    if ((row.feed || row.directory || target !== event) && !support.refs.length && !support.sceneRefs) return [];
    return [{ row, ...support, revision: support.sceneRefs && revision }];
  }).filter(({ row, refs, signals }) => !rejected.length || !isRejectedEdition(event, {
    ...row, imageCount: row.blocks.filter(block => block.type === 'image').length, discoveredAt: now,
  }, { refs, signals }, rejected));
  if (!sources.length) return [];
  sources.sort((a, b) => Number(anchoredPhotos(b.signals)) - Number(anchoredPhotos(a.signals)) ||
    b.signals.photos - a.signals.photos || Number(Boolean(b.sceneRefs)) - Number(Boolean(a.sceneRefs)) ||
    Number(b.signals.inOrder) - Number(a.signals.inOrder) ||
    Number(Boolean(a.row.partial)) - Number(Boolean(b.row.partial)));
  const evidence = sources.map(({ row: { title, plainText, publishedAt }, signals }) =>
    ({ title, plainText, publishedAt, ...((signals.photos || signals.scenePhotos || signals.similarPhotos) && { signals }) }));
  // Publisher reads and matching can outlive both a report link and the album binding.
  const confirmed = history.confirmed.length ? await confirmedForVerification(db, job) : [];
  if (!await isCurrent() || !active()) return null;
  const verdicts = await verify(target, confirmed, evidence);
  if (!active()) return null;
  const accepted = [];
  let linked;
  for (const vote of verdicts.toSorted((a, b) => a.index - b.index)) {
    const source = sources[vote.index];
    if (!source) continue;
    const { row, refs, signals, sceneRefs, revision } = source;
    const decision = assess(event, confirmed, row, vote, signals, { groupVerified: Boolean(revision) });
    if (!decision) continue;
    // Include editorial confirmations through verification, once per viable batch.
    linked ??= await dao.linkedSince(db, job, history.historyId);
    if (isDuplicate({ url: row.url }, linked)) continue;
    const copies = [...textCopies(row, [...previous, ...linked, ...accepted])];
    if (copies.length && !independentGallery(row, refs, copies)) continue;
    const inferredDate = !job.event.date && event.date;
    const recordPhotos = context.byId.size > 0 && row.blocks.some(block => block.type === 'image');
    const photoEvidence = recordPhotos || refs.length || sceneRefs || inferredDate
      ? evidenceRecord(context, refs, sceneRefs, revision, signals.similarPhotos === 3) : null;
    if (groupFaces && signals.scenePhotos && !revision) photoEvidence.groupNext = now + VISUAL_RETRY_MS;
    if (photoEvidence && illustrations.has(row.url)) photoEvidence.illustrations = illustrations.get(row.url);
    if (photoEvidence && row.feed) photoEvidence.feed = row.feed;
    if (photoEvidence && row.directory) photoEvidence.directory = true;
    if (photoEvidence && copies.length) photoEvidence.textCopy = true;
    if (photoEvidence && (incomplete.has(row.url) || (groupFaces && !sceneRefs && deferred.has(row.url)))) {
      photoEvidence.retryAt = now + VISUAL_RETRY_MS;
      photoEvidence.retryCount = 0;
    }
    accepted.push({ ...row, novel: !copies.length, evidence: vote.evidence,
      ...(photoEvidence && { photoRefs: refs, photoEvidence }) });
  }
  return accepted;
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

async function runBatch({ db, scopes, provider, feeds = new Map(), active = () => true, clock = Date.now,
  fetchArticle = fetchDiscoveryArticle, comparePhotos = visualMatches, backoff = sourceBackoff, logger = console,
  readListings = readPublicListings }) {
  backoff.prune(clock());
  const stats = { searched: 0, added: 0, failed: 0 };
  for (const [scope, config] of scopes) {
    if (!active()) break;
    const keys = [...(feeds.get(scope)?.keys() || [])];
    const legacy = await dao.legacyPhotoEvidence(db, scope);
    if (legacy.length && active()) await evidenceTransaction(db, () => dao.normalizePhotoEvidence(db, scope, legacy));
    const batchNow = clock();
    const budget = await dao.remaining(db, scope, chinaDay(batchNow), config.dailyLimit);
    const jobs = await dao.targets(db, scope, config, { now: batchNow, limit: MAX_JOBS, localOnly: !budget, keys });
    const groupFaces = config.groupFaces === true;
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
      const album = createAlbumSample(db, job, photos, needsDay ? await albumDay(db, job) : null);
      const context = album.base;
      const event = datedEvent(job.event, context);
      let history = remaining && active() ? await dao.history(db, job, keys) : null;
      // A single group shot can be the entire album. Only a scoped, usable
      // gallery detection can lower the usual minimum for a date search.
      if (history && groupFaces && event.date && job.sectionId === null && context.byId.size === 1) {
        context.singleGroup = Boolean(await groupRevision(db, job, [...context.byId.keys()]));
      }
      const base = history ? buildQuery(event, history.confirmed, job.round, context) : '';
      const approved = history && newApproval(job, history.previous, now);
      const canSearch = remaining && (!job.approvalOnly || approved);
      const series = base && canSearch && keys.length && trySeries(event, context, job.round)
        ? await publishedSeriesQuery(db, job, event, keys) : '';
      const query = series || base;
      const isCurrent = async () => {
        if (!active()) return false;
        const [current] = await dao.targets(db, scope, config, { projectId: job.projectId, eventId: job.eventId });
        return current?.fingerprint === job.fingerprint;
      };
      const groupCheck = groupFaces && (async (ids, image, signal) => {
        if (signal.aborted || !await isCurrent() || !active()) return null;
        return verifyGroup(db, job, ids, image, signal);
      });
      const compareInJob = jobVisualBudget(comparePhotos, groupCheck,
        (ids, signal) => preferredGroupPhoto(db, job, ids, signal));
      const compareEarlier = input => compareInJob(input, query && canSearch ? MAX_VISUAL_IMAGES / 2 : MAX_VISUAL_IMAGES);
      const refresh = await refreshPhotoEvidence({ db, job, album, event, comparePhotos: compareEarlier,
        now, active, isCurrent, keys, groupFaces, scheduled: Boolean(canSearch && query) });
      if (!refresh) continue;
      const { changes, more } = refresh;
      const skippedApproval = remaining && job.approvalOnly && !approved;
      if ((changes.length || job.localDue || skippedApproval) && active()) {
        let current;
        await evidenceTransaction(db, async () => {
          [current] = await dao.targets(db, scope, config, { projectId: job.projectId, eventId: job.eventId });
          if (!active() || current?.fingerprint !== job.fingerprint || current.photoId !== job.photoId) return;
          if (changes.length) await dao.savePhotoEvidence(db, job, changes);
          if ((job.localDue || skippedApproval) && job.pollFingerprint) {
            await dao.markVisualProgress(db, job, now, job.localDue && !more);
          }
        });
        if (current?.fingerprint !== job.fingerprint || current.photoId !== job.photoId) continue;
      }
      if (!canSearch || !active()) continue;
      const previousSuccess = job.lastSuccess;
      let accepted = [];
      job.noQuery = !query;
      if (query && active()) {
        // Earlier jobs may have held this batch for minutes. Check before charging.
        if (!await isCurrent()) continue;
        const startedAt = clock();
        if (chinaDay(startedAt) !== chinaDay(now) &&
            !await dao.remaining(db, scope, chinaDay(startedAt), config.dailyLimit)) break;
        now = startedAt;
        if (!active()) return stats;
        await dao.reserve(db, job, now);
        if (!active()) return stats;
        // Keep the reservation if its trigger, search terms or album access changed.
        const usesReport = !series && history.confirmed.length > 0 && query !== buildQuery(event, [], job.round, context);
        if (job.approvalOnly || usesReport) {
          history = await dao.history(db, job, keys);
          if (!active()) return stats;
          if (job.approvalOnly && !newApproval(job, history.previous, now)) continue;
          if (!series && query !== buildQuery(event, history.confirmed, job.round, context)) continue;
        }
        if (series && series !== await publishedSeriesQuery(db, job, event, keys)) continue;
        if (!await isCurrent() || !active()) continue;
        stats.searched++;
        // Only the call site identifies the stage. Never log provider-supplied context.
        let stage = 'search';
        try {
          const explore = dateSearch(event, album.base) && Boolean(keys.length || config.listings?.length);
          const { results, unavailable } = await searchPages(provider, query, explore);
          stage = 'discovery';
          const verify = async (...args) => {
            stage = 'review';
            const verdicts = await provider.verify(...args);
            stage = 'discovery';
            return verdicts;
          };
          accepted = await discover({ db, job, event, album, results, history, now, verify, explore,
            fetchArticle, comparePhotos: compareInJob, backoff, active, isCurrent, keys, groupFaces,
            listings: config.listings, readListings, fallbackOnly: Boolean(unavailable) });
          if (accepted === null) continue; // Keep the charge without recording a successful poll.
          // Keep independently verified leads in finish(), while retaining
          // the failure, quota and retry schedule of the interrupted search.
          if (unavailable) {
            stage = 'search';
            throw unavailable;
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
          const code = error?.code;
          const safeCode = typeof code === 'string' && /^(HTTP_\d{3}|TIMEOUT|REQUEST_FAILED)$/.test(code)
            ? code : 'DISCOVERY_FAILED';
          logger.error('[activity-web]', safeCode, stage);
        }
      }
      if (!active()) return stats;
      if (!await isCurrent() || !active()) continue;
      const seed = [scope, job.projectId, job.eventId].join(':');
      const schedule = current => {
        if (!active()) return null;
        // Only a successful search and a still-current publisher edition can boost cadence.
        if (query && !job.failures && previousSuccess && current.some(row =>
          row.novel && row.sourceDated && recentPublication(row.publishedAt, previousSuccess, now))) {
          job.lastNovelAt = now;
        }
        return nextPoll({ now, createdAt: job.createdAt, lastNovelAt: job.lastNovelAt, failures: job.failures, seed });
      };
      stats.added += await dao.finish(db, job, now, schedule, accepted, !!query, keys);
    }
  }
  return stats;
}

let instance;
function start(isLeader) {
  if (instance) return;
  const scopes = configuredWebScopes();
  if (!scopes.size) return;
  const feeds = configuredFeeds();
  instance = createScheduler({
    pool: require('../db').pool, isLeader,
    runBatch: async context => {
      const provider = createDeepseek(await providerOptions());
      return runBatch({ ...context, scopes, provider, feeds });
    },
  });
  instance.start();
}

module.exports = { runBatch, start, stop: () => instance?.stop() };
