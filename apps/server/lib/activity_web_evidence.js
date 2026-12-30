// One album job shares its thumbnail and group verification budgets between
// archived candidate refreshes and newly discovered publications.
const { evidenceRecord, readRefs, readSceneRefs, supportFor } = require('./activity_web_context');
const { groupRevision } = require('./activity_web_group');
const { MIN_POLL_MS } = require('./activity_web_schedule');
const { MAX_VISUAL_IMAGES } = require('./activity_web_visual');
const { activeSources, sourceKey } = require('./queries/activity_web_seeds');
const dao = require('./queries/activity_web');

const VISUAL_RETRY_MS = 30 * 60 * 1000;
const MAX_VISUAL_RETRIES = 3;

async function comparePages({ job, pages, photos, active, comparePhotos, preferredGroup, groupOffset, illustrationRound }) {
  const scenes = new Map(), incomplete = new Set(), deferred = new Map(), illustrations = new Map();
  const onIncomplete = url => {
    if (url) incomplete.add(url);
    else for (const page of pages) incomplete.add(page.url);
  };
  let matches = new Map();
  if (!pages.length) return { matches, incomplete, scenes, deferred, illustrations };
  try {
    matches = await comparePhotos({ scope: job.scope, projectId: job.projectId, sectionId: job.sectionId,
      photos, pages, active, onIncomplete, preferredGroup, groupOffset,
      illustrationRound, onIllustrations: (url, positions) => illustrations.set(url, positions),
      onGroupDeferred: (url, queued) => deferred.set(url, queued === true),
      onSimilarSet: (url, ids) => scenes.set(url, { ids, multiple: true }),
      onScene: (url, ids, revision) => scenes.set(url, { ids,
        revision: typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision) ? revision : null }) });
  } catch { onIncomplete(); }
  return { matches, incomplete, scenes, deferred, illustrations };
}

function groupAttempt(evidence, previous, now) {
  evidence.groupAttempts = Math.min(2, (Number(previous.groupAttempts) || 0) + 1);
  if (evidence.groupAttempts < 2) evidence.groupNext = now + MIN_POLL_MS;
  else delete evidence.groupNext;
  return evidence;
}

