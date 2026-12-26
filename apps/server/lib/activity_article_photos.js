const { execFile } = require('node:child_process');
const path = require('node:path');
const cheerio = require('cheerio');
const sharp = require('sharp');
const { mapConcurrent } = require('./editor_shared/mapConcurrent.mjs');
const { openPublicHttps } = require('./public_remote_fetch');
const { fetchWechatArticleHtml, assertAllowedWechatUrl } = require('./wechat_article_source');
const { unwrapProxyUrl } = require('./wechat_image_rehost');
const { hash, parsed } = require('./wechat_monitor_content');
const { readThumbnail } = require('./read_thumbnail');

const MAX_ILLUSTRATIONS = 60;
const BATCH = 128;
const TIMEOUT = 45000;

function checkImage(url) {
  if (url.protocol !== 'https:' || !/^mmbiz(?:-\w+)?\.qpic\.cn$/.test(url.hostname)
    || url.port || url.username || url.password) throw Error('UNSUPPORTED_IMAGE');
}

function illustrations(html, live = false) {
  const $ = cheerio.load(html);
  const urls = new Set();
  let skipped = false;
  const add = src => {
    if (!src || src.startsWith('data:')) return;
    try {
      const url = new URL(unwrapProxyUrl(src), 'https://mp.weixin.qq.com');
      if (url.protocol === 'http:') url.protocol = 'https:';
      checkImage(url);
      url.hash = '';
      urls.add(url.href);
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

async function source(article) {
  if (article.unavailable) return null;
  if (article.revisionId) {
    const blocks = parsed(article.blocks);
    return Array.isArray(blocks) && blocks.every(b => typeof b === 'string') ? illustrations(blocks.join('')) : null;
  }
  // Only a confirmed feed record can fall back to the public WeChat article.
  // Manual links, drafts and verification pages are never fetched as illustrations.
  if (!article.intelId) return null;
  const { html } = await fetchWechatArticleHtml(assertAllowedWechatUrl(article.url).href);
  return illustrations(html, true);
}

async function download(url, signal) {
  const { response } = await openPublicHttps(url, { validateUrl: checkImage, timeoutMs: 6000, maxRedirects: 1 });
  const chunks = [];
  let size = 0;
  const abort = () => response.destroy();
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    if (response.statusCode !== 200 || !/^image\/(png|jpeg|webp|gif|avif)/i.test(response.headers['content-type'])) {
      throw Error('INVALID_IMAGE');
    }
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) throw Error('IMAGE_TOO_LARGE');
      chunks.push(chunk);
    }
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

async function match({ articles, photos }, deps, signal) {
  const sources = await mapConcurrent(articles, 2, a => source(a).catch(() => null), signal);
  const urls = [...new Set(sources.flatMap(s => s?.urls || []))].slice(0, MAX_ILLUSTRATIONS);
  const images = new Map();
  if (photos.length) await mapConcurrent(urls, 3, async url => {
    try { images.set(url, await reduceImage(await deps.download(url, signal))); }
    catch { /* Inaccessible images must not count as negative matches. */ }
  }, signal);

  const queries = [], positions = new Map();
  const rows = articles.map(({ id, sectionId }, i) => {
    const s = sources[i];
    const indexes = [];
    for (const url of s?.urls || []) {
      if (!images.has(url)) continue;
      const key = [sectionId, url].join(':');
      if (!positions.has(key)) {
        if (queries.length >= MAX_ILLUSTRATIONS) continue;
        positions.set(key, queries.length);
        queries.push({ section: sectionId, data: images.get(url) });
      }
      indexes.push(positions.get(key));
    }
    const incomplete = s?.skipped || (photos.length > 0 && indexes.length < s?.urls.length);
    const state = !s || (incomplete && !indexes.length) ? 'unavailable' :
      !s.urls.length ? 'empty' : incomplete ? 'partial' : 'ready';
    return { id, state, indexes };
  });
  const candidates = queries.map(() => []);
  const missed = new Set();
  if (queries.length) {
    const sections = new Set(queries.map(q => q.section));
    const eligible = sections.has(null) ? photos : photos.filter(p => sections.has(p.sectionId));
    for (let i = 0; i < eligible.length; i += BATCH) {
      const batch = await mapConcurrent(eligible.slice(i, i + BATCH), 4, async photo => {
        try {
          if (!photo.thumbUrl) throw Error('NO_THUMB');
          return { id: photo.id, section: photo.sectionId, data: await reduceImage(await deps.readThumbnail(photo, signal)) };
        } catch { missed.add(photo.sectionId); return null; }
      }, signal);
      const gallery = batch.filter(Boolean);
      if (!gallery.length) continue;
      const matches = await deps.compare(queries, gallery, signal);
      matches.forEach((ranked, n) => candidates[n].push(...ranked));
    }
  }
  const hits = candidates.map(best);
  return { matches: rows.map(({ id, state, indexes }, i) => {
    const section = articles[i].sectionId;
    if (state === 'ready' && missed.size && (section == null || missed.has(section))) state = 'partial';
    return { id, state, photoIds: [...new Set(indexes.map(n => hits[n]).filter(Boolean))] };
  }) };
}

// Coalesce simultaneous views. Cache only IDs and status, never the photos themselves.
// Each request has already rechecked access and supplied its own visible photo manifest.
function createMatcher(overrides = {}) {
  const deps = { readThumbnail, download, compare, ...overrides };
  const cache = new Map();
  let active = 0;
  return async input => {
    const { scope, projectId, articles, photos } = input;
    const key = hash([scope, projectId, articles.map(({ id, revisionId, intelId, url, sectionId, unavailable }) =>
      [id, revisionId, intelId, url, sectionId, unavailable]), photos]);
    const previous = cache.get(key);
    if (previous?.expires > Date.now()) return previous.result;
    if (active >= 2) throw Object.assign(Error('配图匹配繁忙'), { status: 429, code: 'MATCH_BUSY' });
    active++;
    const item = { expires: Infinity };
    const signal = AbortSignal.timeout(TIMEOUT);
    item.result = match(input, deps, signal).then(result => {
      item.expires = Date.now() + (result.matches.some(r => ['partial', 'unavailable'].includes(r.state)) ? 120000 : 3600000);
      return result;
    }).catch(() => {
      cache.delete(key);
      throw Object.assign(Error('配图匹配暂不可用'), { status: 422, code: 'MATCH_UNAVAILABLE' });
    }).finally(() => { active--; });
    if (cache.size >= 64) cache.delete(cache.keys().next().value);
    cache.set(key, item);
    return item.result;
  };
}

module.exports = { createMatcher, matchArticlePhotos: createMatcher(), illustrations, download, best, compare, reduceImage };
