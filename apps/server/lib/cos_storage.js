const fs = require('fs');
const { once } = require('node:events');
const https = require('https');
const path = require('path');
const { NodeHttpHandler } = require('@smithy/node-http-handler');
const {
  DeleteObjectsCommand,
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  UploadPartCopyCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { createPresignedPost } = require('@aws-sdk/s3-presigned-post');
const { Upload } = require('@aws-sdk/lib-storage');
const keys = require('../config/keys');
const { bakedEditCleanupKeys } = require('./photo_tone/artifacts.cjs');

let client = null;

function trimBaseUrl(value) {
  const raw = String(value || '').trim();
  return raw ? raw.replace(/\/+$/, '') : null;
}

function parseUrl(value) {
  try {
    return value ? new URL(value) : null;
  } catch (e) {
    return null;
  }
}

function parseBoolean(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return null;
  if (['1', 'true', 'yes', 'y', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'n', 'off'].includes(raw)) return false;
  return null;
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch (e) {
    return value;
  }
}

function getBucket() {
  return keys.COS_BUCKET || null;
}

function getRegion() {
  return keys.COS_REGION || 'us-east-1';
}

function getEndpointUrl() {
  const configured = trimBaseUrl(keys.COS_BASE_URL);
  if (configured) return configured;

  const bucket = getBucket();
  const region = getRegion();
  if (bucket && region) return `https://${bucket}.cos.${region}.myqcloud.com`;
  return null;
}

function getPublicBaseUrl() {
  const configured = trimBaseUrl(keys.UPLOAD_BASE_URL);
  if (configured) return configured;
  return getEndpointUrl();
}

function getBaseUrl() {
  return getPublicBaseUrl();
}

function shouldForcePathStyle() {
  const explicit = parseBoolean(process.env.COS_FORCE_PATH_STYLE);
  if (explicit !== null) return explicit;

  const endpoint = parseUrl(getEndpointUrl());
  const bucket = String(getBucket() || '').toLowerCase();
  if (!endpoint || !bucket) return true;

  const host = endpoint.hostname.toLowerCase();
  return !host.includes(bucket);
}

function shouldPublicUrlIncludeBucket(baseUrl) {
  const explicit = parseBoolean(process.env.UPLOAD_BASE_URL_INCLUDE_BUCKET);
  if (explicit !== null) return explicit;

  const bucket = String(getBucket() || '').toLowerCase();
  const parsed = parseUrl(baseUrl);
  if (!bucket || !parsed) return false;

  const uploadBase = trimBaseUrl(keys.UPLOAD_BASE_URL);
  if (uploadBase && trimBaseUrl(baseUrl) === uploadBase) {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  if (host.includes(bucket)) return false;

  const pathParts = normalizeKey(safeDecode(parsed.pathname || '')).toLowerCase().split('/').filter(Boolean);
  if (pathParts.includes(bucket)) return false;

  return shouldForcePathStyle();
}

function isConfigured() {
  return Boolean(keys.COS_SECRET_ID && keys.COS_SECRET_KEY && getBucket() && getEndpointUrl());
}

function ensureClient() {
  if (client) return client;
  if (!isConfigured()) return null;

  const clientOptions = {
    endpoint: getEndpointUrl(),
    region: getRegion(),
    credentials: {
      accessKeyId: keys.COS_SECRET_ID,
      secretAccessKey: keys.COS_SECRET_KEY,
    },
    forcePathStyle: shouldForcePathStyle(),
  };

  // 部分校内 S3/Ceph RGW 使用自签名或与 IP 不匹配的 HTTPS 证书。
  // 只允许为对象存储客户端关闭校验，绝不修改 NODE_TLS_REJECT_UNAUTHORIZED，
  // 避免削弱同一 Node 进程中的 AI、邮件等其他 HTTPS 请求。
  if (parseBoolean(process.env.COS_TLS_REJECT_UNAUTHORIZED) === false) {
    clientOptions.requestHandler = new NodeHttpHandler({
      httpsAgent: new https.Agent({ rejectUnauthorized: false }),
    });
  }

  client = new S3Client(clientOptions);
  return client;
}

function normalizeKey(key) {
  return String(key || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/');
}

function isSafeKey(key) {
  const normalized = normalizeKey(key);
  if (!normalized) return false;
  if (/[\0-\x1F\x7F]/.test(normalized)) return false;
  return !normalized.split('/').some((part) => part === '..');
}

function encodeKeyPath(key) {
  return normalizeKey(key)
    .split('/')
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join('/');
}

function objectUrlForKey(key) {
  const base = getPublicBaseUrl();
  const normalized = normalizeKey(key);
  if (!base || !normalized) return null;

  const encoded = encodeKeyPath(normalized);
  if (!encoded) return null;

  const bucketPrefix = shouldPublicUrlIncludeBucket(base) ? `/${encodeURIComponent(getBucket())}` : '';
  // 惰性引用 db 的签名助手，避免只用 cos_storage 的脚本提前初始化 MySQL pool
  const { signMediaQuery } = require('../db');
  return `${base}${bucketPrefix}/${encoded}${signMediaQuery(`/${normalized}`)}`;
}

function knownStorageHosts() {
  const hosts = new Set();
  const bucket = getBucket();
  const region = getRegion();

  [
    keys.COS_BASE_URL,
    keys.UPLOAD_BASE_URL,
    getEndpointUrl(),
    getPublicBaseUrl(),
  ].forEach((raw) => {
    const parsed = parseUrl(raw);
    if (parsed) hosts.add(parsed.host.toLowerCase());
  });

  if (bucket && region) {
    hosts.add(`${bucket}.cos.${region}.myqcloud.com`.toLowerCase());
    hosts.add(`${bucket}.cos.${region}.tencentcos.cn`.toLowerCase());
  }

  return hosts;
}

function stripKnownBasePath(key, baseUrl) {
  const parsed = parseUrl(baseUrl);
  if (!parsed) return key;

  const basePath = normalizeKey(safeDecode(parsed.pathname || ''));
  if (!basePath) return key;

  const normalized = normalizeKey(key);
  if (normalized === basePath) return '';
  if (normalized.startsWith(`${basePath}/`)) return normalizeKey(normalized.slice(basePath.length + 1));
  return normalized;
}

function stripBucketPrefix(key) {
  const bucket = normalizeKey(getBucket() || '');
  const normalized = normalizeKey(key);
  if (!bucket) return normalized;
  if (normalized === bucket) return '';
  if (normalized.startsWith(`${bucket}/`)) return normalizeKey(normalized.slice(bucket.length + 1));
  return normalized;
}

function uploadsKeyFromPath(pathname) {
  const normalized = normalizeKey(safeDecode(pathname || ''));
  const marker = 'uploads/';
  const markerIndex = normalized.indexOf(marker);
  if (markerIndex === -1) return null;
  return normalizeKey(normalized.slice(markerIndex));
}

function keyFromUrlOrPath(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  if (/^https?:\/\//i.test(raw)) {
    const parsed = parseUrl(raw);
    if (!parsed) return null;
    if (!knownStorageHosts().has(parsed.host.toLowerCase())) return uploadsKeyFromPath(parsed.pathname);

    let key = normalizeKey(safeDecode(parsed.pathname || ''));
    [keys.UPLOAD_BASE_URL, keys.COS_BASE_URL, getPublicBaseUrl(), getEndpointUrl()].forEach((baseUrl) => {
      key = stripKnownBasePath(key, baseUrl);
    });
    return stripBucketPrefix(key);
  }

  return stripBucketPrefix(normalizeKey(safeDecode(raw)));
}

function headerValue(headers, name) {
  const target = String(name || '').toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (String(key).toLowerCase() === target) return value;
  }
  return undefined;
}

async function uploadBuffer(key, buffer, options = {}) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');

  const normalized = normalizeKey(key);
  if (!isSafeKey(normalized)) throw new Error('Invalid object key');

  const result = await s3.send(new PutObjectCommand({
    Bucket: getBucket(),
    Key: normalized,
    Body: buffer,
    ContentLength: buffer.length,
    ContentType: options.contentType || undefined,
    CacheControl: options.cacheControl || process.env.UPLOAD_CACHE_CONTROL || 'public, max-age=31536000, immutable',
  }), options.signal ? { abortSignal: options.signal } : undefined);

  return { key: normalized, url: objectUrlForKey(normalized), data: result };
}

async function copySourceInfo(sourceKey) {
  const head = await headObject(sourceKey);
  const bytes = head.ContentLength == null ? NaN : Number(head.ContentLength);
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('COPY_SOURCE_SIZE_INVALID');
  return { sourceKey, bytes, eTag: head.ETag, contentType: head.ContentType };
}

function copySourceChanged(error) {
  return error?.$metadata?.httpStatusCode === 412 || error?.code === 'COPY_SOURCE_CHANGED';
}

async function copyObject(source, destination, options = {}) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');
  const sourceKey = keyFromUrlOrPath(source);
  const destinationKey = normalizeKey(destination);
  if (!isSafeKey(sourceKey) || !isSafeKey(destinationKey) || sourceKey === destinationKey) {
    throw new Error('Invalid copy keys');
  }
  // A planned ETag is enforced by storage on every part, so its original size and type are still usable.
  const planned = options.sourceInfo?.sourceKey === sourceKey ? options.sourceInfo : null;
  const sourceInfo = planned?.eTag ? planned : await copySourceInfo(sourceKey);
  const size = sourceInfo.bytes;
  if (planned && size !== planned.bytes) throw Object.assign(new Error('Copy source size changed'), { code: 'COPY_SOURCE_CHANGED' });
  const copyInput = { Bucket: getBucket(), Key: destinationKey,
    CopySource: `${encodeURIComponent(getBucket())}/${sourceKey.split('/').map(encodeURIComponent).join('/')}`,
    CopySourceIfMatch: sourceInfo.eTag || undefined };
  const contentType = sourceInfo.contentType || options.contentType || 'application/octet-stream';
  const cacheControl = options.cacheControl || 'private, max-age=0, no-store';

  if (size <= 4 * 1024 * 1024 * 1024) {
    await s3.send(new CopyObjectCommand({
      ...copyInput,
      MetadataDirective: 'REPLACE', ContentType: contentType, CacheControl: cacheControl,
    }));
    return { key: destinationKey, size };
  }

  const partSize = Math.max(64 * 1024 * 1024, Number(options.partSize) || 512 * 1024 * 1024);
  const started = await s3.send(new CreateMultipartUploadCommand({
    Bucket: getBucket(), Key: destinationKey, ContentType: contentType, CacheControl: cacheControl,
  }));
  const uploadId = started.UploadId;
  if (!uploadId) throw new Error('Multipart copy did not return UploadId');
  try {
    const parts = [];
    for (let start = 0, partNumber = 1; start < size; start += partSize, partNumber += 1) {
      const end = Math.min(size - 1, start + partSize - 1);
      const copied = await s3.send(new UploadPartCopyCommand({
        ...copyInput, UploadId: uploadId, PartNumber: partNumber,
        CopySourceRange: `bytes=${start}-${end}`,
      }));
      const eTag = copied.CopyPartResult?.ETag;
      if (!eTag) throw new Error(`Multipart copy part ${partNumber} missing ETag`);
      parts.push({ ETag: eTag, PartNumber: partNumber });
      if (typeof options.onProgress === 'function') options.onProgress(end + 1, size);
    }
    await s3.send(new CompleteMultipartUploadCommand({
      Bucket: getBucket(), Key: destinationKey, UploadId: uploadId,
      MultipartUpload: { Parts: parts },
    }));
    return { key: destinationKey, size };
  } catch (err) {
    await s3.send(new AbortMultipartUploadCommand({
      Bucket: getBucket(), Key: destinationKey, UploadId: uploadId,
    })).catch(() => {});
    throw err;
  }
}

