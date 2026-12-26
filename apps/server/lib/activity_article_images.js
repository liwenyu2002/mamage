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

const maxBytes = 8 * 1024 * 1024;
async function encode(source) {
  const still = sharp(source, { limitInputPixels: 24000000 });
  // WeChat banners often open on a white frame. Bound the total decoded
  // animation as well as the size of the stored WebP.
  if (source.subarray(0, 3).toString() === 'GIF') {
    const { width, height, pages } = await still.metadata();
    if (pages > 1 && pages <= 240 && width * height * pages <= 48000000) {
      const animated = await sharp(source, { animated: true, limitInputPixels: 48000000 })
        .resize({ width: 1080, height: 1080, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 84, effort: 1 }).toBuffer();
      if (animated.length <= maxBytes) return animated;
    }
  }
  const bytes = await still.rotate()
    .resize({ width: 2048, height: 8192, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 90 }).toBuffer();
  if (bytes.length > maxBytes) throw Error('IMAGE_TOO_LARGE');
  return bytes;
}

// Both the matcher and reader request exactly the same private copy. Its key
// cannot be served through the public uploads URL, or reused across workspaces.
function createArticleImages({ storage = require('./cos_storage'), download = downloadSource } = {}) {
  const active = new Map();
  async function load(key, url, signal) {
    if (storage.isConfigured()) {
      try { return await readThumbnail({ thumbUrl: key }, signal, storage); }
      catch (error) {
        if (error.code !== 'ENOENT' && error.name !== 'NoSuchKey' && error.$metadata?.httpStatusCode !== 404) throw error;
      }
    }
    signal.throwIfAborted();
    const source = await download(url, signal);
    signal.throwIfAborted();
    const bytes = await encode(source);
    signal.throwIfAborted();
    if (storage.isConfigured()) {
      await storage.uploadBuffer(key, bytes, { contentType: 'image/webp', cacheControl: 'private, no-store', signal });
    }
    signal.throwIfAborted();
    return bytes;
  }
  return async (scope, url, signal) => {
    signal?.throwIfAborted();
    const oldKey = 'private/activity-articles/' + hash([scope, url]) + '.webp';
    const gif = /(?:\.gif|[?&]wx_fmt=gif)(?:[?&#]|$)/i.test(url);
    const key = gif ? 'private/activity-articles/' + hash([scope, url, 'animated']) + '.webp' : oldKey;
    let entry = active.get(key);
    if (!entry) {
      const controller = new AbortController();
      const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      const result = load(key, url, deadline).catch(error => {
        deadline.throwIfAborted();
        if (!gif || !storage.isConfigured()) throw error;
        // A publisher may have removed the source since the original import.
        return readThumbnail({ thumbUrl: oldKey }, deadline, storage);
      }).finally(() => active.delete(key));
      entry = { controller, deadline, result, readers: 0 };
      active.set(key, entry);
    }
    entry.deadline.throwIfAborted();
    entry.readers++;
    let released = false, abort;
    function release() {
      if (released) return;
      released = true;
      entry.readers--;
    }
    try {
      if (!signal) return await entry.result;
      const cancelled = new Promise((_, reject) => {
        abort = () => {
          release();
          // Keep the last caller's read slot until the underlying load exits.
          if (entry.readers === 0) entry.controller.abort(signal.reason);
          else reject(signal.reason);
        };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
      const bytes = await Promise.race([entry.result, cancelled]);
      signal.throwIfAborted();
      return bytes;
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
      release();
    }
  };
}

module.exports = { createArticleImages, readImage: createArticleImages() };
