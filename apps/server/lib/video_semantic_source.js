const { buildInternalMediaUrl } = require('../db');
const cosStorage = require('./cos_storage');
const { videoFileSource, mediaPath } = require('./editor_shared/mediaKind.mjs');

function storedVideoFile(row, storage = cosStorage) {
  const file = videoFileSource(row?.url, row?.playback_url || row?.playbackUrl);
  if (!file) return null;
  if (file.variant === 'original') return /^https?:\/\//i.test(file.url) ? file : { ...file, url: mediaPath(file.url) };
  // Derived playback files are gallery assets, including links to retired proxy hosts.
  const key = storage.keyFromUrlOrPath(mediaPath(file.url));
  if (!key?.startsWith('uploads/') || !storage.isSafeKey(key)) return null;
  return { ...file, url: key };
}

/** Resolve an analysis source without materialising a full video on the server. */
async function resolveVideoAnalysisInput(row) {
  const source = storedVideoFile(row)?.url;
  if (!source) throw new Error('video source missing');
  const key = cosStorage.keyFromUrlOrPath(source);
  if (key && cosStorage.isConfigured() && cosStorage.isSafeKey(key)) {
    const signed = await cosStorage.signedGetUrl(key, { expires: 6 * 60 * 60 });
    if (signed && signed.signedUrl) return signed.signedUrl;
  }
  if (/^https?:\/\//i.test(source)) return source;
  const internal = buildInternalMediaUrl(source);
  if (!internal) throw new Error('video source unavailable');
  return internal;
}

module.exports = { storedVideoFile, resolveVideoAnalysisInput };