async function uploadFile(key, filePath, options = {}) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');

  const normalized = normalizeKey(key);
  if (!isSafeKey(normalized)) throw new Error('Invalid object key');

  const stat = await fs.promises.stat(filePath);
  const body = fs.createReadStream(filePath);
  try {
    // Observe open errors before handing the stream to an SDK that can
    // reject without ever subscribing to it.
    await once(body, 'open');
    const result = await s3.send(new PutObjectCommand({
      Bucket: getBucket(),
      Key: normalized,
      Body: body,
      ContentLength: Number(options.contentLength) || stat.size,
      ContentType: options.contentType || undefined,
      CacheControl: options.cacheControl || process.env.UPLOAD_CACHE_CONTROL || 'public, max-age=31536000, immutable',
    }));
    return { key: normalized, url: objectUrlForKey(normalized), data: result };
  } finally {
    // The SDK can reject before it starts reading, so auto-close on EOF isn't enough.
    body.destroy();
  }
}

async function signedPutUrl(key, options = {}) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');

  const normalized = normalizeKey(key);
  if (!isSafeKey(normalized)) throw new Error('Invalid object key');

  const headers = options.headers || {};
  const command = new PutObjectCommand({
    Bucket: getBucket(),
    Key: normalized,
    ContentType: headerValue(headers, 'content-type') || undefined,
    CacheControl: headerValue(headers, 'cache-control') || process.env.UPLOAD_CACHE_CONTROL || 'public, max-age=31536000, immutable',
  });
  const expiresIn = Number(options.expires || process.env.COS_SIGNED_UPLOAD_EXPIRES_SECONDS || 900);

  return {
    key: normalized,
    signedUrl: await getSignedUrl(s3, command, { expiresIn }),
    publicUrl: objectUrlForKey(normalized),
    expiresIn,
  };
}

