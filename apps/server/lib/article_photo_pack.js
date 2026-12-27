const crypto = require('node:crypto');
const { finished } = require('node:stream/promises');
const { ZipFile } = require('yazl');
const keys = require('../config/keys');
const storage = require('./cos_storage');
const { localUploadPath } = require('./photo_files');
const { createZipMediaReader } = require('./zip_media_source');
const { listDownloadPhotoRows } = require('./queries/photos');
const { withTransaction } = require('./db_transaction');
const { unitIdFromKey } = require('./media_access');
const { getBakedEdit } = require('./photo_tone/artifacts.cjs');
const { getMediaKind, isImageUrl, mediaFileExtension } = require('./editor_shared/mediaKind.mjs');
const { requirePhotosAccess, resolveWorkspace, WorkspaceAccessError } = require('./workspace_access');

const MAX_TEXT_BYTES = 512 * 1024;
const PLATFORMS = new Set(['xiaohongshu', 'weibo', 'wechat_article']);
const ARTICLE_TICKET = /^ap1\.[A-Za-z0-9_-]{43}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, fields) => object(value) && Object.keys(value).every(key => fields.includes(key));
const invalid = () => new WorkspaceAccessError('INVALID_ARTICLE_PACK', 400);

function parseArticlePack(pack, photoIds, rawIds) {
  if (!only(pack, ['platform', 'placements', 'texts']) || !PLATFORMS.has(pack.platform) ||
      !Array.isArray(pack.placements) || !pack.placements.length) throw invalid();
  const wechat = pack.platform === 'wechat_article';
  if (pack.placements.length > (wechat ? 1000 : 30)) {
    throw new WorkspaceAccessError('TOO_MANY_ARTICLE_PLACEMENTS', 413);
  }
  const placements = pack.placements.map(item => {
    if (!only(item, ['id', 'variant']) || !Number.isSafeInteger(item.id) || item.id < 1 ||
        !['original', 'display'].includes(item.variant)) throw invalid();
    return { id: item.id, variant: item.variant };
  });
  const ids = [...new Set(placements.map(item => item.id))];
  if (rawIds.length !== ids.length || photoIds.length !== ids.length ||
      photoIds.some((id, index) => id !== ids[index])) throw invalid();
  if (wechat) {
    if (Object.hasOwn(pack, 'texts')) throw invalid();
    return { platform: pack.platform, placements };
  }

  const texts = pack.texts;
  if (!only(texts, ['title', 'body', 'captions']) || typeof texts.title !== 'string' ||
      typeof texts.body !== 'string' || (Object.hasOwn(texts, 'captions') && typeof texts.captions !== 'string')) throw invalid();
  const captions = texts.captions || '';
  if ([texts.title, texts.body, captions].reduce((sum, value) => sum + Buffer.byteLength(value, 'utf8'), 0) > MAX_TEXT_BYTES) {
    throw new WorkspaceAccessError('ARTICLE_TEXT_TOO_LARGE', 413);
  }
  return { platform: pack.platform, placements, texts: { title: texts.title, body: texts.body, captions } };
}

function createArticleTicket() {
  return 'ap1.' + crypto.randomBytes(32).toString('base64url');
}

function isArticleTicket(ticket) { return ARTICLE_TICKET.test(ticket); }

// Keep the redemption secret out of shared storage. Replicas need both the
// ticket presented by the client and their shared signing secret to open it.
function articleTicketKey(ticket) {
  return 'article:' + crypto.createHash('sha256').update(ticket).digest('hex');
}

function encryptionKey(secret, ticket) {
  return crypto.createHmac('sha256', secret).update('mamage:article-zip:v1:').update(ticket).digest();
}

function sealArticleTicket(ticket, entry, secret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(secret, ticket), iv);
  const payload = Buffer.concat([cipher.update(JSON.stringify(entry), 'utf8'), cipher.final()]);
  return { expiresAt: entry.expiresAt, sealed: Buffer.concat([iv, cipher.getAuthTag(), payload]).toString('base64url') };
}

