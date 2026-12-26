const { randomBytes } = require('node:crypto');
const { extname } = require('node:path');
const { pipeline } = require('node:stream/promises');
const store = require('./cos_storage');
const shareDao = require('./queries/share_links');
const { parseRecordId } = require('./record_id');
const { authorizeMediaKey, publicPhotoMedia, unitIdFromKey, verifyPayload } = require('./media_access');
const { boundedMediaStream, isMediaErrorDocument } = require('./media_read_stream');
const { createVideoDownloads, mediaFilename, parseZipIds } = require('./video_download');
const { createSharedStore } = require('./shared_runtime_state');

const TICKET_TTL_MS = 2 * 60 * 1000;
const STORAGE_TIMEOUT_MS = 15000;
const MAX_FILE_BYTES = 100 * 1024 ** 3;
const allowedPrefixes = String(process.env.IMAGE_PROXY_KEY_PREFIXES || 'uploads/')
  .split(',').map(prefix => prefix.trim()).filter(Boolean);
const canStream = key => store.isSafeKey(key) && allowedPrefixes.some(prefix => key.startsWith(prefix));
const failure = (status, message) => Object.assign(new Error(message), { status });

function downloadSource(value, photo, share) {
  const url = new URL(value || '', 'http://mamage.local');
  const token = url.searchParams.get('ma');
  const grant = verifyPayload(token);
  const key = grant?.t === 'share' && grant.sh === Number(share.id) && grant.p === Number(photo.id) ? grant.k : null;
  if (!key || !canStream(key) || (unitIdFromKey(key) && unitIdFromKey(key) !== Number(share.unit_id))) return null;
  return { key, token };
}

function downloadCandidates(photo, share) {
  const media = publicPhotoMedia(photo, share.id);
  if (!media.downloadAvailable) throw failure(409, 'SHARED_MEDIA_UNAVAILABLE');
  const main = media.type === 'video' || photo.url ? downloadSource(media.url, photo, share) : null;
  const thumb = downloadSource(media.thumbUrl, photo, share);
  const rendition = downloadSource(media.publicDownloadUrl, photo, share);
  const fallback = rendition && rendition.key !== main?.key && rendition.key !== thumb?.key ? rendition : null;
  if (!main && (photo.url || !fallback)) throw failure(409, 'SHARED_MEDIA_UNAVAILABLE');
  return { photo, main, fallback, video: media.type === 'video' };
}

function missingObject(error) {
  const code = error?.Code || error?.code || error?.name;
  const status = error?.$metadata?.httpStatusCode || error?.statusCode || error?.status;
  return code === 'NoSuchKey' || code === 'NotFound' || status === 404 && (!code || ['Error', 'Unknown'].includes(code));
}

async function storedObject(source, signal) {
  signal.throwIfAborted();
  try {
    const object = await store.headObject(source.key, { signal });
    if (isMediaErrorDocument(object.ContentType)) throw failure(502, 'SHARE_DOWNLOAD_FAILED');
    return object;
  } catch (error) {
    if (!signal.aborted && missingObject(error)) return null;
    throw error;
  }
}

async function chooseSources(candidates, signal, single) {
  const choices = new Array(candidates.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, candidates.length) }, async () => {
    while (next < candidates.length) {
      signal.throwIfAborted();
      const index = next++;
      const { main, fallback } = candidates[index];
      // A storage permission error or outage never qualifies as a missing original.
      if (main && (!fallback && !single || await storedObject(main, signal))) choices[index] = false;
      else {
        if (!fallback || !await storedObject(fallback, signal)) throw failure(409, 'SHARED_MEDIA_UNAVAILABLE');
        choices[index] = true;
      }
    }
  }));
  return choices;
}

function downloadRow(candidate, highQuality, single) {
  const { photo, main, fallback, video } = candidate;
  const source = highQuality ? fallback : main;
  if (!source) throw failure(409, 'SHARED_MEDIA_UNAVAILABLE');
  const row = { ...source, id: Number(photo.id), title: photo.title, type: video ? 'video' : 'normal', url: source.key };
  const name = mediaFilename(row);
  const ext = extname(name);
  const stem = name.slice(0, -ext.length);
  return { ...row, name: (single ? stem.slice(0, -String(row.id).length - 1) : stem)
    + (highQuality ? '（高清版）' : '') + ext };
}

