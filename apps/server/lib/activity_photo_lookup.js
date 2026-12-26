const { randomUUID } = require('node:crypto');
const { createSharedStore } = require('./shared_runtime_state');
const { hash } = require('./wechat_monitor_content');
const { prepareArticle } = require('./activity_report_images');

const MAX_JOB_MS = 20 * 60_000;
const MATCH_VERSION = 2;

function articleScopeKey({ scope, projectId, ownPhotoUserId, assetId }) {
  return hash([MATCH_VERSION, scope, projectId, ownPhotoUserId ?? null, assetId]);
}

function articleMatchKey(input, article) {
  return hash([articleScopeKey({ ...input, assetId: article.id }), article.revisionId, article.intelId, article.version,
    article.reportKey, article.url, article.sectionId, article.unavailable, article.illustrationUrls,
    article.archive?.blocks.filter(block => block.type === 'image').map(block => block.url),
    article.archive?.partial, article.archive?.imageKeys, article.archive?.matchVersion]);
}

// The gallery is already filtered by the viewer's scope. Keep that order
// within each section without scanning the whole gallery once per article.
function sectionManifests(photos) {
  const hashes = new Map();
  let groups;
  return sectionId => {
    if (!hashes.has(sectionId)) {
      if (sectionId != null && !groups) groups = Map.groupBy(photos, photo => photo.sectionId);
      hashes.set(sectionId, hash(sectionId == null ? photos : groups.get(sectionId) || []));
    }
    return hashes.get(sectionId);
  };
}

const MATCH_FAILURE_TTL = 120_000;
const pendingResult = { matches: [], state: 'pending', pending: true, retryAfterMs: 2000 };
const emptyResult = state => ({ matches: [], state });
const lookupKey = input => input.articles.length && articleMatchKey(input, prepareArticle(input.articles[0]));
// Two editors may see the same photos but have different sets of linked
// events. Do not allow one list to keep replacing the other editor's claim.
const albumKey = identity => articleScopeKey({ ...identity, assetId: ['album', identity.viewerUserId ?? null] });
const albumVersions = input => input.articles.map(article => articleMatchKey(input, prepareArticle(article)));
const lifetime = data => data.matches.some(row => ['partial', 'unavailable'].includes(row.state)) ? MATCH_FAILURE_TTL : 3600000;

