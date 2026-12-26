const sharp = require('sharp');
const { hash } = require('./wechat_monitor_content');
const { readThumbnail } = require('./read_thumbnail');
const { downloadIllustration } = require('./activity_article_photos');
const { downloadWebImage } = require('./activity_web_source');

function downloadSource(url, signal) {
  const host = new URL(url).hostname;
  return /(?:^|\.)(?:qpic\.cn|itc\.cn)$/.test(host)
    ? downloadIllustration(url, signal) : downloadWebImage(url, signal);
}

// Both the matcher and reader request exactly the same private copy. Its key
// cannot be served through the public uploads URL, or reused across workspaces.
function createArticleImages({ storage = require('./cos_storage'), download = downloadSource } = {}) {
  const active = new Map();
  async function load(key, url) {
    const signal = AbortSignal.timeout(15000);
    if (storage.isConfigured()) {
      try { return await readThumbnail({ thumbUrl: key }, signal, storage); }
      catch (error) {
        if (error.code !== 'ENOENT' && error.name !== 'NoSuchKey' && error.$metadata?.httpStatusCode !== 404) throw error;
      }
    }
    const source = await download(url, signal);
    const bytes = await sharp(source, { limitInputPixels: 24000000 }).rotate()
      .resize({ width: 2048, height: 8192, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 90 }).toBuffer();
    if (bytes.length > 8 * 1024 * 1024) throw Error('IMAGE_TOO_LARGE');
    if (storage.isConfigured()) {
      await storage.uploadBuffer(key, bytes, { contentType: 'image/webp', cacheControl: 'private, no-store', signal });
    }
    return bytes;
  }
  return (scope, url) => {
    const key = 'private/activity-articles/' + hash([scope, url]) + '.webp';
    if (!active.has(key)) active.set(key, load(key, url).finally(() => active.delete(key)));
    return active.get(key);
  };
}

module.exports = { createArticleImages, readImage: createArticleImages() };