async function signedPost(key, options = {}) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');
  const normalized = normalizeKey(key);
  if (!isSafeKey(normalized)) throw new Error('Invalid object key');
  const contentType = options.contentType || 'application/octet-stream';
  const cacheControl = options.cacheControl || process.env.UPLOAD_CACHE_CONTROL || 'public, max-age=31536000, immutable';
  const expiresIn = Math.max(60, Number(options.expires || process.env.COS_SIGNED_UPLOAD_EXPIRES_SECONDS || 900));
  const maxBytes = Math.max(1, Number(options.maxBytes) || 5 * 1024 * 1024 * 1024);
  const result = await createPresignedPost(s3, {
    Bucket: getBucket(),
    Key: normalized,
    Expires: expiresIn,
    Fields: { 'Content-Type': contentType, 'Cache-Control': cacheControl },
    Conditions: [
      ['content-length-range', 1, maxBytes],
      ['eq', '$Content-Type', contentType],
      ['eq', '$Cache-Control', cacheControl],
    ],
  });
  return { key: normalized, postUrl: result.url, fields: result.fields, publicUrl: objectUrlForKey(normalized), expiresIn };
}

async function createMultipartUpload(key, options = {}) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');
  const normalized = normalizeKey(key);
  if (!isSafeKey(normalized)) throw new Error('Invalid object key');
  const result = await s3.send(new CreateMultipartUploadCommand({
    Bucket: getBucket(),
    Key: normalized,
    ContentType: options.contentType || undefined,
    CacheControl: options.cacheControl || process.env.UPLOAD_CACHE_CONTROL || 'public, max-age=31536000, immutable',
  }));
  if (!result || !result.UploadId) throw new Error('S3 multipart upload did not return UploadId');
  return { key: normalized, uploadId: result.UploadId };
}

