const archiveStorage = require('./activity_archive_storage');
const { archiveBytes, maxArchiveImages, maxArchivedImageBytes, minArchivedImageBytes } = require('./activity_article_limits');
const sharp = require('sharp');
const { createHash } = require('node:crypto');
const { withTransaction } = require('./db_transaction');
const { normalizeUrl } = require('./activity_values');
const { openPublicHttps } = require('./public_remote_fetch');
const { fetchWebContent, wechatContent } = require('./activity_article_content');
const { fetchWechatArticleHtml } = require('./wechat_article_source');
const { parseWechatEdition } = require('./activity_wechat_edition');
const { loadArchives, signature } = require('./activity_article_archive');
const { hash } = require('./wechat_monitor_content');
const { downloadIllustration, wechatImageUrl } = require('./activity_article_photos');
const { isRestricted } = require('./activity_web_backoff');
const { downloadWebImage } = require('./activity_web_source');
const { mapConcurrent } = require('./editor_shared/mapConcurrent.mjs');
const { linkedArticles, lockArchiveCapture, archivedImageInventory, insertArchivedImages } = require('./queries/activity_assets');

function downloadSource(url, signal) {
  const host = new URL(url).hostname;
  return /(?:^|\.)(?:qpic\.cn|itc\.cn)$/.test(host)
    ? downloadIllustration(url, signal) : downloadWebImage(url, signal);
}

const maxImageBytes = 8 * 1024 * 1024;

// The general illustration reader collapses non-200 responses into INVALID_IMAGE.
// The scheduled WeChat job needs the CDN status to pause the whole queue.
async function downloadWechatImage(url, signal) {
  const { response } = await openPublicHttps(url, {
    signal, timeoutMs: 6000, maxRedirects: 1, validateUrl: next => wechatImageUrl(next.href),
  });
  const abort = () => response.destroy();
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    if (response.statusCode !== 200) throw Object.assign(Error('INVALID_IMAGE'), { httpStatus: response.statusCode });
    if (!/^image\/(png|jpeg|webp|gif|avif)\s*(;|$)/i.test(response.headers['content-type'])) throw Error('INVALID_IMAGE');
    if (Number(response.headers['content-length']) > maxImageBytes) throw Error('IMAGE_TOO_LARGE');
    let size = 0;
    const chunks = [];
    for await (const chunk of response) {
      size += chunk.length;
      if (size > maxImageBytes) throw Error('IMAGE_TOO_LARGE');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  } finally {
    signal.removeEventListener('abort', abort);
    response.destroy();
  }
}

const maxStillPixels = 24000000;
const maxProbeFrames = 24;
const probeSide = 48;