function openArticleTicket(ticket, sealed, secret) {
  if (typeof sealed !== 'string') return null;
  try {
    const data = Buffer.from(sealed, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(secret, ticket), data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8'));
  } catch { return null; }
}

function originalKey(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || /[\\\p{Cc}]/u.test(raw) || raw.startsWith('//')) return null;
  const bare = raw.split(/[?#]/, 1)[0];
  let source = bare;
  if (/^https?:\/\//i.test(bare)) {
    const url = new URL(bare);
    const bucket = storage.getBucket(), region = storage.getRegion();
    const bases = [keys.UPLOAD_BASE_URL, storage.getPublicBaseUrl(), storage.getEndpointUrl(),
      ...(bucket && region ? [`https://${bucket}.cos.${region}.myqcloud.com`, `https://${bucket}.cos.${region}.tencentcos.cn`] : [])];
    const owned = bases.some(base => {
      try { return new URL(base).origin === url.origin; } catch { return false; }
    });
    if (!owned || url.username || url.password) return null;
  } else if (/^\/?(?:api\/image\/)?uploads\//.test(bare)) {
    source = bare.replace(/^\/?api\/image\//, '/');
  } else return null;

  // Never reinterpret a traversing path as another storage object.
  const decoded = decodeURIComponent(bare);
  if (/[\\\p{Cc}]/u.test(decoded) || decoded.split('/').includes('..')) return null;
  const key = storage.keyFromUrlOrPath(source);
  if (!key?.startsWith('uploads/') || !storage.isSafeKey(key) || storage.keyFromUrlOrPath(key) !== key ||
      /[?#]/.test(key) || !isImageUrl(key) || /^uploads\/photo-edits\//i.test(key) ||
      /(?:^|\/)(?:(?:thumbs|thumbnails)\/|thumb[-_.][^/]+$)/i.test(key)) return null;
  return key;
}

function verifiedPhotoRenditions(row, unitId) {
  let original;
  try { original = originalKey(row.url); } catch { /* Malformed source records are unavailable. */ }
  const sourceUnit = original && unitIdFromKey(original);
  if (sourceUnit && sourceUnit !== Number(unitId)) original = null;
  return { original, display: getBakedEdit(row)?.url || original };
}

async function articleSources(pool, req, photoIds, pack, expectedUnit) {
  return withTransaction(pool, async db => {
    // Do not reuse a cached scope from earlier middleware. Read the current
    // account visibility and memberships with the source records.
    const access = { user: req.user, get: name => req.get(name) };
    const workspace = await resolveWorkspace(access, db);
    const unitId = workspace.enabled ? String(workspace.unitId || 'legacy') : null;
    const requested = access.get('x-mamage-unit-id');
    if ((requested && requested !== (unitId ?? 'legacy')) || (expectedUnit !== undefined && expectedUnit !== unitId)) {
      throw new WorkspaceAccessError('UNIT_FORBIDDEN');
    }
    if (!workspace.orgId) throw new WorkspaceAccessError('UNIT_FORBIDDEN');
    const allowed = await requirePhotosAccess(access, photoIds, 'read', db);
    const units = new Map(allowed.map(row => [Number(row.id), Number(row.unit_id)]));
    const rows = await listDownloadPhotoRows(db, photoIds, workspace.orgId);
    const byId = new Map(rows.map(row => [Number(row.id), row]));
    const verified = new Map();
    for (const id of photoIds) {
      const row = byId.get(id);
      if (!row) throw new WorkspaceAccessError('PHOTO_NOT_FOUND', 404);
      if (getMediaKind(row) === 'video') throw new WorkspaceAccessError('PHOTOS_ONLY', 422);
      verified.set(id, verifiedPhotoRenditions(row, units.get(id)));
    }

    const digits = Math.max(2, String(pack.placements.length).length);
    const photos = pack.placements.map(({ id, variant }, index) => {
      const key = verified.get(id)[variant];
      if (!key) throw new WorkspaceAccessError('PHOTO_ORIGINAL_UNAVAILABLE', 409);
      const n = String(index + 1).padStart(digits, '0');
      const name = pack.platform === 'wechat_article' ? `图${n}` : `图片/${n}${index === 0 ? '_封面' : ''}`;
      return { id, variant, key, name: name + mediaFileExtension(key) };
    });
    // If a saved display edit is replaced after approval, ask for a new ticket.
    const revision = crypto.createHash('sha256').update(JSON.stringify(photos)).digest('hex');
    return { unitId, photos, revision };
  });
}

function isPhotoStorageType(contentType) {
  const type = contentType?.split(';', 1)[0].trim().toLowerCase();
  return !type || type.startsWith('image/') || type === 'application/octet-stream';
}

function createArticlePackReader(timeoutMs) {
  // Use only an owned upload path or a key in the configured storage bucket.
  // In particular, there is no fallback to an HTTP URL from a photo record.
  const photoStorage = {
    isConfigured: () => storage.isConfigured(),
    keyFromUrlOrPath: key => key,
    async getObject(key, options) {
      const object = await storage.getObject(key, options);
      if (!isPhotoStorageType(object?.ContentType)) {
        object.Body?.destroy();
        return null;
      }
      return object;
    },
  };
  return createZipMediaReader({ storage: photoStorage, localPath: localUploadPath, internalUrl: () => null, timeoutMs });

}

async function streamArticlePack(res, { photos, texts, filename, reserve, openMedia, maxBytes }) {
  if (res.destroyed) return;
  const release = reserve();
  if (!release) {
    res.setHeader('Retry-After', '10');
    return res.status(429).json({ error: 'VIDEO_DOWNLOAD_BUSY' });
  }
  const controller = new AbortController();
  const archive = new ZipFile();
  let first, input;
  const stop = () => {
    controller.abort();
    first?.destroy();
    input?.destroy();
    archive.outputStream.destroy();
  };
  res.once('close', stop);
  archive.on('error', error => archive.outputStream.destroy(error));
  archive.outputStream.on('error', () => { if (!res.destroyed) res.destroy(); });
  try {
    const open = photo => openMedia(photo.key, { maxBytes, signal: controller.signal });
    first = await open(photos[0]);
    if (res.destroyed) return;
    if (texts) {
      archive.addBuffer(Buffer.from(texts.title, 'utf8'), '标题.txt', { compress: false });
      archive.addBuffer(Buffer.from(texts.body, 'utf8'), '正文.txt', { compress: false });
      if (texts.captions) archive.addBuffer(Buffer.from(texts.captions, 'utf8'), '图题.txt', { compress: false });
    }
    photos.forEach((photo, index) => archive.addReadStreamLazy(photo.name, { compress: false }, callback => {
      Promise.resolve(index ? open(photo) : first).then(stream => {
        input = stream;
        callback(null, stream);
      }, callback);
    }));
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', storage.buildAttachmentDisposition(filename));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Accel-Buffering', 'no');
    archive.outputStream.pipe(res);
    archive.end();
    await finished(res, { cleanup: true });
  } catch {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else res.status(502).json({ error: 'ZIP_INCOMPLETE' });
  } finally {
    stop();
    res.off('close', stop);
    release();
  }
}

module.exports = {
  parseArticlePack, createArticleTicket, isArticleTicket, articleTicketKey, sealArticleTicket, openArticleTicket,
  articleSources, verifiedPhotoRenditions, isPhotoStorageType, createArticlePackReader, streamArticlePack,
};
