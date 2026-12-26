const express = require('express');
const crypto = require('crypto');
const cosStorage = require('../lib/cos_storage');
const { unitIdFromKey, authorizeMediaKey } = require('../lib/media_access');
const { savedDisplayKey } = require('../lib/photo_tone/artifacts.cjs');

const router = express.Router();

const DEFAULT_CACHE_CONTROL = process.env.IMAGE_PROXY_CACHE_CONTROL || 'public, max-age=31536000, immutable';
const HEADERS_TIMEOUT_MS = Math.max(1000, Number(process.env.IMAGE_PROXY_HEADERS_TIMEOUT_MS) || 15000);
const IDLE_TIMEOUT_MS = Math.max(1000, Number(process.env.IMAGE_PROXY_IDLE_TIMEOUT_MS) || 60000);

function createTransfer(res) {
  const controller = new AbortController();
  let body, idleTimer, timedOut = false;
  const clear = () => {
    clearTimeout(headersTimer); clearTimeout(idleTimer);
    res.off('close', disconnect); res.off('finish', clear);
    body?.off('data', activity);
  };
  const disconnect = () => {
    controller.abort();
    body?.destroy?.();
    clear();
  };
  const timeout = () => {
    timedOut = true;
    disconnect();
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) res.status(504).end();
    else res.destroy();
  };
  const activity = () => { clearTimeout(idleTimer); idleTimer = setTimeout(timeout, IDLE_TIMEOUT_MS); idleTimer.unref?.(); };
  const headersTimer = setTimeout(timeout, HEADERS_TIMEOUT_MS); headersTimer.unref?.();
  // Register before S3 resolves: a late response still owns a socket after the browser leaves.
  res.once('close', disconnect); res.once('finish', clear);
  return {
    signal: controller.signal,
    get timedOut() { return timedOut; },
    receive(stream) {
      clearTimeout(headersTimer); body = stream;
      if (controller.signal.aborted || res.destroyed || res.writableEnded) { body?.destroy?.(); clear(); return false; }
      if (body?.on) { body.on('data', activity); activity(); }
      return true;
    },
    fail() { disconnect(); },
  };
}

// 与 db.js signMediaQuery 配对的校验开关/密钥（保持独立读取，避免循环依赖）
const MEDIA_URL_SIGNING = String(process.env.MEDIA_URL_SIGNING || '') === '1';
const MEDIA_URL_SECRET = process.env.MEDIA_URL_SECRET || process.env.JWT_SECRET || '';
// 代理只允许业务媒体目录，杜绝读取 bucket 内任意对象
const ALLOWED_KEY_PREFIXES = String(process.env.IMAGE_PROXY_KEY_PREFIXES || 'uploads/')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function isAllowedKeyPrefix(key) {
  return ALLOWED_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function verifyMediaSignature(key, query) {
  if (!MEDIA_URL_SIGNING || !MEDIA_URL_SECRET) return true;
  const exp = Number(query.e);
  const sig = typeof query.s === 'string' ? query.s : '';
  if (!Number.isFinite(exp) || !sig) return false;
  if (exp * 1000 < Date.now()) return false;
  const expected = crypto
    .createHmac('sha256', MEDIA_URL_SECRET)
    .update(`${key}:${exp}`)
    .digest('hex')
    .slice(0, 32);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const CONTENT_TYPE_BY_EXT = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.heic', 'image/heic'],
  ['.heif', 'image/heif'],
  ['.avif', 'image/avif'],
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.webm', 'video/webm'],
  ['.ogg', 'video/ogg'],
  ['.ogv', 'video/ogg'],
]);

function normalizeProxyKey(req) {
  const pathKey = String(req.path || '').replace(/^\/+/, '');
  return cosStorage.keyFromUrlOrPath(pathKey);
}

function isValidRangeHeader(value) {
  if (!value) return true;
  const raw = String(value).trim();
  return /^bytes=\d*-\d*$/.test(raw);
}

function inferContentType(key, object) {
  const current = String(object.ContentType || '').trim().toLowerCase();
  if (current && current !== 'application/octet-stream') return object.ContentType;
  const match = String(key || '').toLowerCase().match(/\.[a-z0-9]+$/);
  return (match && CONTENT_TYPE_BY_EXT.get(match[0])) || object.ContentType || 'application/octet-stream';
}