async function signedUploadPartUrl(key, uploadId, partNumber, options = {}) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');
  const normalized = normalizeKey(key);
  const number = Number(partNumber);
  if (!isSafeKey(normalized) || !uploadId || !Number.isInteger(number) || number < 1 || number > 10000) {
    throw new Error('Invalid multipart upload parameters');
  }
  const expiresIn = Math.max(60, Number(options.expires || process.env.COS_SIGNED_UPLOAD_EXPIRES_SECONDS || 900));
  return {
    key: normalized,
    partNumber: number,
    signedUrl: await getSignedUrl(s3, new UploadPartCommand({
      Bucket: getBucket(), Key: normalized, UploadId: String(uploadId), PartNumber: number,
    }), { expiresIn }),
    expiresIn,
  };
}

// 服务端代浏览器上传一个 multipart 分片（代理直传通道用）：
// 密钥仍只在服务端，浏览器把分片 PUT 到同源 API，由这里转存进对象存储。
async function uploadPart(key, uploadId, partNumber, body, options = {}) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');

  const normalized = normalizeKey(key);
  const number = Number(partNumber);
  if (!isSafeKey(normalized) || !uploadId || !Number.isInteger(number) || number < 1 || number > 10000) {
    throw new Error('Invalid multipart upload parameters');
  }
  const contentLength = Number(options.contentLength);
  const result = await s3.send(new UploadPartCommand({
    Bucket: getBucket(),
    Key: normalized,
    UploadId: String(uploadId),
    PartNumber: number,
    Body: body,
    ...(Number.isFinite(contentLength) && contentLength > 0 ? { ContentLength: contentLength } : {}),
  }));
  if (!result || !result.ETag) throw new Error('S3 part upload did not return ETag');
  return { partNumber: number, etag: result.ETag };
}

