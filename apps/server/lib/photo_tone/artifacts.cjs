const crypto = require('node:crypto');
const { getMediaKind } = require('../editor_shared/mediaKind.mjs');

function rawAdjustments(value) {
  try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; }
}
function getBakedEdit(row) {
  const baked = rawAdjustments(row?.adjustments)?.baked;
  const id = Number(row?.id);
  if (!baked || !Number.isSafeInteger(id) || id <= 0 || baked.photoId !== id || !/^[a-f0-9-]{36}$/.test(baked.revision || '')) return null;
  const prefix = `uploads/photo-edits/${id}/${baked.revision}/`;
  if (baked.url !== prefix + 'image.jpg' || baked.thumbUrl !== prefix + 'thumb.webp') return null;
  if (!(baked.width > 0 && baked.height > 0)) return null;
  return baked;
}
function editRevision(row) {
  const raw = rawAdjustments(row?.adjustments);
  return getBakedEdit(row)?.revision || crypto.createHash('sha256').update(JSON.stringify(raw || null)).digest('hex');
}
function bakedEditCleanupKeys(row) {
  const baked = getBakedEdit(row);
  if (!baked) return [];
  const owned = new RegExp(`^uploads/photo-edits/${Number(row.id)}/[a-f0-9-]{36}/(?:image\\.jpg|thumb\\.webp)$`);
  const retired = Array.isArray(baked.retired) ? baked.retired : [];
  return [...new Set([baked.url, baked.thumbUrl, ...retired].filter(key => typeof key === 'string' && owned.test(key)))];
}
function editableSourceUrl(url) {
  if (!url) return url;
  return `${url}${String(url).includes('?') ? '&' : '?'}original=1`;
}
function savedDisplayKey(row, key) {
  const baked = getBakedEdit(row);
  if (!baked || getMediaKind(row) === 'video') return key;
  const normalize = value => require('../cos_storage').keyFromUrlOrPath(value);
  if (normalize(row.thumb_url || row.thumbUrl) === key) return baked.thumbUrl;
  if (normalize(row.url) === key) return baked.url;
  return key;
}
function displayPhotoRow(row) {
  if (!row) return row;
  const baked = getBakedEdit(row);
  return baked && getMediaKind(row) !== 'video' ? { ...row, url: baked.url, thumbUrl: baked.thumbUrl } : row;
}
function publicAdjustments(value, id) {
  if (!value) return null;
  try {
    const normalized = require('./engine.mjs').normalizePhotoAdjustments(value);
    const baked = getBakedEdit({ id, adjustments: value });
    return { ...normalized, ...(baked ? { baked: { photoId: baked.photoId, revision: baked.revision, width: baked.width, height: baked.height } } : {}) };
  } catch { return null; }
}
module.exports = { rawAdjustments, getBakedEdit, editRevision, bakedEditCleanupKeys, editableSourceUrl, savedDisplayKey, displayPhotoRow, publicAdjustments };