function setObjectHeaders(res, key, object) {
  res.setHeader('Content-Type', inferContentType(key, object));
  // 大视频必须边从对象存储读取边转发，避免 Nginx 先写临时文件再交给浏览器。
  res.setHeader('X-Accel-Buffering', 'no');
  if (object.ContentLength !== undefined && object.ContentLength !== null) {
    res.setHeader('Content-Length', String(object.ContentLength));
  }
  if (unitIdFromKey(key) || !/^uploads\/(?:wechat|avatars)\//.test(key)) {
    res.setHeader('Cache-Control', 'private, no-store');
  } else if (object.CacheControl) {
    res.setHeader('Cache-Control', object.CacheControl);
  } else {
    res.setHeader('Cache-Control', DEFAULT_CACHE_CONTROL);
  }
  if (object.ETag) res.setHeader('ETag', object.ETag);
  if (object.LastModified) res.setHeader('Last-Modified', new Date(object.LastModified).toUTCString());
  if (object.ContentRange) res.setHeader('Content-Range', object.ContentRange);
  if (object.ContentDisposition) res.setHeader('Content-Disposition', object.ContentDisposition);
  if (object.ContentEncoding) res.setHeader('Content-Encoding', object.ContentEncoding);
  res.setHeader('Accept-Ranges', object.AcceptRanges || 'bytes');
  if (!res.getHeader('Access-Control-Allow-Origin')) res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges,Content-Length,Content-Range,Content-Type,ETag,Last-Modified');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
}

function statusFromStorageError(err) {
  const metadataStatus = err && err.$metadata && err.$metadata.httpStatusCode;
  if (metadataStatus) return metadataStatus;

  const name = err && err.name;
  if (name === 'NoSuchKey' || name === 'NotFound') return 404;
  if (name === 'NotModified') return 304;
  if (name === 'PreconditionFailed') return 412;
  if (name === 'InvalidRange' || name === 'RequestedRangeNotSatisfiable') return 416;
  return 502;
}

router.use(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range,If-None-Match,If-Modified-Since');
    return res.status(204).end();
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD, OPTIONS');
    return res.status(405).end();
  }

  const key = normalizeProxyKey(req);
  if (!key || !cosStorage.isSafeKey(key)) return res.status(400).end();
  if (!isAllowedKeyPrefix(key)) return res.status(404).end();
  if (!verifyMediaSignature(key, req.query || {})) return res.status(403).end();
  let deliveryKey = key;
  try {
    const context = { coalescePrincipal: true };
    if (!await authorizeMediaKey(key, req.query && req.query.ma, undefined, context)) return res.status(403).end();
    if (context.photo && req.query?.original !== '1') deliveryKey = savedDisplayKey(context.photo, key);
  } catch (err) {
    console.error('[image_proxy] access check failed:', err && err.message ? err.message : err);
    return res.status(503).end();
  }

  if (!cosStorage.isConfigured()) {
    return res.status(503).json({ error: 'S3_NOT_CONFIGURED' });
  }

  const range = req.get('range');
  if (!isValidRangeHeader(range)) return res.status(416).end();

  const requestOptions = {
    ifNoneMatch: req.get('if-none-match') || undefined,
    ifModifiedSince: req.get('if-modified-since') || undefined,
  };
  if (range && req.method === 'GET') requestOptions.range = range;

  if (res.destroyed || res.writableEnded) return;
  const transfer = createTransfer(res);
  requestOptions.signal = transfer.signal;
  try {
    const object = req.method === 'HEAD'
      ? await cosStorage.headObject(deliveryKey, requestOptions)
      : await cosStorage.getObject(deliveryKey, requestOptions);

    if (!transfer.receive(object.Body)) return;
    setObjectHeaders(res, deliveryKey, object);
    const status = object && object.$metadata && object.$metadata.httpStatusCode === 206 ? 206 : 200;
    res.status(status);

    if (req.method === 'HEAD') return res.end();

    const stream = object.Body;
    if (!stream || typeof stream.pipe !== 'function') { transfer.fail(); return res.end(); }

    stream.on('error', (err) => {
      transfer.fail();
      if (res.destroyed || res.writableEnded) return;
      console.error('[image_proxy] stream error:', err && err.message ? err.message : err);
      if (!res.headersSent) return res.status(502).end();
      res.destroy(err);
    });
    return stream.pipe(res);
  } catch (err) {
    const cancelled = transfer.signal.aborted;
    transfer.fail();
    if (res.destroyed || res.writableEnded || (cancelled && !transfer.timedOut)) return;
    if (transfer.timedOut) return res.status(504).end();
    const status = statusFromStorageError(err);
    if (status === 304) return res.status(304).end();
    if (status === 404 || status === 412 || status === 416) return res.status(status).end();

    console.error('[image_proxy]', err && err.stack ? err.stack : err);
    return res.status(status).end();
  }
});

module.exports = router;