function registerPublicShareDownload(router, pool) {
  const tickets = createSharedStore('public-share-zip-ticket', { db: pool });
  const downloads = createVideoDownloads({ pool, storage: store });

  async function authorize(row) {
    if (!await authorizeMediaKey(row.key, row.token, pool)) throw failure(403, 'SHARED_MEDIA_UNAVAILABLE');
  }

  async function selection(code, ids, projectId) {
    const share = await shareDao.findPublicShare(pool, code);
    if (!share) throw failure(404, 'NOT_FOUND');
    if (share.revoked_at) throw failure(410, 'REVOKED');
    if (shareDao.isPublicShareExpired(share)) throw failure(410, 'EXPIRED');
    if (share.folder_share_id && !projectId) throw failure(400, 'INVALID_PROJECT');
    const photos = await shareDao.findPublicDownloadPhotos(pool, share, ids, projectId);
    const byId = new Map(photos.map(photo => [Number(photo.id), photo]));
    if (ids.some(id => !byId.has(id))) throw failure(404, 'PHOTO_NOT_FOUND');
    return { share, candidates: ids.map(id => downloadCandidates(byId.get(id), share)) };
  }

  function handle(handler) {
    return async (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      try { await handler(req, res); }
      catch (error) {
        if (res.destroyed) return;
        if (res.headersSent) { res.destroy(); return; }
        if (!error.status) console.error('[public-share-download]', error.code || error.name);
        res.status(error.status || 500).json({ error: error.status ? error.message : 'SHARE_DOWNLOAD_FAILED' });
      }
    };
  }

  router.post('/:code/download-ticket', handle(async (req, res) => {
    const ids = parseZipIds(req.body?.photoIds);
    const projectId = req.body?.projectId == null ? null : parseRecordId(req.body.projectId);
    if (req.body?.projectId != null && !projectId) throw failure(400, 'INVALID_PROJECT');
    const format = req.body?.format ?? 'zip';
    if (!['zip', 'file'].includes(format) || format === 'file' && ids.length !== 1) throw failure(400, 'INVALID_DOWNLOAD_FORMAT');
    const { share, candidates } = await selection(req.params.code, ids, projectId);
    if (res.destroyed) return;
    const controller = new AbortController();
    const close = () => controller.abort();
    const timer = setTimeout(close, STORAGE_TIMEOUT_MS);
    res.once('close', close);
    try {
      const choices = await chooseSources(candidates, controller.signal, format === 'file');
      controller.signal.throwIfAborted();
      const highQualityIds = ids.filter((_, index) => choices[index]);
      await tickets.pruneExpired();
      const ticket = randomBytes(24).toString('base64url');
      await tickets.set(ticket, { expiresAt: Date.now() + TICKET_TTL_MS, code: req.params.code, shareId: share.id, ids, projectId, format, highQualityIds });
      res.json({ ticket, highQualityCount: highQualityIds.length });
    } finally {
      clearTimeout(timer);
      res.off('close', close);
      close();
    }
  }));

  router.get('/:code/download', handle(async (req, res) => {
    const ticket = req.query.ticket;
    if (req.method !== 'GET' || typeof ticket !== 'string' || !/^[\w-]{32}$/.test(ticket)) {
      throw failure(400, 'INVALID_DOWNLOAD_TICKET');
    }
    const entry = await tickets.consume(ticket);
    if (!entry || entry.code !== req.params.code || entry.expiresAt <= Date.now()) throw failure(410, 'DOWNLOAD_TICKET_EXPIRED');
    const { share, candidates } = await selection(entry.code, entry.ids, entry.projectId);
    if (share.id !== entry.shareId) throw failure(410, 'DOWNLOAD_TICKET_EXPIRED');
    const single = entry.format === 'file';
    const highQualityIds = new Set(entry.highQualityIds);
    const rows = candidates.map(candidate => downloadRow(candidate, highQualityIds.has(Number(candidate.photo.id)), single));
    if (single) {
      const row = rows[0];
      await authorize(row);
      if (res.destroyed) return;
      const controller = new AbortController();
      const close = () => controller.abort();
      const timer = setTimeout(close, STORAGE_TIMEOUT_MS);
      res.once('close', close);
      let object;
      try {
        object = await store.getObject(row.key, { signal: controller.signal });
        clearTimeout(timer);
        if (!object.Body?.pipe || object.ContentRange || isMediaErrorDocument(object.ContentType)) {
          throw failure(502, 'SHARE_DOWNLOAD_FAILED');
        }
        if (Number(object.ContentLength) > MAX_FILE_BYTES) throw failure(413, 'MEDIA_TOO_LARGE');
        const stream = boundedMediaStream(object.Body, {
          length: object.ContentLength, maxBytes: MAX_FILE_BYTES, idleTimeoutMs: 60000, signal: controller.signal,
        });
        const ext = extname(row.name);
        const actualExt = store.extFromFilenameOrMime(row.key, object.ContentType, ext);
        res.setHeader('Content-Disposition', store.buildAttachmentDisposition(row.name.slice(0, -ext.length) + actualExt));
        res.setHeader('Content-Type', object.ContentType || 'application/octet-stream');
        res.setHeader('X-Accel-Buffering', 'no');
        if (object.ContentLength != null) res.setHeader('Content-Length', String(object.ContentLength));
        await pipeline(stream, res);
      } finally {
        clearTimeout(timer);
        res.off('close', close);
        close();
        object?.Body?.destroy?.();
      }
      return;
    }
    req.body = { zipName: share.title || share.projectName || 'MaMage 分享' };
    await downloads.streamRows(req, res, rows, { beforeOpen: authorize });
  }));
}

module.exports = { registerPublicShareDownload };
