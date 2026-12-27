const { randomUUID } = require('node:crypto');
const { createSharedStore } = require('./shared_runtime_state');
const { hash } = require('./wechat_monitor_content');
const { prepareArticle } = require('./activity_report_images');

const MAX_JOB_MS = 20 * 60_000;
const MATCH_VERSION = 3;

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
// A prepared result is never a grant. The album, visible editions and exact
// photo manifests are reloaded under the requesting user's workspace first.
const preparedKey = identity => articleScopeKey({ ...identity, assetId: 'prepared' });
const preparedStore = db => createSharedStore('activity-prepared-photos', { db, enabled: true });
// Keep IDs, versions, section manifests and results in one record. SQL JSON
// object keys need not round-trip in insertion order. Use this request's order.
function albumRecords(input) {
  return input.articles.map(article => ({
    id: article.id, sectionId: article.sectionId, version: articleMatchKey(input, prepareArticle(article)),
  }));
}
function groupRecords(records, result, manifestFor) {
  const matches = new Map(result?.matches.map(row => [String(row.id), row]));
  return Object.fromEntries(records.map(({ id, version, sectionId }) => [
    version, result ? { id, manifest: manifestFor(sectionId), match: matches.get(String(id)) } : { id },
  ]));
}
const matchLifetime = data => data.matches.some(row => ['partial', 'unavailable'].includes(row.state)) ? MATCH_FAILURE_TTL : 3600000;

// Store only the job lease and verified IDs. With distributed runtime enabled,
// polling on another API instance observes the same lease and result.
function createArticlePhotoLookup({ db, matcher, store = createSharedStore('activity-article-photo-match', { db }),
  prepared, now = Date.now }) {
  let active = 0, pruneAt = 0;
  // A local result can already be almost an hour old. Publishing its IDs
  // to another replica must not grant them another full lifetime.
  const expiry = data => Math.min(matcher.expiresAt?.(data) ?? Infinity, now() + matchLifetime(data));

  function status(entry) {
    const time = now();
    if (!entry || entry.expiresAt <= time) return null;
    if (entry.state === 'pending' && entry.deadline <= time) {
      return { ...entry, state: 'failed', error: 'MATCH_TIMEOUT' };
    }
    return entry;
  }

  async function readPrepared(identity) {
    if (!prepared || identity.ownPhotoUserId != null) return null;
    return status(await prepared.get(preparedKey(identity)));
  }

  async function compareAlbum(input, records, manifest) {
    const data = await matcher(input, { background: true, wait: true });
    const sections = sectionManifests(input.photos);
    const articles = groupRecords(records, data, section => section == null ? manifest : sections(section));
    return { state: 'ready', manifest, articles, expiresAt: expiry(data) };
  }

  // Only the background worker writes this slot. Never publish an incomplete
  // run, and don't hold a DB connection during thumbnail reads or comparison.
  async function prepare(identity, load) {
    if (identity.ownPhotoUserId != null) return;
    const previous = await readPrepared(identity);
    // The scheduled pass can skip the thumbnail inventory when the media
    // revision is unchanged. Delivery still verifies the full ordered list.
    const input = await load(metadata => !previous || !metadata.photoRevision ||
      previous.version !== hash([albumRecords(metadata), metadata.photoRevision]));
    if (!input.articles.length || !input.photos) return;
    const records = albumRecords(input);
    const version = hash([records, input.photoRevision]);
    const manifest = hash(input.photos);
    if (previous?.version === version && previous.manifest === manifest) return;
    const result = await compareAlbum(input, records, manifest);
    const rows = Object.values(result.articles);
    if (!rows.every(row => row.match && row.match.state !== 'pending')) return;
    // Durable, version-addressed results outlive the short interactive job
    // lease. Revisit unreadable images sooner, even if no revision changed.
    const complete = rows.every(row => ['ready', 'empty'].includes(row.match.state));
    const expiresAt = now() + (complete ? 7 * 86400000 : 3600000);
    await prepared.set(preparedKey(identity), { ...result, version, expiresAt });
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
    const [current, warm] = await Promise.all([store.get(key), readPrepared(identity)]);
    const entry = status(current);
    let records, version;
    const input = await load(metadata => {
      records = albumRecords(metadata);
      version = hash([records, metadata.photoRevision]);
      return warm?.version === version || !entry || entry.state === 'ready' || version !== entry.version;
    });
    if (!input.articles.length) return { matches: [] };
    const manifest = input.photos && hash(input.photos);
    if (warm?.version === version && warm.manifest === manifest) {
      return { matches: records.map(record => warm.articles[record.version].match) };
    }
    if (entry?.version === version) {
      if (entry.state === 'pending') return pendingResult;
      if (entry.state === 'failed') {
        if (entry.error === 'MATCH_BUSY') return pendingResult;
        throw Object.assign(Error('配图匹配暂不可用'), { status: 422, code: entry.error });
      }
    }
    if (entry?.version === version && manifest === entry.manifest) {
      return { matches: records.map(record => entry.articles[record.version]?.match).filter(Boolean) };
    }
    return start(key, entry, { version, articles: groupRecords(records) }, canStart,
      () => compareAlbum(input, records, manifest));
  }

  async function lookup(identity, load, { cachedOnly = false, canStart = () => true } = {}) {
    const key = articleScopeKey(identity);
    let entry, group, warm, stateError;
    try {
      const [current, preparedAlbum] = await Promise.all([store.get(key), readPrepared(identity)]);
      entry = status(current);
      warm = preparedAlbum;
      if (entry?.state !== 'pending') group = status(await store.get(albumKey(identity)));
    } catch (error) { stateError = error; }
    const localVersion = () => matcher.cachedArticle?.(key);
    const albumArticle = version => group?.articles?.[version];
    const mayHaveResult = warm || entry?.state === 'ready' || group?.state === 'ready' || localVersion()?.expiresAt > now();
    const input = await load(mayHaveResult ? candidate => {
      const version = lookupKey(candidate);
      const local = localVersion();
      return warm?.articles[version] || (entry?.state === 'ready' && entry.version === version) ||
        (group?.state === 'ready' && albumArticle(version)) ||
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
      const saved = warm?.articles[version];
      if (saved?.manifest === manifest && saved.match?.id === article.id) {
        return { matches: [saved.match], state: 'ready' };
      }
      const localValid = local?.version === version && local.expiresAt > now() && manifest === local.manifest;
      const sharedValid = sameVersion && entry?.state === 'ready' && manifest === entry.manifest;
      if (sharedValid && entry.data.matches.every(row => row.state === 'ready')) return { ...entry.data, state: 'ready' };
      if (localValid && local.match.state === 'ready') return { matches: [local.match], state: 'ready' };
      const row = albumArticle(version);
      if (group?.state === 'ready' && row?.manifest === manifest) {
        const match = row.match;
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
    if (group?.state === 'pending' && albumArticle(version)) return pendingResult;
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
      return { state: 'ready', manifest, data, expiresAt: expiry(data) };
    });
  }
  return Object.assign(lookup, { album, prepare });
}

module.exports = { MAX_JOB_MS, matchLifetime, articleScopeKey, articleMatchKey, sectionManifests, createArticlePhotoLookup, preparedStore };