async function visibleFrame(source, { width, height, pageHeight, pages }, signal) {
  // Decode a bounded prefix in one pass so dependent GIF/WebP frames are
  // composited in order. Only thumbnails enter the pixel inspection.
  const count = Math.min(pages, maxProbeFrames, Math.floor(maxStillPixels / (width * (pageHeight || height))));
  if (!count) throw Error('IMAGE_TOO_LARGE');
  const { data, info } = await sharp(source, { pages: count, limitInputPixels: maxStillPixels })
    .resize({ width: probeSide, height: probeSide, fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  signal?.throwIfAborted();

  const pixels = info.width * (info.pageHeight || info.height);
  const stride = pixels * 4;
  const minVisible = Math.min(pixels, Math.max(2, Math.ceil(pixels / 100)));
  for (let offset = 0; offset + stride <= data.length; offset += stride) {
    let visible = 0;
    for (let i = offset; i < offset + stride; i += 4) {
      // Measure contrast against a white reader surface, accounting for alpha.
      const contrast = (255 - Math.min(data[i], data[i + 1], data[i + 2])) * data[i + 3];
      if (contrast >= 24 * 255 && ++visible >= minVisible) return offset / stride;
    }
  }
  throw Error('IMAGE_NO_VISIBLE_FRAME');
}

async function encode(source, limit = maxImageBytes, signal) {
  let still = sharp(source, { limitInputPixels: maxStillPixels });
  const metadata = await still.metadata();
  if (!['jpeg', 'png', 'webp', 'gif', 'heif'].includes(metadata.format)) throw Error('INVALID_IMAGE');
  signal?.throwIfAborted();
  // Preserve a small GIF animation when both decoded pixels and output fit.
  const { width, height, pageHeight, pages, format } = metadata;
  if (format === 'gif' && pages > 1 && pages <= 240 && width * (pageHeight || height) * pages <= 48000000) {
    const animated = await sharp(source, { animated: true, limitInputPixels: 48000000 })
      .resize({ width: 1080, height: 1080, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 84, effort: 1 }).toBuffer();
    signal?.throwIfAborted();
    if (animated.length <= limit) return animated;
  }

  if ((format === 'gif' || format === 'webp') && pages > 1) {
    const page = await visibleFrame(source, metadata, signal);
    if (page) still = sharp(source, { page, limitInputPixels: maxStillPixels });
  }

  const sizes = limit === maxImageBytes
    ? [[2048, 8192, 90]]
    : [[1600, 8192, 82], [1120, 6144, 70], [800, 4096, 58], [600, 3072, 46]];
  let smallest = Infinity;
  for (const [width, height, quality] of sizes) {
    signal?.throwIfAborted();
    const bytes = await still.clone().rotate().resize({ width, height, fit: 'inside', withoutEnlargement: true })
      .webp({ quality, effort: 2 }).toBuffer();
    if (bytes.length <= limit) return bytes;
    smallest = Math.min(smallest, bytes.length);
  }
  throw Object.assign(Error('IMAGE_TOO_LARGE'), { encodedBytes: smallest });
}

function archiveImageUrls(blocks) {
  const urls = new Set();
  for (const block of blocks) {
    if (block?.type === 'image' && typeof block.url === 'string' && block.url.trim()) urls.add(block.url);
  }
  return [...urls];
}

function sampleUrls(urls) {
  if (urls.length <= maxArchiveImages) return urls;
  return Array.from({ length: maxArchiveImages }, (_, i) =>
    urls[Math.round(i * (urls.length - 1) / (maxArchiveImages - 1))]);
}

function archiveImagePlan({ blocks, imageKeys = [], imageBytes = 0 }) {
  const urls = archiveImageUrls(blocks);
  const stored = new Set(imageKeys);
  const saved = urls.filter(url => stored.has(hash(url))).length;
  const bytesLeft = Math.max(0, archiveBytes - imageBytes);
  const attempts = Math.max(0, Math.min(maxArchiveImages - stored.size, Math.floor(bytesLeft / minArchivedImageBytes)));
  const pending = sampleUrls(urls).filter(url => !stored.has(hash(url))).slice(0, attempts);
  return { saved, missing: urls.length - saved, pending, bytesLeft };
}

function archiveImageResult(article, reason = 'incomplete', encodedSizes) {
  const { saved, missing, pending, bytesLeft } = archiveImagePlan(article);
  if (!missing) return { saved, missing };
  if (article.unverified) return { saved, missing, reason: 'archive_unverified', retryable: false };
  // Failing one equal share is temporary. Retry if any remaining image might
  // still fit after smaller images have been saved, or its download failed.
  const limit = Math.min(bytesLeft, maxArchivedImageBytes);
  if (!pending.length || (encodedSizes && pending.every(url => encodedSizes.get(url) > limit))) {
    return { saved, missing, reason: 'limit', retryable: false };
  }
  return { saved, missing, reason, retryable: !['source_changed', 'access_changed'].includes(reason) };
}

// The retry already reads the linked edition. Keep its date and verified publisher
// locally; neither the retry payload nor a URL alone can establish the publisher.
async function loadArchiveRetry(db, ctx, eventId, assetId) {
  const rows = await linkedArticles(db, ctx.scope, [eventId], assetId);
  await loadArchives(db, ctx, rows, { capture: true, persist: false });
  const row = rows[0], copy = row?.capture;
  if (!copy || copy.unverified || !row.publishedAt || !copy.url.startsWith('https://mp.weixin.qq.com/s')) return copy;
  const report = ctx.reports?.get(copy.url);
  let publisher = row.publisher;
  if (!publisher && !row.revisionId && !row.webId && report?.publisher && !report.partial &&
      report.url === copy.url && report.title === copy.title && report.publishedAt === row.publishedAt &&
      Array.isArray(report.blocks) && signature(report.blocks) === signature(copy.blocks)) publisher = report.publisher;
  return publisher ? { ...copy, publisher, publishedAt: row.publishedAt } : copy;
}

async function verifySource(article, signal, open) {
  const read = (url, options) => open(url, {
    ...options, signal, validateUrl: next => {
      if (new URL(normalizeUrl(next.href)).search !== next.search) throw Error('INVALID_ARCHIVE_SOURCE');
      return options.validateUrl?.(next);
    },
  });
  if (!article.publisher || !article.publishedAt || !article.url.startsWith('https://mp.weixin.qq.com/s')) {
    return fetchWebContent(article, read);
  }
  const { html, finalUrl } = await fetchWechatArticleHtml(article.url, { open: read });
  if (finalUrl !== article.url) return null;
  // Neither parser may discard a changed caption, photo or repeated position.
  const original = wechatContent(article, html);
  if (!original || signature(original.blocks) !== signature(article.blocks)) return original;
  const edition = parseWechatEdition(article, html);
  return edition.publisher === article.publisher ? edition : null;
}

// Read only the publisher and addresses in the approved copy. Never reuse a mutable URL cache.
function createArchiveCapture({
  open = openPublicHttps, verify = (article, signal) => verifySource(article, signal, open),
  wechat = false, download = wechat ? downloadWechatImage : downloadSource,
  isActive = () => true, stopSignal,
  external = archiveStorage.enabled, storage,
} = {}) {
  const active = new Set();
  return async (pool, scope, article, authorize) => {
    const { pending, bytesLeft } = archiveImagePlan(article);
    const key = JSON.stringify([scope, article.id]);
    if (!pending.length || article.unverified) return archiveImageResult(article);
    if (active.size >= 2 || active.has(key)) return archiveImageResult(article, 'busy');
    active.add(key);
    try {
      const deadline = AbortSignal.timeout(12000);
      const restricted = wechat && new AbortController();
      const signal = wechat ? AbortSignal.any([deadline, restricted.signal, stopSignal].filter(Boolean)) : deadline;
      if (!isActive()) return archiveImageResult(article, 'access_changed');
      const current = await verify(article, signal).catch(() => null);
      if (signal.aborted || !current || current.partial) return archiveImageResult(article, 'source_unavailable');
      if (signature(current.blocks) !== signature(article.blocks)) return archiveImageResult(article, 'source_changed');

      const bytesPerImage = Math.min(maxArchivedImageBytes, Math.floor(bytesLeft / pending.length));
      const encodedSizes = new Map();
      const captured = await mapConcurrent(pending, 3, async url => {
        if (signal.aborted || !isActive()) return null;
        let source;
        try {
          source = await download(url, signal);
        } catch (error) {
          // A storage permission error must never trigger a publisher cooldown.
          if (wechat && isRestricted(error)) restricted.abort();
          return null;
        }
        if (!isActive() || signal.aborted) return null;
        let bytes;
        try {
          bytes = await encode(source, bytesPerImage, signal);
        } catch (error) {
          if (error.encodedBytes) encodedSizes.set(url, error.encodedBytes);
          return null;
        }
        if (signal.aborted || !isActive()) return null;
        try {
          const { sha, reference } = external()
            ? await archiveStorage.saveImage(scope, bytes, signal, storage)
            : { sha: createHash('sha256').update(bytes).digest('hex'), reference: bytes };
          return { key: hash(url), sha, reference, size: bytes.length };
        } catch { return null; }
      });
      // The publisher cooldown also applies if a concurrent write filled the archive.
      const cooldown = wechat && restricted.signal.aborted;
      const finish = (copy, reason) => {
        const result = archiveImageResult(copy, reason, reason || signal.aborted ? undefined : encodedSizes);
        if (cooldown) result.reason = 'restricted';
        return result;
      };
      if (!isActive()) return finish(article, 'access_changed');
      const images = captured.filter(Boolean);
      if (!images.length) return finish(article);

      // Check the edition, permission and remaining budget again under a short write lock.
      const inventory = await withTransaction(pool, async db => {
        if (authorize && !(await authorize(db))) return null;
        if (!await lockArchiveCapture(db, scope, article)) return null;
        const stored = await archivedImageInventory(db, article.id);
        const keys = new Set(stored.map(row => row.imageKey));
        let imageBytes = stored.reduce((sum, row) => sum + Number(row.imageBytes), 0);
        const inserts = [];
        for (const row of images) {
          if (keys.has(row.key) || keys.size >= maxArchiveImages || imageBytes + row.size > archiveBytes) continue;
          keys.add(row.key);
          imageBytes += row.size;
          inserts.push([article.id, row.key, row.sha, row.reference]);
        }
        if (!isActive()) return null;
        if (inserts.length) await insertArchivedImages(db, inserts);
        if (!isActive()) throw Error('ARCHIVE_CAPTURE_STOPPED');
        return { imageKeys: [...keys], imageBytes };
      }).catch(error => {
        if (!cooldown) throw error;
        // A failed transaction must still let the worker record the publisher refusal.
        return null;
      });
      if (!inventory) return finish(article, 'access_changed');
      return finish({ ...article, ...inventory });
    } finally { active.delete(key); }
  };
}

module.exports = { archiveImagePlan, archiveImageResult, loadArchiveRetry, encodeArchiveImage: encode, createArchiveCapture,
  captureArchiveImages: createArchiveCapture() };