// Store only the job lease and verified IDs. With distributed runtime enabled,
// polling on another API instance observes the same lease and result.
function createArticlePhotoLookup({ db, matcher, store = createSharedStore('activity-article-photo-match', { db }), now = Date.now }) {
  let active = 0, pruneAt = 0;

  function status(entry) {
    const time = now();
    if (!entry || entry.expiresAt <= time) return null;
    if (entry.state === 'pending' && entry.deadline <= time) {
      return { ...entry, state: 'failed', error: 'MATCH_TIMEOUT' };
    }
    return entry;
  }

  const failure = entry => ({ ...emptyResult('failed'), error: entry.error,
    retryAfterMs: Math.max(0, entry.expiresAt - now()) });
  const withClaimLock = (key, run) => store.withLock(key, run).catch(error => {
    if (error.message === 'RUNTIME_STATE_BUSY') {
      throw Object.assign(Error('配图匹配繁忙'), { status: 429, code: 'MATCH_BUSY' });
    }
    throw error;
  });

  async function work(key, claim, compute) {
    let result;
    try {
      result = await compute(claim);
    } catch (error) {
      const code = error.cause?.name === 'TimeoutError' ? 'MATCH_TIMEOUT'
        : ['MATCH_CHANGED', 'MATCH_BUSY', 'MATCH_TIMEOUT'].includes(error.code) ? error.code
          : [401, 403, 404].includes(error.status) ? 'MATCH_CHANGED' : 'MATCH_UNAVAILABLE';
      result = { state: 'failed', error: code, expiresAt: now() + (code === 'MATCH_BUSY' ? 2000 : MATCH_FAILURE_TTL) };
    }
    try {
      await store.withLock(key, async () => {
        const entry = status(await store.get(key));
        if (entry?.state === 'pending' && entry.jobId === claim.jobId) {
          await store.set(key, { ...claim, ...result });
        }
      });
    } catch (error) {
      // The shared lease still expires and reports a timeout if publishing fails.
      console.warn('[activity-article-match]', error.code || error.name);
    } finally { active--; }
  }

  // Claim only the current version under a short lock. No thumbnail reads or
  // image comparisons are allowed to hold a pooled database connection.
  async function start(key, previous, metadata, canStart, compute) {
    let claim;
    const response = await withClaimLock(key, async () => {
      const latest = status(await store.get(key));
      // Another reader won the claim or completed it during this request.
      if (latest && (latest.jobId !== previous?.jobId || latest.state !== previous?.state)) return pendingResult;
      if (!canStart()) return emptyResult('miss');
      if (active >= 2) throw Object.assign(Error('配图匹配繁忙'), { status: 429, code: 'MATCH_BUSY' });
      const deadline = now() + MAX_JOB_MS + 30_000;
      const next = { ...metadata, jobId: randomUUID(), state: 'pending', deadline, expiresAt: deadline + MATCH_FAILURE_TTL };
      active++;
      try { await store.set(key, next); }
      catch (error) { active--; throw error; }
      claim = next;
      return pendingResult;
    });
    if (claim) {
      if (now() >= pruneAt) {
        pruneAt = now() + 60_000;
        void store.pruneExpired(128).catch(() => {});
      }
      void work(key, claim, compute);
    }
    return response;
  }

  // A single claim covers all visible articles. Pending polls only need the
  // current grants, bindings and revisions. Readers recheck the ordered
  // gallery before returning any IDs, including after a change of API pod.
  async function album(identity, load, { canStart = () => true } = {}) {
    const key = albumKey(identity);
    const entry = status(await store.get(key));
    let versions;
    const input = await load(metadata => {
      versions = albumVersions(metadata);
      return !entry || entry.state === 'ready' || hash(versions) !== entry.version;
    });
    if (!input.articles.length) return { matches: [] };
    const version = hash(versions);
    if (entry?.version === version) {
      if (entry.state === 'pending') return pendingResult;
      if (entry.state === 'failed') {
        if (entry.error === 'MATCH_BUSY') return pendingResult;
        throw Object.assign(Error('配图匹配暂不可用'), { status: 422, code: entry.error });
      }
    }
    const manifest = hash(input.photos);
    if (entry?.version === version && manifest === entry.manifest) return entry.data;
    return start(key, entry, { version, versions }, canStart, async () => {
      const data = await matcher(input, { background: true, wait: true });
      const section = sectionManifests(input.photos);
      const manifests = input.articles.map(article => article.sectionId == null ? manifest : section(article.sectionId));
      return { state: 'ready', manifest, manifests, data, expiresAt: now() + lifetime(data) };
    });
  }

  async function lookup(identity, load, { cachedOnly = false, canStart = () => true } = {}) {
    const key = articleScopeKey(identity);
    let entry, group, stateError;
    try {
      entry = status(await store.get(key));
      if (entry?.state !== 'pending') group = status(await store.get(albumKey(identity)));
    } catch (error) { stateError = error; }
    const localVersion = () => matcher.cachedArticle?.(key);
    const groupIndex = version => group?.versions?.indexOf(version) ?? -1;
    const mayHaveResult = entry?.state === 'ready' || group?.state === 'ready' || localVersion()?.expiresAt > now();
    const input = await load(mayHaveResult ? candidate => {
      const version = lookupKey(candidate);
      const local = localVersion();
      return (entry?.state === 'ready' && entry.version === version) ||
        (group?.state === 'ready' && groupIndex(version) >= 0) ||
        (local?.version === version && local.expiresAt > now());
    } : false);
    const version = lookupKey(input);
    if (!version) return emptyResult('unavailable');
    if (stateError) throw stateError;
    const article = input.articles[0];
    const sameVersion = entry?.version === version;
    const local = localVersion();
    if (input.photos) {
      const manifest = hash(input.photos);
      const localValid = local?.version === version && local.expiresAt > now() && manifest === local.manifest;
      const sharedValid = sameVersion && entry?.state === 'ready' && manifest === entry.manifest;
      if (sharedValid && entry.data.matches.every(row => row.state === 'ready')) return { ...entry.data, state: 'ready' };
      if (localValid && local.match.state === 'ready') return { matches: [local.match], state: 'ready' };
      const index = groupIndex(version);
      if (group?.state === 'ready' && index >= 0 && group.manifests[index] === manifest) {
        const match = group.data.matches[index];
        if (match?.id === article.id && (match.state === 'ready' || Object.keys(match.imageMatches || {}).length)) {
          return { matches: [match], state: 'ready' };
        }
      }
      if (sharedValid) return { ...entry.data, state: 'ready' };
      if (localValid) return { matches: [local.match], state: 'ready' };
      if (local?.version === version && manifest !== local.manifest) matcher.forgetCachedArticle?.(key, local);
      if (sameVersion && entry?.state === 'ready') await withClaimLock(key, async () => {
        if ((await store.get(key))?.jobId === entry.jobId) await store.delete(key);
      });
    }
    if (sameVersion && entry?.state === 'pending') return pendingResult;
    if (group?.state === 'pending' && groupIndex(version) >= 0) return pendingResult;
    if (sameVersion && entry?.state === 'failed') return failure(entry);
    if (!article.archive?.imageKeys?.length) return emptyResult('unavailable');
    if (cachedOnly || !canStart()) return emptyResult('miss');

    return start(key, entry, { version }, canStart, async claim => {
      await new Promise(resolve => setImmediate(resolve));
      const input = await load(true);
      if (lookupKey(input) !== claim.version) throw Object.assign(Error('报道或工作区已变化'), { code: 'MATCH_CHANGED' });
      if (now() >= claim.deadline) throw Object.assign(Error('配图匹配超时'), { code: 'MATCH_TIMEOUT' });
      const manifest = hash(input.photos);
      const data = input.photos.length ? await matcher(input, { background: true, wait: true })
        : { matches: [{ id: input.articles[0].id, state: 'ready', photoIds: [] }] };
      if (data.matches.some(row => row.state === 'unavailable')) {
        throw Object.assign(Error('配图匹配暂不可用'), { code: 'MATCH_UNAVAILABLE' });
      }
      const current = await load(true);
      if (lookupKey(current) !== claim.version || hash(current.photos) !== manifest) {
        throw Object.assign(Error('报道或照片清单已变化'), { code: 'MATCH_CHANGED' });
      }
      return { state: 'ready', manifest, data, expiresAt: now() + lifetime(data) };
    });
  }
  return Object.assign(lookup, { album });
}

module.exports = { MAX_JOB_MS, articleScopeKey, articleMatchKey, sectionManifests, createArticlePhotoLookup };
