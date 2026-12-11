const { randomBytes } = require('node:crypto');
const store = require('./cos_storage');
const shareDao = require('./queries/share_links');
const { parseRecordId } = require('./record_id');
const { authorizeMediaKey, publicPhotoMedia, unitIdFromKey, verifyPayload } = require('./media_access');
const { savedDisplayKey } = require('./photo_tone/artifacts.cjs');
const { createVideoDownloads, mediaFilename, parseZipIds } = require('./video_download');
const { createSharedStore } = require('./shared_runtime_state');

const TICKET_TTL_MS = 2 * 60 * 1000;
const allowedPrefixes = String(process.env.IMAGE_PROXY_KEY_PREFIXES || 'uploads/')
  .split(',').map(prefix => prefix.trim()).filter(Boolean);
const canStream = key => store.isSafeKey(key) && allowedPrefixes.some(prefix => key.startsWith(prefix));
const failure = (status, message) => Object.assign(new Error(message), { status });

function downloadRow(photo, share) {
  const media = publicPhotoMedia(photo, share.id);
  const url = new URL(media.url || '', 'http://mamage.local');
  const token = url.searchParams.get('ma');
  const grant = verifyPayload(token);
  const sourceKey = grant?.t === 'share' && grant.sh === Number(share.id) && grant.p === Number(photo.id) ? grant.k : null;
  if (!sourceKey || !canStream(sourceKey) || (unitIdFromKey(sourceKey) && unitIdFromKey(sourceKey) !== Number(share.unit_id))) {
    throw failure(409, 'SHARED_MEDIA_UNAVAILABLE');
  }
  const original = url.searchParams.get('original') === '1';
  const key = original ? sourceKey : savedDisplayKey(photo, sourceKey);
  const row = { id: Number(photo.id), title: photo.title, type: media.type || photo.type, url: key,
    original, key, sourceKey, token };
  return { ...row, name: mediaFilename(row) };
}

function registerPublicShareDownload(router, pool) {
  const tickets = createSharedStore('public-share-zip-ticket', { db: pool });
  const downloads = createVideoDownloads({ pool, storage: store });

  async function selection(code, ids, projectId) {
    const share = await shareDao.findPublicShare(pool, code);
    if (!share) throw failure(404, 'NOT_FOUND');
    if (share.revoked_at) throw failure(410, 'REVOKED');
    if (share.expires_at ? new Date(share.expires_at).getTime() <= Date.now() : share.unit_id != null) {
      throw failure(410, 'EXPIRED');
    }
    if (share.folder_share_id && !projectId) throw failure(400, 'INVALID_PROJECT');
    const photos = await shareDao.findPublicDownloadPhotos(pool, share, ids, projectId);
    const byId = new Map(photos.map(photo => [Number(photo.id), photo]));
    if (ids.some(id => !byId.has(id))) throw failure(404, 'PHOTO_NOT_FOUND');
    return { share, rows: ids.map(id => downloadRow(byId.get(id), share)) };
  }

  function handle(handler) {
    return async (req, res) => {
      res.setHeader('Cache-Control', 'private, no-store');
      try { await handler(req, res); }
      catch (error) {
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
    const { share } = await selection(req.params.code, ids, projectId);
    await tickets.pruneExpired();
    const ticket = randomBytes(24).toString('base64url');
    await tickets.set(ticket, { expiresAt: Date.now() + TICKET_TTL_MS, code: req.params.code, shareId: share.id, ids, projectId });
    res.json({ ticket });
  }));

  router.get('/:code/download', handle(async (req, res) => {
    const ticket = req.query.ticket;
    if (req.method !== 'GET' || typeof ticket !== 'string' || !/^[\w-]{32}$/.test(ticket)) {
      throw failure(400, 'INVALID_DOWNLOAD_TICKET');
    }
    const entry = await tickets.consume(ticket);
    if (!entry || entry.code !== req.params.code || entry.expiresAt <= Date.now()) throw failure(410, 'DOWNLOAD_TICKET_EXPIRED');
    const { share, rows } = await selection(entry.code, entry.ids, entry.projectId);
    if (share.id !== entry.shareId) throw failure(410, 'DOWNLOAD_TICKET_EXPIRED');
    req.body = { zipName: share.title || share.projectName || 'MaMage 分享' };
    await downloads.streamRows(req, res, rows, {
      async beforeOpen(row) {
        const context = {};
        if (!await authorizeMediaKey(row.sourceKey, row.token, pool, context)
          || !row.original && savedDisplayKey(context.photo, row.sourceKey) !== row.key) {
          throw failure(410, 'SHARED_MEDIA_UNAVAILABLE');
        }
      },
    });
  }));
}

module.exports = { registerPublicShareDownload };
