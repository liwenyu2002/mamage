import { mapConcurrent } from '../../../server/lib/editor_shared/mapConcurrent.mjs';
import { assertCurrentSession, getToken, subscribeSessionChange } from '../services/sessionToken';
import { readImageFile } from './imageFile';
import { hasAsciiControl } from './asciiControl';
import { mergeNewsPhotos, normalizeNewsPhoto } from './newsPhotoSelection';
import { parseRecordId } from './recordId';
import { SAMPLE_SIZE, clearMatch, documentSample, gallerySample, photoDistance } from './cropSimilarity';

const LIMIT = 30;
const CONCURRENCY = 3;
const MAX_WORD_BYTES = 8 * 1024 * 1024;
const MAX_LIBRARY_BYTES = 2 * 1024 * 1024;
const MEDIA_PREFIX = '/api/image/';

function libraryUrl(value) {
  if (typeof value !== 'string') return null;
  const target = value.trim();
  if (!target || hasAsciiControl(target) || /[\\ \u007f]/.test(target)) return null;
  try {
    const url = new URL(target, window.location.origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== window.location.origin ||
        url.username || url.password || !url.pathname.startsWith(MEDIA_PREFIX) ||
        url.pathname.length === MEDIA_PREFIX.length || !url.searchParams.get('ma')) return null;
    return url.pathname + url.search;
  } catch {
    return null;
  }
}

export function draftWordPhotoCandidates(photos = []) {
  const compatible = photos.flatMap(item => {
    if (item?.uploadPlaceholder) return [];
    const photo = normalizeNewsPhoto(item);
    if (!photo || !libraryUrl(photo.url)) return [];
    return [libraryUrl(photo.thumbUrl) ? photo : { ...photo, thumbUrl: photo.url }];
  });
  return mergeNewsPhotos(compatible);
}

