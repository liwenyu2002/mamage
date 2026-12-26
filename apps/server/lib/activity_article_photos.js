const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const cheerio = require('cheerio');
const sharp = require('sharp');
const { mapConcurrent } = require('./editor_shared/mapConcurrent.mjs');
const { normalizeUrl } = require('./activity_values');
const { openPublicHttps } = require('./public_remote_fetch');
const { fetchWechatArticleHtml, assertAllowedWechatUrl } = require('./wechat_article_source');
const { unwrapProxyUrl } = require('./wechat_image_rehost');
const { hash, parsed, dateTimestamp } = require('./wechat_monitor_content');
const { readThumbnail } = require('./read_thumbnail');
const { lanes, withComparisonSlot } = require('./activity_photo_batches');
const { createSharedStore } = require('./shared_runtime_state');

const MAX_ILLUSTRATIONS = 60;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const BATCH = 128;
const TIMEOUT = 45000;
const READ_TIMEOUT = 15000;
const MAX_JOB_MS = 20 * 60_000;
const REPORT_URL = /^https:\/\/www\.sohu\.com\/a\/\d+_\d+$/;
const REPORT_IMAGE = /^https:\/\/q\d{1,62}\.itc\.cn\/q_70\/images03\/([1-9]\d{3})(\d{2})(\d{2})\/[a-f0-9]{32}\.jpeg$/;

// Check the original spelling before URL parsing can remove ports, whitespace or dot segments.
function checkReportImage(value) {
  const match = typeof value === 'string' && REPORT_IMAGE.exec(value);
  if (!match) throw Error('UNSUPPORTED_IMAGE');
  dateTimestamp(match[1] + '-' + match[2] + '-' + match[3]);
}

function normalizeReportImages(articleUrl, urls) {
  if (typeof articleUrl !== 'string' || !REPORT_URL.test(articleUrl)) throw Error('INVALID_REPORT_URL');
  if (!Array.isArray(urls) || urls.length > MAX_ILLUSTRATIONS) throw Error('INVALID_REPORT_IMAGES');
  const unique = new Set();
  for (const url of urls) {
    checkReportImage(url);
    unique.add(url);
  }
  return [...unique];
}

// Snapshot the trusted manifest before hashing. A bad list disables only its own article.
function prepareArticle({ illustrationUrls, ...article }) {
  if (illustrationUrls === undefined) return article;
  try {
    article.illustrationUrls = normalizeReportImages(article.url, illustrationUrls);
  } catch {
    article.unavailable = true;
  }
  return article;
}

// WeChat also serves inline animated artwork from an extensionless CDN path.
function isWechatImageSource(url) {
  return /^mmbiz(?:-\w+)?\.qpic\.cn$/.test(url.hostname)
    || (url.hostname === 'mmecoa.qpic.cn' && /^\/sz_mmecoa_gif\/[^/]/.test(url.pathname));
}

function checkImage(url) {
  if (url.protocol !== 'https:' || !isWechatImageSource(url)
    || url.port || url.username || url.password) throw Error('UNSUPPORTED_IMAGE');
  if (new URL(normalizeUrl(url.href)).search !== url.search) throw Error('UNSUPPORTED_IMAGE');
}

function wechatImageUrl(src) {
  const url = new URL(unwrapProxyUrl(src), 'https://mp.weixin.qq.com');
  if (url.protocol === 'http:') url.protocol = 'https:';
  checkImage(url);
  url.hash = '';
  return url.href;
}

