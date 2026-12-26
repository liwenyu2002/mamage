const sharp = require('sharp');
const { createMatcher, compare } = require('./activity_article_photos');
const { assetUrl, publicUrl, downloadWebImage } = require('./activity_web_source');
const { readThumbnail } = require('./read_thumbnail');
const { articleBody } = require('./activity_web_policy');

const MAX_VISUAL_IMAGES = 16;
const READ_TIMEOUT = 8000;
const BATCH_TIMEOUT = 45000;
const ARCHIVAL = /资料图|历史图|往[年届期]|去年|历届|示意图|配图与.*无关|仅供参考|file photo|stock photo|previous (?:year|edition)/i;
const DECORATION = /(?:^|[\s/_.-])(?:favicons?|icons?|logos?|avatars?|qr[-_]?code|qr|emoji|sprite|banner|header|footer|divider|separator|share|button)\d*(?:$|[\s/_.@-])|二维码|图标|头像|校徽|分隔线|扫码关注/i;

function illustrations(page) {
  const urls = new Set();
  const base = publicUrl(page.url).href;
  for (const [i, block] of page.blocks.entries()) {
    if (block?.text && !articleBody(block.text)) break;
    if (block?.type !== 'image' || typeof block.url !== 'string' || urls.has(block.url)) continue;
    const caption = page.blocks[i + 1];
    if (ARCHIVAL.test(block.alt) || (caption?.type === 'caption' && ARCHIVAL.test(caption.text))) continue;
    try {
      const url = assetUrl(block.url, base);
      if (!url || DECORATION.test(decodeURIComponent(new URL(url).pathname)) || DECORATION.test(block.alt || '')) continue;
      urls.add(url);
    } catch { /* Skip only this unverified asset. */ }
  }
  return [...urls];
}

function articlesFor(pages, sectionId, budget) {
  const rows = new Map();
  for (const page of pages.slice(0, 4)) {
    if (!Array.isArray(page?.blocks) || rows.has(page.url)) continue;
    try {
      const urls = illustrations(page);
      if (urls.length) rows.set(page.url, { urls, count: 0 });
    } catch { /* An invalid publisher URL cannot supply evidence. */ }
  }
  // Share the same budget fairly. A long article can use spare slots to
  // establish a repeating publisher stamp across eight or more illustrations.
  let remaining = budget;
  for (let i = 0; i < budget && remaining; i++) {
    for (const row of rows.values()) {
      if (remaining && i < row.urls.length) { row.count++; remaining--; }
    }
  }
  return Array.from(rows).filter(([, row]) => row.count > 0).map(([id, { urls, count }]) => {
    // Sample evenly, keeping both the lead photo and the closing group shot.
    const blocks = Array.from({ length: count }, (_, i) => {
      const index = count === 1 ? 0 : Math.round(i * (urls.length - 1) / (count - 1));
      return { type: 'image', url: urls[index] };
    });
    return { id, sectionId, archive: { blocks } };
  });
}

async function illustrationBytes(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw Error('INVALID_IMAGE');
  const { format, width, height, pages } = await sharp(bytes, { limitInputPixels: 24000000 }).metadata();
  const short = Math.min(width, height), long = Math.max(width, height);
  if (!['jpeg', 'png', 'webp', 'heif', 'gif'].includes(format) || pages > 1 ||
    short < 160 || long < 240 || long > short * 3.5) throw Error('NOT_AN_ILLUSTRATION');
  return bytes;
}

// A transport may still be waiting for DNS or response headers when cancelled.
async function interruptible(signal, run) {
  signal.throwIfAborted();
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([run(signal), stopped]); }
  finally { signal.removeEventListener('abort', abort); }
}

async function visualMatches({ scope, projectId, sectionId, photos, pages, active = () => true, onIncomplete, imageBudget = MAX_VISUAL_IMAGES, onImageSlots }, deps = {}) {
  const hits = new Map();
  onImageSlots?.(0);
  const controller = new AbortController();
  const { signal } = controller;
  function check() {
    if (signal.aborted) return false;
    try { if (active()) return true; }
    catch { /* Stop if leadership cannot be checked. */ }
    controller.abort();
    return false;
  }
  if (!check() || (sectionId !== null && !Number.isSafeInteger(sectionId))) return hits;
  const album = new Map();
  for (const photo of photos.slice(0, 256)) {
    if (!photo?.thumbUrl || !Number.isSafeInteger(photo.id) || photo.id <= 0 ||
      (sectionId !== null && sectionId !== photo.sectionId)) continue;
    album.set(photo.id, { id: photo.id, thumbUrl: photo.thumbUrl, sectionId: photo.sectionId });
  }
  if (!album.size) return hits;
  const budget = Math.min(MAX_VISUAL_IMAGES, Math.max(0, Math.floor(imageBudget) || 0));
  const articles = articlesFor(pages, sectionId, budget);
  onImageSlots?.(articles.reduce((count, article) => count + article.archive.blocks.length, 0));
  if (!articles.length) return hits;

  const download = deps.downloadWebImage || deps.download || downloadWebImage;
  const read = deps.readThumbnail || readThumbnail;
  const rank = deps.compare || compare;
  const monitor = setInterval(check, 200);
  const deadline = setTimeout(() => controller.abort(), deps.timeoutMs ?? BATCH_TIMEOUT);
  function run(fn, timeoutMs) {
    if (!check()) throw signal.reason;
    const limit = timeoutMs ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : signal;
    return interruptible(limit, fn);
  }
  try {
    // One short-lived matcher shares all reads and the runner-up margin across
    // gallery batches. Never use the reader's persistent article image store.
    const compared = new Set();
    const match = createMatcher({
      async download(url) {
        const bytes = await run(s => download(url, s), deps.imageTimeoutMs ?? READ_TIMEOUT);
        return illustrationBytes(bytes);
      },
      readThumbnail: photo => run(s => read(photo, s), READ_TIMEOUT),
      async compare(queries, gallery) {
        // Different CDN paths can decode to the very same reduced image.
        const unique = [...new Map(queries.map(q => [q.data, q])).values()];
        for (const { id } of gallery) compared.add(id);
        const ranked = await run(s => rank(unique, gallery, s));
        const byImage = new Map(unique.map((q, i) => [q.data, ranked[i]]));
        return queries.map(q => byImage.get(q.data));
      },
    });
    const { matches } = await run(() => match({ scope, projectId, articles, photos: [...album.values()] }));
    if (!check()) return hits;
    for (const { id, state, photoIds } of matches) {
      if (state === 'partial' || state === 'unavailable') onIncomplete?.(id);
      const ids = photoIds.filter(photoId => compared.has(photoId));
      // The caller decides how much weight a single verified photo can carry.
      if (ids.length) hits.set(id, ids);
    }
  } catch { onIncomplete?.(); }
  finally { clearInterval(monitor); clearTimeout(deadline); }
  return hits;
}

module.exports = { MAX_VISUAL_IMAGES, visualMatches };
