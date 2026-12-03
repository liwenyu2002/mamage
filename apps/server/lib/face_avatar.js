// 人物主图（头像）：服务端按人脸 bbox 裁好再发，避免前端下载几 MB 原图 + CSS 缩放定位（卡）。
// 结果内联进 profile（data URI），零额外请求、免签名 URL；内存 LRU 缓存避免重复裁剪。
const sharp = require('sharp');
const fetch = require('node-fetch');
const { avatarRegion } = require('./editor_shared/faceAvatarRegion.mjs');
const { buildInternalMediaUrl } = require('../db');

const SIZE = Math.max(64, Number(process.env.FACE_AVATAR_SIZE || 256));
const CACHE_MAX = Math.max(20, Number(process.env.FACE_AVATAR_CACHE_MAX || 300));
const FETCH_TIMEOUT = 20000;

const cache = new Map(); // key -> dataUrl（Map 保序，超量淘汰最早插入的）

function cacheGet(key) {
  if (!cache.has(key)) return undefined;
  const v = cache.get(key);
  cache.delete(key); // LRU：命中即刷新到队尾
  cache.set(key, v);
  return v;
}
function cacheSet(key, val) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, val);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

async function fetchPhotoBuffer(rel) {
  const url = buildInternalMediaUrl(rel);
  if (!url) throw new Error('no media url');
  const resp = await fetch(url, { timeout: FETCH_TIMEOUT });
  if (!resp.ok) throw Object.assign(new Error('Photo read failed'), {status:resp.status});
  return Buffer.from(await resp.arrayBuffer());
}

/**
 * 生成人脸头像 data URI。失败返回 null（前端回退旧路径，不影响功能）。
 * @param {object} faceRow photo_faces 行（需 id、bbox 四值、image 宽高，以及 photo_url 或 photo_thumb_url）
 * @param {number} size 输出边长
 */
async function getFaceAvatarDataUrl(faceRow, size = SIZE) {
  if (!faceRow || !faceRow.id) return null;
  const rel = faceRow.photo_url || faceRow.photo_thumb_url;
  if (!rel) return null;
  const key = JSON.stringify([faceRow.id, size, rel, faceRow.bbox_x, faceRow.bbox_y, faceRow.bbox_w,
    faceRow.bbox_h, faceRow.bbox_unit, faceRow.image_width, faceRow.image_height]);
  const hit = cacheGet(key);
  if (hit !== undefined) return hit;
  if (pending.has(key)) return pending.get(key);

  const work = renderAvatar(faceRow, rel, size).then(dataUrl => {
    if (dataUrl) cacheSet(key, dataUrl);
    return dataUrl;
  }).catch(error => {
    console.warn('face avatar failed for face', faceRow.id, error.status || error.code || error.name);
    return null;
  }).finally(() => pending.delete(key));
  pending.set(key, work);
  return work;
}

const pending = new Map();
async function renderAvatar(face, rel, size) {
  const src = await fetchPhotoBuffer(rel);
  const image = sharp(src);
  const meta = await image.metadata();
  const { width, height } = meta.autoOrient || meta;
  const region = avatarRegion(face, width, height);
  if (!region) return null;
  const out = await image.autoOrient().extract(region).resize(size, size)
    .jpeg({ quality: 82, progressive: true }).toBuffer();
  return `data:image/jpeg;base64,${out.toString('base64')}`;
}

module.exports = { getFaceAvatarDataUrl, SIZE };