function illustrations(html, live = false) {
  const $ = cheerio.load(html);
  const urls = new Set();
  let skipped = false;
  const add = src => {
    if (!src || src.startsWith('data:')) return;
    try {
      urls.add(wechatImageUrl(src));
    } catch { skipped = true; }
  };
  const content = live ? $('#js_content') : $.root();
  content.find('img,image,[style]').each((_, node) => {
    const el = $(node);
    if (node.name === 'img') add(el.attr('data-src') || el.attr('src'));
    if (node.name === 'image') add(el.attr('href') || el.attr('xlink:href'));
    for (const m of (el.attr('style') || '').matchAll(/background(?:-image)?\s*:[^;]*?url\(\s*['"]?([^)'"]+)/gi)) add(m[1]);
  });
  return { urls: [...urls], skipped };
}

async function source(article, enrich, archivedOnly) {
  if (article.unavailable) return null;
  if (enrich && article.intelId) await enrich(article);
  if (article.archive) {
    const urls = [...new Set(article.archive.blocks.filter(b => b.type === 'image').map(b => b.url))];
    const saved = new Set(article.archive.imageKeys);
    return { urls, skipped: article.archive.partial || archivedOnly && urls.some(url => !saved.has(hash(url))) };
  }
  if (archivedOnly) return null;
  if (article.illustrationUrls !== undefined) return { urls: article.illustrationUrls, skipped: false };
  if (article.revisionId) {
    if (article.url != null) assertAllowedWechatUrl(article.url);
    const blocks = parsed(article.blocks);
    return Array.isArray(blocks) && blocks.every(b => typeof b === 'string') ? illustrations(blocks.join('')) : null;
  }
  // Only a confirmed feed record can fall back to the public WeChat article.
  // Manual links, drafts and verification pages are never fetched as illustrations.
  if (!article.intelId || enrich) return null;
  const { html } = await fetchWechatArticleHtml(assertAllowedWechatUrl(article.url).href);
  return illustrations(html, true);
}

function download(url, signal) {
  return downloadImage(url, signal, checkImage);
}

async function downloadReportImage(url, signal) {
  checkReportImage(url);
  return downloadImage(url, signal, next => checkReportImage(next.href));
}

function downloadIllustration(url, signal) {
  return REPORT_IMAGE.test(url) ? downloadReportImage(url, signal) : download(url, signal);
}

async function downloadImage(url, signal, validateUrl) {
  signal.throwIfAborted();
  const { response } = await openPublicHttps(url, { validateUrl, timeoutMs: 6000, maxRedirects: 1, signal });
  const chunks = [];
  let size = 0;
  const abort = () => response.destroy();
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    if (response.statusCode !== 200 || !/^image\/(png|jpeg|webp|gif|avif)\s*(;|$)/i.test(response.headers['content-type'])) {
      throw Error('INVALID_IMAGE');
    }
    if (Number(response.headers['content-length']) > MAX_IMAGE_BYTES) throw Error('IMAGE_TOO_LARGE');
    for await (const chunk of response) {
      size += chunk.length;
      if (size > MAX_IMAGE_BYTES) throw Error('IMAGE_TOO_LARGE');
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks);
  } finally {
    signal.removeEventListener('abort', abort);
    response.destroy();
  }
}

async function reduceImage(bytes) {
  const data = await sharp(bytes, { limitInputPixels: 24000000 }).rotate()
    .resize(512, 512, { fit: 'inside', withoutEnlargement: true }).greyscale().jpeg({ quality: 94 }).toBuffer();
  return data.toString('base64');
}

function compare(queries, gallery, signal) {
  return withComparisonSlot(() => compareBatch(queries, gallery, signal), signal);
}

function compareBatch(queries, gallery, signal) {
  const python = process.env.IMAGE_SIMILARITY_PYTHON_PATH || process.env.PYTHON_PATH || 'python3';
  const script = path.resolve(__dirname, '../scripts/activity_photo_match.py');
  return new Promise((resolve, reject) => {
    // Pipe only small, re-encoded thumbnails. No paths, URLs or metadata on the command line.
    const child = execFile(python, [script], { signal, timeout: TIMEOUT, maxBuffer: 256 * 1024 },
      (err, stdout) => {
        if (err) return reject(err);
        try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
      });
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify({ queries, gallery }));
  });
}

function best(candidates) {
  const [first, second] = candidates.sort((a, b) => b[0] - a[0]);
  if (!first?.[1] || (second && first[0] - second[0] < .055)) return null;
  return first[2];
}

async function match({ articles, photos, enrich, readImage, readArchived, scope }, deps, signal) {
  const sources = await mapConcurrent(articles, 2, a => source(a, enrich, Boolean(readArchived)).catch(() => null), signal);
  const byteKey = (url, index) => readArchived ? JSON.stringify([articles[index].id, url]) : url;
  const wanted = new Map();
  sources.forEach((item, index) => {
    const saved = new Set(articles[index].archive?.imageKeys);
    for (const url of item?.urls || []) {
      if (!readArchived || saved.has(hash(url))) wanted.set(byteKey(url, index), { url, index });
    }
  });
  const images = new Map();
  if (photos.length) await mapConcurrent([...wanted].slice(0, MAX_ILLUSTRATIONS), 3, async ([key, { url, index }]) => {
    try {
      const bytes = await deps.readIllustration(s => {
        if (readArchived) return readArchived(scope, url, s, articles[index].id);
        return readImage ? readImage(scope, url, s) : deps.download(url, s);
      }, signal);
      signal.throwIfAborted();
      if (bytes) images.set(key, await reduceImage(bytes));
    } catch (error) {
      if (error?.code === 'PHOTO_READ_BUSY') throw error;
      // Inaccessible images must not count as negative matches.
    }
  }, signal);

  const queries = [], positions = new Map();
  const positionKey = (sectionId, url, index) => JSON.stringify([sectionId, byteKey(url, index)]);
  const rows = articles.map(({ id, sectionId }, i) => {
    const s = sources[i];
    const indexes = [];
    for (const url of s?.urls || []) {
      const data = images.get(byteKey(url, i));
      if (!data) continue;
      const key = positionKey(sectionId, url, i);
      if (!positions.has(key)) {
        if (queries.length >= MAX_ILLUSTRATIONS) continue;
        positions.set(key, queries.length);
        queries.push({ section: sectionId, group: i, data });
      }
      indexes.push(positions.get(key));
    }
    const incomplete = s?.skipped || (photos.length > 0 && indexes.length < s?.urls.length);
    const state = !s || (incomplete && !indexes.length) ? 'unavailable' :
      !s.urls.length ? 'empty' : incomplete ? 'partial' : 'ready';
    return { id, state, indexes };
  });
  const candidates = queries.map(() => []);
  const missed = new Set(), readable = new Set();
  if (queries.length) {
    const sections = new Set(queries.map(q => q.section));
    const eligible = sections.has(null) ? photos : photos.filter(p => sections.has(p.sectionId));
    const starts = Array.from({ length: Math.ceil(eligible.length / BATCH) }, (_, n) => n * BATCH);
    const parallel = starts.length > 1 ? lanes : 1;
    // Keep a maximum of four thumbnail reads per job. Compare the same
    // contiguous slices, then merge in album order before applying the margin.
    const results = await mapConcurrent(starts, parallel, async i => {
      const batch = await mapConcurrent(eligible.slice(i, i + BATCH), 4 / parallel, async photo => {
        try {
          if (!photo.thumbUrl) throw Error('NO_THUMB');
          const bytes = await deps.readGallery(s => deps.readThumbnail(photo, s), signal);
          signal.throwIfAborted();
          return { id: photo.id, section: photo.sectionId, data: await reduceImage(bytes) };
        } catch (error) {
          if (error?.code === 'PHOTO_READ_BUSY') throw error;
          missed.add(photo.sectionId);
          return null;
        }
      }, signal);
      const gallery = batch.filter(Boolean);
      if (!gallery.length) return null;
      for (const photo of gallery) readable.add(photo.section);
      signal.throwIfAborted();
      const matches = await deps.compare(queries, gallery, signal);
      if (matches.length !== queries.length) throw Error('INCOMPLETE_BATCH');
      return matches;
    }, signal);
    for (const matches of results) matches?.forEach((ranked, n) => candidates[n].push(...ranked));
  }
  signal.throwIfAborted();
  const hits = candidates.map(best);
  return { matches: rows.map(({ id, state, indexes }, i) => {
    const section = articles[i].sectionId;
    if (['ready', 'partial'].includes(state) && missed.size && (section == null || missed.has(section))) {
      state = (section == null ? readable.size > 0 : readable.has(section)) ? 'partial' : 'unavailable';
    }
    const result = { id, state, photoIds: [...new Set(indexes.map(n => hits[n]).filter(Boolean))] };
    if ((readImage || readArchived) && result.photoIds.length) {
      result.imageMatches = {};
      for (const url of sources[i].urls) {
        const hit = hits[positions.get(positionKey(section, url, i))];
        if (hit) result.imageMatches[hash(url)] = hit;
      }
    }
    return result;
  }) };
}

// A reader that ignores cancellation keeps its read slot until it settles.
// The request deadline can still release the job slot.
function limitPhotoReads(limit, timeoutMs) {
  let active = 0;
  return async (read, signal) => {
    signal?.throwIfAborted();
    if (active >= limit) throw Object.assign(Error('Photo reads are busy'), { code: 'PHOTO_READ_BUSY' });
    active++;
    let timer;
    try {
      if (!timeoutMs) return await read(signal);
      const deadline = new AbortController();
      timer = setTimeout(() => deadline.abort(new globalThis.DOMException('Photo read timed out', 'TimeoutError')), timeoutMs);
      timer.unref();
      const readSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
      const bytes = await read(readSignal);
      readSignal.throwIfAborted();
      return bytes;
    } finally {
      clearTimeout(timer);
      active--;
    }
  };
}

async function matchBeforeDeadline(input, deps, signal) {
  signal.throwIfAborted();
  let abort;
  const deadline = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([match(input, deps, signal), deadline]); }
  finally { signal.removeEventListener('abort', abort); }
}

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

// Coalesce simultaneous views. Cache only IDs and status, never the photos themselves.
// Each request has already rechecked access and supplied its own visible photo manifest.
function createMatcher(overrides = {}) {
  const readTimeout = overrides.readTimeoutMs ?? READ_TIMEOUT;
  const deps = { readThumbnail, download: downloadIllustration, compare, ...overrides,
    readIllustration: limitPhotoReads(6, readTimeout), readGallery: limitPhotoReads(8, readTimeout) };
  const cache = new Map(), articleMatches = new Map(), articleJobs = new Map();
  let active = 0;
  const run = async (input, { background = false, cachedOnly = false, wait = false } = {}) => {
    const { scope, projectId, photos } = input;
    const articles = input.articles.map(prepareArticle);
    const manifests = new Map();
    const cacheKey = article => {
      const section = article.sectionId;
      if (!manifests.has(section)) {
        manifests.set(section, hash(section == null ? photos : photos.filter(photo => photo.sectionId === section)));
      }
      return [articleMatchKey(input, article), manifests.get(section)];
    };
    const scopeKey = article => articleScopeKey({ ...input, assetId: article.id });
    if (cachedOnly) return { matches: articles.flatMap(article => {
      const [version, manifest] = cacheKey(article);
      const entry = articleMatches.get(scopeKey(article));
      return entry?.expiresAt > Date.now() && entry.version === version && entry.manifest === manifest ? [entry.match] : [];
    }) };
    const versions = articles.map(cacheKey);
    const photoOrder = hash(photos);
    const key = hash([scope, projectId, !!input.readImage, !!input.readArchived, versions, photoOrder]);
    let item = cache.get(key);
    if (!item || item.expires <= Date.now()) {
      // Removing an article must leave the gallery batches and illustration
      // budget unchanged. The verifier treats each article's images as one group.
      const sameSection = articles.every(article => article.sectionId === articles[0]?.sectionId);
      const illustrationCount = articles.reduce((n, article) => n + (article.archive?.imageKeys?.length || 0), 0);
      const share = background && input.readArchived && sameSection && illustrationCount <= MAX_ILLUSTRATIONS;
      const sharedKeys = share ? versions.map(([version]) => hash([version, photoOrder])) : [];
      const existing = sharedKeys.map((sharedKey, index) => {
        const entry = articleMatches.get(scopeKey(articles[index]));
        if (entry?.version === versions[index][0] && entry.photoOrder === photoOrder &&
            entry.match.state === 'ready' && entry.expiresAt > Date.now()) return Promise.resolve(entry.match);
        return articleJobs.get(sharedKey)?.promise;
      });
      const missing = articles.flatMap((article, index) => existing[index] ? [] : [{ article, index }]);
      if (missing.length && active >= 2) throw Object.assign(Error('配图匹配繁忙'), { status: 429, code: 'MATCH_BUSY' });
      cache.delete(key);
      // Never evict an in-flight job: the next poll must join the same comparison.
      if (cache.size >= 64) {
        for (const [oldKey, old] of cache) {
          if (old.expires !== Infinity) { cache.delete(oldKey); break; }
        }
      }
      item = { expires: Infinity };
      cache.set(key, item);
      if (missing.length) {
        active++;
        const extraBatches = Math.max(0, Math.ceil(photos.length / BATCH) - 1);
        const budget = background ? Math.min(MAX_JOB_MS, TIMEOUT + extraBatches * 30_000) : TIMEOUT;
        const task = matchBeforeDeadline({ ...input, articles: missing.map(row => row.article) }, deps, AbortSignal.timeout(budget));
        missing.forEach(({ index }, position) => {
          existing[index] = task.then(result => result.matches[position]);
          if (share) articleJobs.set(sharedKeys[index], { task, promise: existing[index] });
        });
        // Keep a slot occupied while actual work, rather than a joined view,
        // runs. Clean up on both terminal paths without rejecting a detached promise.
        const finish = () => {
          active--;
          for (const { index } of missing) {
            if (articleJobs.get(sharedKeys[index])?.task === task) articleJobs.delete(sharedKeys[index]);
          }
        };
        void task.then(finish, finish);
      }
      item.result = Promise.all(existing).then(matches => {
        const result = { matches };
        item.expires = Date.now() + (result.matches.some(r => ['partial', 'unavailable'].includes(r.state)) ? 120000 : 3600000);
        for (const [index, match] of result.matches.entries()) {
          // A delivered hit can be verified against its own section even if
          // the multi-section job could not be shared. Joining another job
          // still requires the entire ordered gallery and illustration budget.
          if (match.state !== 'ready' && !Object.keys(match.imageMatches || {}).length) continue;
          const [version, manifest] = versions[index];
          const articleKey = scopeKey(articles[index]);
          const previous = articleMatches.get(articleKey);
          if (previous?.version === version && previous.manifest === manifest && previous.expiresAt > Date.now() &&
              previous.match.state === 'ready' && match.state !== 'ready') continue;
          articleMatches.delete(articleKey);
          articleMatches.set(articleKey, { version, match, manifest,
            photoOrder: input.readArchived && articles.length > 1 && !share ? null : photoOrder, expiresAt: item.expires });
          if (articleMatches.size > 256) articleMatches.delete(articleMatches.keys().next().value);
        }
        return result;
      }).catch(cause => {
        // Keep a terminal failure long enough for polling readers to observe it.
        if (background) item.expires = Date.now() + 30_000;
        else cache.delete(key);
        throw Object.assign(Error('配图匹配暂不可用', { cause }), { status: 422, code: 'MATCH_UNAVAILABLE' });
      });
      if (background) item.result.catch(() => {}); // The initiating reader may have disconnected.
    }
    if (background && !wait && item.expires === Infinity) return { pending: true, matches: [] };
    return item.result;
  };
  run.cachedArticle = key => articleMatches.get(key);
  run.forgetCachedArticle = (key, entry) => {
    if (articleMatches.get(key) === entry) articleMatches.delete(key);
  };
  return run;
}

const MATCH_FAILURE_TTL = 120_000;
const pendingResult = { matches: [], state: 'pending', pending: true, retryAfterMs: 2000 };
const emptyResult = state => ({ matches: [], state });
const lookupKey = input => input.articles.length && articleMatchKey(input, prepareArticle(input.articles[0]));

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

  async function work(key, claim, load) {
    let result;
    try {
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
      const partial = data.matches.some(row => ['partial', 'unavailable'].includes(row.state));
      result = { state: 'ready', manifest, data, expiresAt: now() + (partial ? MATCH_FAILURE_TTL : 3600000) };
    } catch (error) {
      const code = error.cause?.name === 'TimeoutError' ? 'MATCH_TIMEOUT'
        : ['MATCH_CHANGED', 'MATCH_BUSY', 'MATCH_TIMEOUT'].includes(error.code) ? error.code
          : [401, 403, 404].includes(error.status) ? 'MATCH_CHANGED' : 'MATCH_UNAVAILABLE';
      result = { state: 'failed', error: code, expiresAt: now() + MATCH_FAILURE_TTL };
    }
    try {
      await store.withLock(key, async () => {
        const entry = status(await store.get(key));
        if (entry?.state === 'pending' && entry.jobId === claim.jobId) {
          await store.set(key, { ...result, jobId: claim.jobId, version: claim.version });
        }
      });
    } catch (error) {
      // The shared lease still expires and reports a timeout if publishing fails.
      console.warn('[activity-article-match]', error.code || error.name);
    } finally { active--; }
  }

  return async (identity, load, { cachedOnly = false, canStart = () => true } = {}) => {
    const key = articleScopeKey(identity);
    let entry, stateError;
    try { entry = status(await store.get(key)); }
    catch (error) { stateError = error; }
    const localVersion = () => matcher.cachedArticle?.(key);
    const mayHaveResult = entry?.state === 'ready' || localVersion()?.expiresAt > now();
    const input = await load(mayHaveResult ? candidate => {
      const version = lookupKey(candidate);
      const local = localVersion();
      return (entry?.state === 'ready' && entry.version === version) ||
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
      if (sharedValid) return { ...entry.data, state: 'ready' };
      if (localValid) return { matches: [local.match], state: 'ready' };
      if (local?.version === version && manifest !== local.manifest) matcher.forgetCachedArticle?.(key, local);
      if (sameVersion && entry?.state === 'ready') await withClaimLock(key, async () => {
        if ((await store.get(key))?.jobId === entry.jobId) await store.delete(key);
      });
    }
    if (sameVersion && entry?.state === 'pending') return pendingResult;
    if (sameVersion && entry?.state === 'failed') return failure(entry);
    if (!article.archive?.imageKeys?.length) return emptyResult('unavailable');
    if (cachedOnly || !canStart()) return emptyResult('miss');

    let claim;
    const response = await withClaimLock(key, async () => {
      const latest = status(await store.get(key));
      if (latest?.version === version && latest.state === 'pending') return pendingResult;
      if (latest?.version === version && latest.state === 'failed') return failure(latest);
      // A different request completed while this one was validating.
      if (latest && latest.jobId !== entry?.jobId) return pendingResult;
      if (!canStart()) return emptyResult('miss');
      if (active >= 2) throw Object.assign(Error('配图匹配繁忙'), { status: 429, code: 'MATCH_BUSY' });
      const deadline = now() + MAX_JOB_MS + 30_000;
      const next = { jobId: randomUUID(), version, state: 'pending', deadline, expiresAt: deadline + MATCH_FAILURE_TTL };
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
      setImmediate(() => void work(key, claim, load));
    }
    return response;
  };
}

module.exports = {
  createMatcher, createArticlePhotoLookup, matchArticlePhotos: createMatcher(), illustrations, download, best, compare, reduceImage,
  normalizeReportImages, downloadReportImage, downloadIllustration, downloadImage, wechatImageUrl, isWechatImageSource,
  limitPhotoReads,
};
