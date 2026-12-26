const sharp = require('sharp');
const { setImmediate: yieldToQueue } = require('node:timers/promises');
const { mapConcurrent } = require('./editor_shared/mapConcurrent.mjs');
const { compare, best, reduceImage, limitPhotoReads } = require('./activity_article_photos');
const { readThumbnail } = require('./read_thumbnail');
const { articleBody } = require('./activity_web_policy');
const { hash } = require('./wechat_monitor_content');

const MAX_IMAGES = 32;
const BATCH = 128;
const TOP = 5;
const MIN_CORRELATION = .58;
const CACHE_LIMIT = 6200;
const CACHE_TTL = 5 * 60 * 1000;
const ARCHIVAL = /资料图|资料照片|历史图|往[年届期]|去年|历届|示意图|配图与.*无关|仅供参考|(?:file|stock)[ _-]photo|previous (?:year|edition)/i;
const DECORATION = /(?:^|[\s/_.-])(?:favicons?|icons?|logos?|avatars?|qr[-_]?code|qr|emoji|sprite|banner|header|footer|divider|separator|share|button|spacer|pixel|placeholder)\d*(?:$|[\s/_.@-])|二维码|图标|头像|校徽|分[隔割]线|装饰图|扫码关注/i;

function illustrations(blocks) {
  const urls = new Set();
  for (const [i, block] of blocks.entries()) {
    if (block?.text && !articleBody(block.text)) break;
    if (block?.type !== 'image' || typeof block.url !== 'string' || !block.url || urls.has(block.url)) continue;
    const next = blocks[i + 1];
    const caption = next?.type === 'caption' ? next.text : '';
    const label = [block.alt, block.caption, block.text, caption].join(' ');
    if (ARCHIVAL.test(label) || DECORATION.test(label)) continue;
    try {
      const path = decodeURIComponent(block.url.split(/[?#]/, 1)[0]);
      if (!DECORATION.test(path) && !ARCHIVAL.test(path)) urls.add(block.url);
    } catch { /* Ignore a malformed asset without changing its storage key. */ }
  }
  const all = [...urls];
  if (all.length <= MAX_IMAGES) return all;
  return Array.from({ length: MAX_IMAGES }, (_, i) => all[Math.round(i * (all.length - 1) / (MAX_IMAGES - 1))]);
}

async function feature(bytes, illustration) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 8 * 1024 * 1024) return null;
  const image = sharp(bytes, { limitInputPixels: 24000000 });
  if (illustration) {
    const { width, height, pages, format } = await image.metadata();
    const short = Math.min(width, height), long = Math.max(width, height);
    if (!['jpeg', 'png', 'webp', 'heif', 'gif'].includes(format) || pages > 1 ||
      short < 160 || long < 240 || long > short * 3.5) return null;
  }
  const pixels = await image.rotate().resize(24, 24, { fit: 'fill' }).greyscale().removeAlpha()
    .extract({ left: 2, top: 2, width: 20, height: 20 }).raw().toBuffer();
  const vector = new Float32Array(pixels);
  const mean = pixels.reduce((sum, value) => sum + value, 0) / pixels.length;
  let norm = 0;
  for (let i = 0; i < vector.length; i++) {
    vector[i] -= mean;
    norm += vector[i] * vector[i];
  }
  if (!norm) return null;
  const scale = 1 / Math.sqrt(norm);
  for (let i = 0; i < vector.length; i++) vector[i] *= scale;
  return vector;
}

function consider({ vector, top }, candidate, id) {
  let score = 0;
  for (let i = 0; i < vector.length; i++) score += vector[i] * candidate[i];
  if (score < MIN_CORRELATION || (top.length === TOP && score <= top.at(-1).score)) return;
  top.push({ score, id });
  top.sort((a, b) => b.score - a.score);
  if (top.length > TOP) top.pop();
}

// Stop waiting for non-cooperative readers while propagating cancellation
// to storage streams and the Python child.
async function timed(signal, ms, run) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  let stop, timer;
  try {
    return await new Promise((resolve, reject) => {
      stop = () => { controller.abort(); reject(controller.signal.reason); };
      timer = setTimeout(stop, ms);
      signal?.addEventListener('abort', stop, { once: true });
      Promise.resolve(run(controller.signal)).then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

function eligible(albums) {
  const projects = new Map();
  for (const album of albums) {
    const { projectId, photos } = album || {};
    if (!Number.isSafeInteger(projectId) || projectId <= 0 || !Array.isArray(photos)) continue;
    if (!projects.has(projectId)) projects.set(projectId, new Map());
    const unique = projects.get(projectId);
    for (const photo of photos) {
      if (Number.isSafeInteger(photo?.id) && photo.id > 0 && typeof photo.thumbUrl === 'string' &&
        photo.thumbUrl.trim()) unique.set(photo.id, photo);
    }
  }
  return [...projects].filter(([, photos]) => photos.size >= 2);
}

function createRelatedMatcher(deps = {}) {
  const read = deps.readThumbnail || readThumbnail;
  const extract = deps.feature || feature;
  const reduce = deps.reduceImage || reduceImage;
  const rank = deps.compare || compare;
  const now = deps.now || Date.now;
  const imageTimeout = deps.imageTimeoutMs ?? 15000;
  const cache = new Map();
  const readIllustration = limitPhotoReads(6);
  const readGallery = limitPhotoReads(8);

  function thumbnail(photo, signal, transform) {
    return timed(signal, imageTimeout, async s => {
      const bytes = await readGallery(readSignal => read(photo, readSignal), s);
      s.throwIfAborted();
      return transform(bytes);
    });
  }

  async function prepareQueries(scope, urls, readImage, signal) {
    const images = await mapConcurrent(urls, 3, url => timed(signal, imageTimeout, async s => {
      const bytes = await readIllustration(readSignal => readImage(scope, url, readSignal), s);
      s.throwIfAborted();
      const vector = await extract(bytes, true);
      s.throwIfAborted();
      return vector && { vector, data: await reduce(bytes) };
    }).catch(error => {
      if (error?.code === 'PHOTO_READ_BUSY') throw error;
      return null;
    }), signal);
    // The same decoded illustration can appear under several CDN URLs.
    return [...new Map(images.filter(Boolean).map(q => [q.data, q])).values()];
  }

  // Only successful 400-float descriptors survive the job (~9.5 MiB at capacity).
  // Never reuse a previous manifest, ranking, thumbnail or failed read.
  async function descriptor(scope, photo, signal) {
    const key = hash([scope, photo.id, photo.thumbUrl]);
    const entry = cache.get(key);
    if (entry?.expires > now()) return entry.vector;
    cache.delete(key);
    try {
      const vector = await thumbnail(photo, signal, bytes => extract(bytes, false));
      if (!vector || signal?.aborted) return null;
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
      cache.set(key, { vector, expires: now() + CACHE_TTL });
      return vector;
    } catch (error) {
      if (error?.code === 'PHOTO_READ_BUSY') throw error;
      return null;
    }
  }

  async function shortlist(scope, photos, queries, signal) {
    const rows = queries.map(q => ({ ...q, top: [] }));
    for (let i = 0; i < photos.length; i += BATCH) {
      // Warm-cache scans also need to let cancellation and other jobs run.
      if (i) await yieldToQueue();
      const batch = photos.slice(i, i + BATCH);
      const vectors = await mapConcurrent(batch, 4, p => descriptor(scope, p, signal), signal);
      vectors.forEach((vector, j) => {
        if (vector) for (const row of rows) consider(row, vector, batch[j].id);
      });
    }
    return rows.filter(row => row.top.length);
  }

  async function verify(scope, photos, rows, signal) {
    if (rows.length < 2) return [];
    const selected = new Set(rows.flatMap(row => row.top.map(p => p.id)));
    if (selected.size < 2) return [];
    const candidates = photos.filter(p => selected.has(p.id));
    const queries = rows.map(row => ({ section: null, data: row.data }));
    const scores = rows.map(() => []);
    const originals = new Map();
    for (let i = 0; i < candidates.length; i += BATCH) {
      const batch = await mapConcurrent(candidates.slice(i, i + BATCH), 4, async photo => {
        try {
          const data = await thumbnail(photo, signal, reduce);
          return { id: photo.id, section: photo.sectionId ?? null, data };
        } catch (error) {
          cache.delete(hash([scope, photo.id, photo.thumbUrl]));
          if (error?.code === 'PHOTO_READ_BUSY') throw error;
          return null;
        }
      }, signal);
      const gallery = batch.filter(Boolean);
      if (!gallery.length) continue;
      const byId = new Map(gallery.map(p => [p.id, p.data]));
      const ranked = await timed(signal, deps.compareTimeoutMs ?? 45000, s => rank(queries, gallery, s));
      for (const [n, list] of scores.entries()) {
        for (const [score, reliable, id] of ranked[n]) {
          if (!byId.has(id) || !Number.isFinite(score)) continue;
          if (!originals.has(id)) originals.set(id, hash(byId.get(id)));
          list.push([score, reliable === true, id]);
        }
      }
    }
    // Let even an unreliable runner-up in another batch veto a near-tie.
    // A candidate shortlisted for a different query cannot create a hit.
    const hits = new Map();
    scores.forEach((list, i) => {
      const winner = best(list);
      if (!rows[i].top.some(p => p.id === winner)) return;
      const key = originals.get(winner);
      if (!hits.has(key)) hits.set(key, winner);
    });
    return [...hits.values()];
  }

  return async ({ scope, article, albums, readImage, signal, onIncomplete }) => {
    if (signal?.aborted || typeof readImage !== 'function' || !Array.isArray(article?.archive?.blocks) ||
      !Array.isArray(albums)) return [];
    const urls = illustrations(article.archive.blocks);
    if (urls.length < 2) return [];
    const projects = eligible(albums);
    if (!projects.length) return [];
    try {
      const queries = await prepareQueries(scope, urls, readImage, signal);
      if (queries.length < 2) return [];
      const results = [];
      for (const [projectId, unique] of projects) {
        signal?.throwIfAborted();
        const photos = [...unique.values()];
        const rows = await shortlist(scope, photos, queries, signal);
        try {
          const photoIds = await verify(scope, photos, rows, signal);
          if (photoIds.length >= 2) results.push({ projectId, photoIds });
        } catch {
          // A missing comparison batch could conceal a runner-up. Retry this scan sooner.
          onIncomplete?.(projectId);
        }
      }
      return signal?.aborted ? [] : results;
    } catch {
      onIncomplete?.();
      return [];
    }
  };
}

module.exports = { createRelatedMatcher };