// createImageBitmap itself cannot be cancelled. Release any bitmap that finishes
// after the signal, while letting the matching run stop immediately.
function decodeThumbnail(blob, signal) {
  signal.throwIfAborted();
  const decoding = createImageBitmap(blob, { resizeWidth: SAMPLE_SIZE, resizeHeight: SAMPLE_SIZE, resizeQuality: 'medium' });
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    decoding.then(bitmap => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) bitmap.close();
      else resolve(bitmap);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

async function signature(blob, canvas, signal, sample, rotation = 0) {
  const bitmap = await decodeThumbnail(blob, signal);
  try {
    signal.throwIfAborted();
    canvas.fillStyle = '#fff';
    canvas.fillRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    if (rotation) {
      const radians = rotation * Math.PI / 180;
      const scale = 1 / (Math.abs(Math.sin(radians)) + Math.abs(Math.cos(radians)));
      canvas.save();
      try {
        canvas.translate(SAMPLE_SIZE / 2, SAMPLE_SIZE / 2);
        canvas.rotate(radians);
        canvas.scale(scale, scale);
        canvas.drawImage(bitmap, -SAMPLE_SIZE / 2, -SAMPLE_SIZE / 2, SAMPLE_SIZE, SAMPLE_SIZE);
      } finally { canvas.restore(); }
    } else canvas.drawImage(bitmap, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    return sample(canvas.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data);
  } finally {
    bitmap.close();
  }
}

async function wordSignature(blob, canvas, signal, rotation) {
  const view = new DataView(await blob.slice(0, 8).arrayBuffer());
  const png = blob.type === 'image/png' && view.byteLength === 8 &&
    view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a;
  const jpeg = blob.type === 'image/jpeg' && view.byteLength >= 3 &&
    view.getUint16(0) === 0xffd8 && view.getUint8(2) === 0xff;
  return png || jpeg ? signature(blob, canvas, signal, documentSample, rotation) : null;
}

// Ask for manual selection if different pictures compete for one photo.
// The exact same Word illustration may legitimately appear more than once.
async function rank(needles, candidates, checkSession) {
  const matches = new Map(), assigned = new Map(), ambiguous = new Set();
  let started = performance.now();
  for (const { number, pixels } of needles) {
    let best = null, nearest = Infinity, runnerUp = Infinity;
    for (const { photo, table } of candidates) {
      if (performance.now() - started > 8) {
        await new Promise(resolve => setTimeout(resolve, 0));
        checkSession();
        started = performance.now();
      }
      const score = photoDistance(pixels, table);
      if (score < nearest) {
        runnerUp = nearest;
        nearest = score;
        best = photo;
      } else {
        runnerUp = Math.min(runnerUp, score);
      }
    }
    if (!best || !clearMatch(nearest, runnerUp)) continue;
    const previous = assigned.get(best.id);
    if (previous && pixels.fine.some((value, i) => value !== previous[i])) ambiguous.add(best.id);
    assigned.set(best.id, pixels.fine);
    matches.set(number, best);
  }
  for (const [number, photo] of matches) if (ambiguous.has(photo.id)) matches.delete(number);
  return matches;
}

async function ignoreBadImage(load, signal) {
  try {
    return await load();
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

/**
 * Compare numbered Word image Blobs with photos already selected by the user.
 * Returns original photo records keyed by Word image number, for confirmation.
 * Unsupported, unreadable and ambiguous images have no entry. Abort rejects.
 */
export async function suggestWordPhotoMatches(images, photos, { signal } = {}) {
  signal?.throwIfAborted();
  const matches = new Map();
  if (typeof window === 'undefined' || typeof createImageBitmap !== 'function') return matches;

  const sources = new Map();
  for (const photo of (photos || []).slice(0, LIMIT)) {
    const id = parseRecordId(photo?.id);
    if (!id || photo.uploadPlaceholder || sources.has(id)) continue;
    const url = libraryUrl(photo.thumbUrl) || libraryUrl(photo.url);
    if (url) sources.set(id, { photo, url });
  }
  if (!sources.size) return matches;

  const element = document.createElement('canvas');
  element.width = element.height = SAMPLE_SIZE;
  const canvas = element.getContext('2d', { willReadFrequently: true, alpha: false });
  if (!canvas) return matches;

  const token = getToken();
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  const cancelOnSessionChange = () => {
    try { assertCurrentSession(token); }
    catch (error) { controller.abort(error); }
  };
  const checkSession = () => {
    cancelOnSessionChange();
    controller.signal.throwIfAborted();
  };
  const unsubscribe = subscribeSessionChange(cancelOnSessionChange);
  signal?.addEventListener('abort', abort, { once: true });
  const active = controller.signal;

  try {
    if (signal?.aborted) abort();
    const local = new Map();
    const decoded = new WeakMap();
    for (const image of (images || []).slice(0, LIMIT)) {
      const number = image?.number;
      const blob = image?.blob;
      if (!Number.isSafeInteger(number) || number < 1 || local.has(number) || !(blob instanceof Blob) ||
          !['image/png', 'image/jpeg'].includes(blob.type) || !blob.size || blob.size > MAX_WORD_BYTES) continue;
      const rotation = Number.isFinite(image.rotation) ? image.rotation % 360 : 0;
      local.set(number, { blob, rotation });
    }
    const needles = (await mapConcurrent(local, CONCURRENCY, async ([number, { blob, rotation }]) => {
      if (!decoded.has(blob)) decoded.set(blob, new Map());
      const variants = decoded.get(blob);
      if (!variants.has(rotation)) variants.set(rotation, ignoreBadImage(() => wordSignature(blob, canvas, active, rotation), active));
      return { number, pixels: await variants.get(rotation) };
    }, active)).filter(item => item.pixels);
    checkSession();
    if (!needles.length) return matches;

    const library = new Map();
    const candidates = (await mapConcurrent(sources.values(), CONCURRENCY, async ({ photo, url }) => {
      checkSession();
      if (!library.has(url)) library.set(url, ignoreBadImage(async () => {
        // The authorized media proxy URL already carries its own capability.
        const { blob, format } = await readImageFile(url, {
          signal: active, maxBytes: MAX_LIBRARY_BYTES, mode: 'same-origin',
          credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store',
        });
        if (!['png', 'jpg', 'webp'].includes(format)) return null;
        return signature(blob, canvas, active, gallerySample);
      }, active));
      return { photo, table: await library.get(url) };
    }, active)).filter(item => item.table);
    checkSession();
    return await rank(needles, candidates, checkSession);
  } finally {
    unsubscribe();
    signal?.removeEventListener('abort', abort);
  }
}