async function completeMultipartUpload(key, uploadId, parts) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');
  const normalized = normalizeKey(key);
  const normalizedParts = Array.from(parts || []).map((part) => ({
    ETag: String(part && (part.ETag || part.etag) || '').trim(),
    PartNumber: Number(part && (part.PartNumber || part.partNumber)),
  })).filter((part) => part.ETag && Number.isInteger(part.PartNumber) && part.PartNumber > 0 && part.PartNumber <= 10000)
    .sort((a, b) => a.PartNumber - b.PartNumber);
  if (!isSafeKey(normalized) || !uploadId || !normalizedParts.length) throw new Error('Invalid multipart completion parameters');
  return s3.send(new CompleteMultipartUploadCommand({
    Bucket: getBucket(), Key: normalized, UploadId: String(uploadId),
    MultipartUpload: { Parts: normalizedParts },
  }));
}

async function abortMultipartUpload(key, uploadId) {
  const s3 = ensureClient();
  if (!s3) return null;
  const normalized = normalizeKey(key);
  if (!isSafeKey(normalized) || !uploadId) return null;
  return s3.send(new AbortMultipartUploadCommand({ Bucket: getBucket(), Key: normalized, UploadId: String(uploadId) }));
}

function buildAttachmentDisposition(filename) {
  const raw = String(filename || 'download').replace(/[\r\n"]/g, '_').slice(0, 180);
  const ascii = raw.replace(/[^\x20-\x7E]/g, '_') || 'download';
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(raw)}`;
}

async function signedGetUrl(key, options = {}) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');

  const normalized = keyFromUrlOrPath(key);
  if (!isSafeKey(normalized)) throw new Error('Invalid object key');

  const input = { Bucket: getBucket(), Key: normalized };
  if (options.downloadName) {
    input.ResponseContentDisposition = buildAttachmentDisposition(options.downloadName);
    input.ResponseCacheControl = 'private, no-store';
  }
  if (options.cacheControl) input.ResponseCacheControl = options.cacheControl;
  if (options.contentType) input.ResponseContentType = options.contentType;
  const expiresIn = Math.max(60, Number(options.expires || process.env.COS_SIGNED_READ_EXPIRES_SECONDS || 900));

  return {
    key: normalized,
    signedUrl: await getSignedUrl(s3, new GetObjectCommand(input), { expiresIn }),
    expiresIn,
  };
}

async function uploadStream(key, stream, options = {}) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');

  const normalized = normalizeKey(key);
  if (!isSafeKey(normalized)) throw new Error('Invalid object key');

  const uploader = new Upload({
    client: s3,
    queueSize: Math.max(1, Math.min(4, Number(options.queueSize) || 2)),
    partSize: Math.max(5 * 1024 * 1024, Number(options.partSize) || 8 * 1024 * 1024),
    leavePartsOnError: false,
    params: {
      Bucket: getBucket(),
      Key: normalized,
      Body: stream,
      ContentType: options.contentType || 'application/octet-stream',
      CacheControl: options.cacheControl || 'private, max-age=0, no-store',
    },
  });
  if (typeof options.onProgress === 'function') uploader.on('httpUploadProgress', options.onProgress);
  const signal = options.signal;
  const abortUpload = () => {
    try { uploader.abort(); } catch (e) { /* upload may already be complete */ }
  };
  if (signal && typeof signal.addEventListener === 'function') {
    if (signal.aborted) abortUpload();
    else signal.addEventListener('abort', abortUpload, { once: true });
  }
  try {
    const result = await uploader.done();
    return { key: normalized, url: objectUrlForKey(normalized), data: result };
  } finally {
    if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', abortUpload);
  }
}

async function putBucketCors(origins, options = {}) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');
  const allowedOrigins = Array.from(new Set((origins || []).map((value) => String(value || '').trim()).filter(Boolean)));
  if (!allowedOrigins.length) throw new Error('At least one CORS origin is required');

  return s3.send(new PutBucketCorsCommand({
    Bucket: getBucket(),
    CORSConfiguration: {
      CORSRules: [{
        AllowedOrigins: allowedOrigins,
        AllowedMethods: ['GET', 'HEAD', 'PUT', 'POST'],
        AllowedHeaders: ['*'],
        ExposeHeaders: options.exposeHeaders || [
          'Accept-Ranges',
          'Content-Disposition',
          'Content-Length',
          'Content-Range',
          'Content-Type',
          'ETag',
        ],
        MaxAgeSeconds: Math.max(300, Number(options.maxAgeSeconds) || 3600),
      }],
    },
  }));
}

async function getObject(key, options = {}) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');

  const normalized = keyFromUrlOrPath(key);
  if (!isSafeKey(normalized)) throw new Error('Invalid object key');

  const input = { Bucket: getBucket(), Key: normalized };
  if (options.range) input.Range = options.range;
  if (options.ifNoneMatch) input.IfNoneMatch = options.ifNoneMatch;
  if (options.ifModifiedSince) {
    const date = new Date(options.ifModifiedSince);
    if (!Number.isNaN(date.getTime())) input.IfModifiedSince = date;
  }

  return s3.send(new GetObjectCommand(input), options.signal ? { abortSignal: options.signal } : undefined);
}

async function headObject(key, options = {}) {
  const s3 = ensureClient();
  if (!s3) throw new Error('S3 client not configured');

  const normalized = keyFromUrlOrPath(key);
  if (!isSafeKey(normalized)) throw new Error('Invalid object key');

  const input = { Bucket: getBucket(), Key: normalized };
  if (options.ifNoneMatch) input.IfNoneMatch = options.ifNoneMatch;
  if (options.ifModifiedSince) {
    const date = new Date(options.ifModifiedSince);
    if (!Number.isNaN(date.getTime())) input.IfModifiedSince = date;
  }

  return s3.send(new HeadObjectCommand(input), options.signal ? { abortSignal: options.signal } : undefined);
}

async function deleteObjects(keysToDelete, { signal } = {}) {
  const s3 = ensureClient();
  if (!s3) return { deleted: [], errors: [], skipped: keysToDelete || [] };

  const objectKeys = Array.from(new Set((keysToDelete || []).map(keyFromUrlOrPath).filter((key) => key && isSafeKey(key))));
  if (!objectKeys.length) return { deleted: [], errors: [], skipped: [] };

  const acc = { deleted: [], errors: [], skipped: [] };
  for (let i = 0; i < objectKeys.length; i += 1000) {
    const chunk = objectKeys.slice(i, i + 1000);
    try {
      const result = await s3.send(new DeleteObjectsCommand({
        Bucket: getBucket(),
        Delete: {
          Objects: chunk.map((Key) => ({ Key })),
          Quiet: false,
        },
      }), signal ? { abortSignal: signal } : undefined);
      const errors = (result.Errors || result.Error || []).filter(Boolean);
      acc.errors.push(...errors);
      const failed = new Set(errors.map(item => item.Key));
      const confirmed = new Set((result.Deleted || []).map(item => item.Key));
      for (const key of chunk) {
        if (failed.has(key)) continue;
        if (confirmed.has(key)) acc.deleted.push(key);
        else acc.errors.push({ Key: key, Code: 'MissingDeleteResult' });
      }
    } catch (err) {
      acc.errors.push({ keys: chunk, message: err && err.message ? err.message : String(err) });
    }
  }

  return acc;
}

function deleteObjectsForPhotoRows(rows) {
  const keysToDelete = [];
  for (const row of rows || []) {
    const urlKey = keyFromUrlOrPath(row.url);
    const thumbKey = keyFromUrlOrPath(row.thumbUrl || row.thumb_url);
    const publicDownloadKey = keyFromUrlOrPath(row.publicDownloadUrl || row.public_download_url);
    const playbackKey = keyFromUrlOrPath(row.playbackUrl || row.playback_url);
    if (urlKey) keysToDelete.push(urlKey);
    if (thumbKey) keysToDelete.push(thumbKey);
    if (publicDownloadKey) keysToDelete.push(publicDownloadKey);
    if (playbackKey) keysToDelete.push(playbackKey);
    keysToDelete.push(...bakedEditCleanupKeys(row));
  }
  return deleteObjects(keysToDelete);
}

function imageThumbnailKey(originalKey) {
  const { dir, name } = path.posix.parse(originalKey);
  return `${dir}/thumbs/thumb_${name}.jpg`;
}

function extFromFilenameOrMime(filename, mimeType, fallback = '.jpg') {
  const fromName = path.extname(String(filename || '')).toLowerCase();
  if (fromName && /^[.][a-z0-9]{2,8}$/.test(fromName)) return fromName;
  const mime = String(mimeType || '').toLowerCase();
  if (mime === 'image/jpeg' || mime === 'image/jpg') return '.jpg';
  if (mime === 'image/png') return '.png';
  if (mime === 'image/webp') return '.webp';
  if (mime === 'image/gif') return '.gif';
  if (mime === 'image/heic') return '.heic';
  if (mime === 'image/heif') return '.heif';
  if (mime === 'video/mp4') return '.mp4';
  if (mime === 'video/quicktime') return '.mov';
  if (mime === 'video/webm') return '.webm';
  if (mime === 'video/ogg') return '.ogv';
  return fallback;
}

module.exports = {
  buildAttachmentDisposition,
  deleteObjects,
  deleteObjectsForPhotoRows,
  ensureClient,
  extFromFilenameOrMime,
  imageThumbnailKey,
  getBaseUrl,
  getBucket,
  getEndpointUrl,
  getObject,
  getPublicBaseUrl,
  getRegion,
  headObject,
  uploadFile,
  isConfigured,
  isSafeKey,
  keyFromUrlOrPath,
  normalizeKey,
  objectUrlForKey,
  putBucketCors,
  signedGetUrl,
  signedPost,
  signedPutUrl,
  createMultipartUpload,
  signedUploadPartUrl,
  uploadPart,
  completeMultipartUpload,
  abortMultipartUpload,
  uploadBuffer,
  copyObject, copySourceInfo, copySourceChanged,
  uploadStream,
};