async function refreshPhotoEvidence({ db, job, album, event, comparePhotos,
  now, active, isCurrent, keys, groupFaces, scheduled }) {
  if ((!job.lastSuccess && !job.localDue) || !album.base.byId.size || !active()) return { changes: [], more: false };
  const { sample } = evidenceRecord(album.base, []);
  let queued = await dao.refreshableCandidates(db, job, sample, now, keys, groupFaces);
  if (!queued.length && groupFaces && scheduled && active()) {
    queued = await dao.refreshableCandidates(db, job, sample, now, keys, true, { inspectGroup: true });
  }
  const pages = queued.slice(0, 2);
  if (!pages.length || !active()) return { changes: [], more: false };
  if (!await isCurrent() || !active()) return null;
  const storedSource = row => ({ url: row.url, feed: row.photoRefs?.feed });
  const activeFeeds = await activeSources(db, job.scope, keys, pages.map(storedSource));
  const currentPages = pages.filter(row => !row.photoRefs?.feed || activeFeeds.has(sourceKey(storedSource(row))));
  if (!currentPages.length || !active()) return { changes: [], more: queued.length > pages.length };
  const eligible = [], delayed = [];
  let probe, earlier;
  for (const row of currentPages) {
    const stored = row.photoRefs;
    if (groupFaces && stored?.sample === sample && !stored.retryAt && stored.sceneRefs && !stored.sceneSet) {
      earlier ??= await album.context(currentPages.map(item => item.photoRefs));
    }
    const pair = earlier && stored?.sample === sample && !stored.retryAt && readSceneRefs(earlier, stored);
    if (pair?.length && !stored.sceneSet) {
      // Do not download the illustration again until at least one of the
      // original, still eligible gallery frames has a usable group.
      const current = await groupRevision(db, job, pair);
      if (stored.groupRevision && (!current || current === stored.groupRevision)) continue;
      if (!current) {
        delayed.push({ reportKey: row.reportKey, evidence: groupAttempt({ ...stored }, stored, now) });
        continue;
      }
      if (probe) continue; // Only one group can be checked in a job.
      probe = row;
    }
    eligible.push(row);
  }
  if (!eligible.length || !active()) return { changes: delayed, more: queued.length > pages.length };
  const { context, photos } = await album.gallery(eligible.map(row => row.photoRefs));
  // A queued single has no independent scene evidence. Give it its
  // reserved turn before a pair which still has geometric support.
  const waiting = eligible.find(row => row.photoRefs?.groupQueued && row.photoRefs.sample === sample);
  const { matches, incomplete, scenes, deferred, illustrations } = await comparePages({
    job, pages: eligible, photos, active, comparePhotos, preferredGroup: waiting?.url || probe?.url,
    illustrationRound: album.illustrationRound,
  });
  if (!active()) return { changes: [], more: false };
  const changes = eligible.map(row => {
    // On a missing visual result keep only evidence still pinned to the current photo version.
    const ids = incomplete.has(row.url) ? readRefs(context, row.photoRefs) : matches.get(row.url) || [];
    const scene = incomplete.has(row.url)
      ? { ids: readSceneRefs(context, row.photoRefs), revision: row.photoRefs?.groupRevision,
        multiple: row.photoRefs?.sceneSet } : scenes.get(row.url);
    const revision = groupFaces ? scene?.revision : null;
    const { refs, sceneRefs } = supportFor(context, row.plainText, ids, event.date, scene?.ids, revision, scene?.multiple);
    const evidence = evidenceRecord(context, refs, sceneRefs, revision, scene?.multiple);
    if (groupFaces && sceneRefs && !evidence.sceneSet && !evidence.groupRevision) {
      if (row === probe && !deferred.get(row.url)) groupAttempt(evidence, row.photoRefs, now);
      else if (row.photoRefs?.sample === sample && row.photoRefs.groupAttempts) {
        evidence.groupAttempts = row.photoRefs.groupAttempts;
        if (row.photoRefs.groupNext) evidence.groupNext = row.photoRefs.groupNext;
      } else evidence.groupNext = now + VISUAL_RETRY_MS;
    }
    if (row.photoRefs?.feed) evidence.feed = row.photoRefs.feed;
    if (row.photoRefs?.directory) evidence.directory = true;
    if (row.photoRefs?.textCopy === true) evidence.textCopy = true;
    const pendingSingle = groupFaces && !sceneRefs && deferred.has(row.url);
    const picks = incomplete.has(row.url) ? row.photoRefs?.illustrations ?? illustrations.get(row.url) : illustrations.get(row.url);
    if (picks?.length && (refs.length || sceneRefs || pendingSingle || incomplete.has(row.url))) evidence.illustrations = picks;
    if (incomplete.has(row.url) || pendingSingle) {
      // No new positive claims on a timeout. Retry the cached publication
      // without re-running paid discovery or carrying a stale group revision.
      const previous = row.photoRefs?.sample === sample ? Number(row.photoRefs.retryCount) || 0 : 0;
      const queued = pendingSingle && deferred.get(row.url);
      if (queued) evidence.groupQueued = true;
      // Retain only live lookup keys on a failed retry. The old positive
      // hashes and face revision never follow a replaced image.
      if (!evidence.pins && context.rotating && Array.isArray(row.photoRefs?.pins)) {
        const pins = row.photoRefs.pins.slice(0, 6).flatMap(pin => {
          const id = Array.isArray(pin) && pin[0], photo = context.byId.get(id);
          return photo ? [[id, photo.version]] : [];
        });
        if (pins.length) evidence.pins = pins;
      }
      evidence.retryCount = previous + (queued ? 0 : 1);
      if (evidence.retryCount < MAX_VISUAL_RETRIES) evidence.retryAt = now + VISUAL_RETRY_MS;
    }
    return { reportKey: row.reportKey, evidence };
  });
  return { changes: [...delayed, ...changes], more: queued.length > pages.length };
}

// A mixed job can read the entire gallery twice. Retain only successful
// reduced JPEGs, never article originals, and only until this job finishes.
function galleryCache() {
  const entries = new Map();
  let bytes = 16 * 1024 * 1024;
  return {
    get(key) { return entries.get(key); },
    set(key, data) {
      if (data.length > bytes || entries.has(key)) return;
      entries.set(key, data);
      bytes -= data.length;
    },
  };
}

function jobVisualBudget(comparePhotos, groupCheck, chooseGroup) {
  let remaining = MAX_VISUAL_IMAGES;
  let canCheckGroup = Boolean(groupCheck);
  let reducedGallery;
  return async (input, limit = remaining) => {
    const imageBudget = Math.min(remaining, limit);
    if (!imageBudget) {
      input.onIncomplete?.();
      return new Map();
    }
    let slots = imageBudget;
    if (imageBudget < remaining) reducedGallery ??= galleryCache();
    try {
      const verify = canCheckGroup && (async (...args) => {
        if (!canCheckGroup) return null;
        canCheckGroup = false;
        return groupCheck(...args);
      });
      return await comparePhotos({ ...input, imageBudget, reducedGallery, ...(verify && { verifyGroup: verify, chooseGroup }), onImageSlots: count => {
        if (Number.isInteger(count) && count >= 0 && count <= imageBudget) slots = count;
      } });
    } finally { remaining -= slots; }
  };
}

module.exports = { comparePages, jobVisualBudget, refreshPhotoEvidence, VISUAL_RETRY_MS };
