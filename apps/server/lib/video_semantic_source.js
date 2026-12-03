const { buildInternalMediaUrl } = require('../db');
const cosStorage = require('./cos_storage');
const { isImageUrl } = require('./editor_shared/mediaKind.mjs');

/** Resolve an analysis source without materialising a full video on the server. */
async function resolveVideoAnalysisInput(row) {
  let source = String(row?.url || '').trim();
  if (!source || isImageUrl(source)) {
    const playback = String(row?.playback_url || '').trim();
    if (!playback || isImageUrl(playback)) throw new Error('video source missing');
    // A derived playback asset belongs to gallery storage. Resolve its key there
    // even if the stored link still points to an old host or carries an expired signature.
    const key = cosStorage.keyFromUrlOrPath(playback.split(/[?#]/, 1)[0]);
    if (!key?.startsWith('uploads/') || !cosStorage.isSafeKey(key)) throw new Error('video playback unavailable');
    source = '/' + key;
  }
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

module.exports = { resolveVideoAnalysisInput };
