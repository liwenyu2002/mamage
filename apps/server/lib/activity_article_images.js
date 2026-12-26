const sharp = require('sharp');
const { createHash } = require('node:crypto');
const { withTransaction } = require('./db_transaction');
const { openPublicHttps } = require('./public_remote_fetch');
const { fetchWebContent } = require('./activity_article_content');
const { signature } = require('./activity_article_archive');
const { hash } = require('./wechat_monitor_content');
const { downloadIllustration } = require('./activity_article_photos');
const { downloadWebImage } = require('./activity_web_source');
const { mapConcurrent } = require('./editor_shared/mapConcurrent.mjs');
const { lockArchiveCapture, insertArchivedImages } = require('./queries/activity_assets');

function downloadSource(url, signal) {
  const host = new URL(url).hostname;
  return /(?:^|\.)(?:qpic\.cn|itc\.cn)$/.test(host)
    ? downloadIllustration(url, signal) : downloadWebImage(url, signal);
}

const maxImageBytes = 8 * 1024 * 1024;
const archiveBytes = 4 * 1024 * 1024;
const maxArchiveImages = 32;
const maxArchivedImageBytes = 768 * 1024;

async function encode(source, limit = maxImageBytes, signal) {
  const still = sharp(source, { limitInputPixels: 24000000 });
  const metadata = await still.metadata();
  if (!['jpeg', 'png', 'webp', 'gif', 'heif'].includes(metadata.format)) throw Error('INVALID_IMAGE');
  signal?.throwIfAborted();
  // WeChat banners often open on a white frame. Bound decoded animation as well as output bytes.
  if (metadata.format === 'gif') {
    const { width, height, pages } = metadata;
    if (pages > 1 && pages <= 240 && width * height * pages <= 48000000) {
      const animated = await sharp(source, { animated: true, limitInputPixels: 48000000 })
        .resize({ width: 1080, height: 1080, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 84, effort: 1 }).toBuffer();
      if (animated.length <= limit) return animated;
    }
  }

  const sizes = limit === maxImageBytes
    ? [[2048, 8192, 90]]
    : [[1600, 8192, 82], [1120, 6144, 70], [800, 4096, 58], [600, 3072, 46]];
  for (const [width, height, quality] of sizes) {
    signal?.throwIfAborted();
    const bytes = await still.clone().rotate().resize({ width, height, fit: 'inside', withoutEnlargement: true })
      .webp({ quality, effort: 2 }).toBuffer();
    if (bytes.length <= limit) return bytes;
  }
  throw Error('IMAGE_TOO_LARGE');
}

function archiveImageUrls(blocks) {
  return [...new Set(blocks.filter(block => block.type === 'image').map(block => block.url))];
}

function sampleUrls(urls) {
  if (urls.length <= maxArchiveImages) return urls;
  return Array.from({ length: maxArchiveImages }, (_, i) =>
    urls[Math.round(i * (urls.length - 1) / (maxArchiveImages - 1))]);
}

// Confirmation is the only time a version may capture bytes. A legacy URL cache
// is unsuitable as evidence even when the publisher still uses the same URL.
function createArchiveCapture({
  verify = (article, signal) => fetchWebContent(article, (url, options) => openPublicHttps(url, { ...options, signal })),
  download = downloadSource,
} = {}) {
  let activeCaptures = 0;
  return async (pool, scope, article, authorize) => {
    const urls = archiveImageUrls(article.blocks);
    const missing = () => ({ saved: 0, missing: urls.length });
    if (!urls.length || activeCaptures >= 2) return missing();
    activeCaptures++;
    try {
      const signal = AbortSignal.timeout(12000);
      const current = await verify(article, signal).catch(() => null);
      if (signal.aborted || !current || current.partial || signature(current.blocks) !== signature(article.blocks)) return missing();

      const selected = sampleUrls(urls);
      // Share the storage budget across the edition so early images cannot crowd out later ones.
      const bytesPerImage = Math.min(maxArchivedImageBytes, Math.floor(archiveBytes / selected.length));
      const captured = await mapConcurrent(selected, 3, async url => {
        try {
          signal.throwIfAborted();
          const source = await download(url, signal);
          signal.throwIfAborted();
          const bytes = await encode(source, bytesPerImage, signal);
          signal.throwIfAborted();
          return [article.id, hash(url), createHash('sha256').update(bytes).digest('hex'), bytes];
        } catch { return null; }
      });
      const images = captured.filter(Boolean);
      if (!images.length) return missing();

      // Fetch and encode outside the transaction. Lock only to recheck the approval and insert the bytes.
      const saved = await withTransaction(pool, async db => {
        if (authorize && !(await authorize(db))) return 0;
        if (!await lockArchiveCapture(db, scope, article)) return 0;
        return insertArchivedImages(db, article.id, images);
      });
      return { saved, missing: urls.length - saved };
    } finally { activeCaptures--; }
  };
}

module.exports = { archiveImageUrls, encodeArchiveImage: encode, createArchiveCapture, captureArchiveImages: createArchiveCapture() };
