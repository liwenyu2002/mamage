import { newsDraftKey } from './newsWriterState.js';
import { parseRecordId } from './recordId.js';

const MIB = 1024 * 1024;
const MAX_BYTES = 96 * MIB;
const MAX_FILES = 1024; // Also bound the key scan for many tiny screenshots.
const INVALID = '图片格式不正确或文件已损坏，请选择静态 PNG、JPEG 或 WebP';
const ANIMATED = '暂不支持动图，请先导出一张静态图片';
const MISSING = '本机找不到这张图片，请在原浏览器打开或重新添加';
const STORAGE = '无法使用本机图片存储，请检查浏览器权限和可用空间';

function scopeKey({ userId, workspaceId } = {}) {
  const user = parseRecordId(userId);
  const workspace = workspaceId === null || workspaceId === 'legacy' ? 'legacy' : parseRecordId(workspaceId);
  if (!user || !workspace) throw new Error('请先登录并选择工作空间');
  return [user, workspace];
}

function checkSize(width, height) {
  if (!width || !height) throw new Error(INVALID);
  if (Math.max(width, height) > 12000 || width * height > 25000000) {
    throw new Error('图片尺寸过大，请将长边缩至 12000 像素以内、总像素控制在 2500 万以内');
  }
}

// Check dimensions before allocating a decoded bitmap. Browsers can silently
// accept a partial image or only the first frame of an animation.
function imageType(buffer) {
  const data = new DataView(buffer);
  const end = data.byteLength;
  const tag = at => String.fromCharCode(...new Uint8Array(buffer, at, 4));
  if (end < 12) throw new Error(INVALID);
  if (tag(0) === '\x89PNG' && tag(4) === '\r\n\x1a\n') {
    if (end < 33 || data.getUint32(8) !== 13 || tag(12) !== 'IHDR') throw new Error(INVALID);
    checkSize(data.getUint32(16), data.getUint32(20));
    let pixels = false;
    for (let at = 33; at + 12 <= end;) {
      const type = tag(at + 4);
      at += 12 + data.getUint32(at);
      if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') throw new Error(ANIMATED);
      if (type === 'IDAT') pixels = true;
      if (type === 'IEND') {
        if (pixels && at === end && data.getUint32(end - 12) === 0) return 'image/png';
        break;
      }
    }
  } else if (data.getUint16(0) === 0xffd8 && data.getUint16(end - 2) === 0xffd9) {
    for (let at = 2; at + 9 < end && data.getUint8(at) === 0xff;) {
      while (at < end && data.getUint8(at) === 0xff) at++;
      if (at + 8 >= end) break;
      const marker = data.getUint8(at++);
      const length = data.getUint16(at);
      if (length < 2 || at + length > end || marker === 0xda) break;
      if (marker >= 0xc0 && marker <= 0xc2 && length >= 8) {
        checkSize(data.getUint16(at + 5), data.getUint16(at + 3));
        return 'image/jpeg';
      }
      at += length;
    }
  } else if (tag(0) === 'RIFF' && tag(8) === 'WEBP' && data.getUint32(4, true) === end - 8) {
    let pixels = false;
    let at = 12;
    while (at + 8 <= end) {
      const type = tag(at);
      const length = data.getUint32(at + 4, true);
      at += 8;
      if (at + length > end) throw new Error(INVALID);
      if (type === 'ANIM' || type === 'ANMF') throw new Error(ANIMATED);
      if (type === 'VP8X' && length === 10) {
        if (data.getUint8(at) & 2) throw new Error(ANIMATED);
        const dimension = offset => 1 + data.getUint16(offset, true) + data.getUint8(offset + 2) * 65536;
        checkSize(dimension(at + 4), dimension(at + 7));
      } else if (type === 'VP8 ' && length >= 10) {
        checkSize(data.getUint16(at + 6, true) & 0x3fff, data.getUint16(at + 8, true) & 0x3fff);
        pixels = true;
      } else if (type === 'VP8L' && length >= 5) {
        const bits = data.getUint32(at + 1, true);
        checkSize(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
        pixels = true;
      }
      at += length + (length & 1);
    }
    if (pixels && at === end) return 'image/webp';
  }
  throw new Error(INVALID);
}

async function prepare(file) {
  const bytes = await file.arrayBuffer();
  const mime = imageType(bytes);
  if (file.type && file.type !== 'application/octet-stream' && file.type !== mime) throw new Error(INVALID);
  const blob = new Blob([bytes], { type: mime });
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    throw new Error(INVALID);
  }
  try { checkSize(bitmap.width, bitmap.height); } finally { bitmap.close(); }

  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  const suffix = mime === 'image/jpeg' ? 'jpg' : mime.slice(6);
  const filename = file.name?.split(/[\\/]/).pop().replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '').trim();
  const name = filename?.slice(0, 255) || '图片.' + suffix;
  return { blob, page: { kind: 'local', id, name, mime, size: blob.size } };
}

// Preview and export may read 30 pages in succession. Share only the connection.
let connection;
function openImages() {
  if (connection) return connection;
  connection = new Promise((resolve, reject) => {
    const opening = globalThis.indexedDB.open('mamage-xhs-local-images', 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore('images');
    opening.onerror = () => reject(opening.error);
    opening.onblocked = () => {
      opening.onsuccess = () => opening.result.close();
      reject(new Error(STORAGE));
    };
    opening.onsuccess = () => {
      const db = opening.result;
      db.onversionchange = db.onclose = () => {
        connection = null;
        db.close();
      };
      resolve(db);
    };
  }).catch(() => {
    connection = null;
    throw new Error(STORAGE);
  });
  return connection;
}

// One transaction for the capacity check and all writes, including across tabs.
// The key includes size so accounting and cleanup never need to fetch image data.
async function transact(scope, page, change) {
  const db = await openImages();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('images', page ? 'readonly' : 'readwrite');
    const store = tx.objectStore('images');
    const request = page ? store.get([...scope, page.id, page.size])
      : store.getAllKeys(globalThis.IDBKeyRange.bound(scope, [...scope, []]));
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(new Error(STORAGE));
    request.onsuccess = () => {
      try { result = page ? request.result : change(store, request.result); }
      catch (error) {
        tx.abort();
        reject(error);
      }
    };
  }).catch(error => {
    throw error instanceof DOMException ? new Error(STORAGE) : error;
  });
}

export async function saveXhsLocalImages(files, options) {
  const scope = scopeKey(options);
  const list = Array.from(files);
  if (list.length > 30) throw new Error('一次最多添加 30 张图片');
  if (!list.length) return [];
  let total = 0;
  for (const file of list) {
    if (!(file instanceof Blob) || !file.size) throw new Error(INVALID);
    if (file.size > 16 * MIB) throw new Error('单张图片不能超过 16 MiB');
    total += file.size;
  }
  if (total > MAX_BYTES) throw new Error('本地图片总大小不能超过 96 MiB');

  const items = [];
  for (const file of list) items.push(await prepare(file));
  return transact(scope, null, (store, keys) => {
    const used = keys.reduce((sum, key) => sum + key[3], 0);
    if (keys.length + items.length > MAX_FILES || used + total > MAX_BYTES) {
      throw Object.assign(new Error('本工作空间的本机图片已达上限（96 MiB 或 1024 张），请先清理未使用的图片'), {
        code: 'XHS_STORAGE_FULL',
      });
    }
    for (const { page, blob } of items) store.add(blob, [...scope, page.id, page.size]);
    return items.map(item => item.page);
  });
}

// A change of editor or page order may race the IndexedDB commit. Only these
// fresh keys can be discarded here. Saved pages (including undo) are untouched.
export async function importXhsLocalImages(files, options, attach) {
  const added = await saveXhsLocalImages(files, options);
  if (!added.length || attach(added)) return;
  const scope = scopeKey(options);
  await transact(scope, null, store => {
    for (const page of added) store.delete([...scope, page.id, page.size]);
  });
}

export async function readXhsLocalImage(page, options) {
  const scope = scopeKey(options);
  if (page?.kind !== 'local' || typeof page.id !== 'string' || !Number.isSafeInteger(page.size)) throw new Error(MISSING);
  const blob = await transact(scope, page);
  if (!(blob instanceof Blob) || blob.size !== page.size || blob.type !== page.mime) throw new Error(MISSING);
  return blob;
}

// Explicit cleanup only. Pass the entire live draft (including undo/redo).
// Other channel drafts can own a Xiaohongshu result from a multi-channel job.
export async function cleanupXhsLocalImages({ userId, workspaceId, activeDraft }) {
  const scope = scopeKey({ userId, workspaceId });
  const base = newsDraftKey(...scope);
  return transact(scope, null, (store, keys) => {
    const keep = new Set();
    try {
      if (!activeDraft || typeof activeDraft !== 'object') throw new Error();
      const collect = (key, value) => {
        if (key === 'id' && typeof value === 'string') keep.add(value);
        return value;
      };
      JSON.stringify(activeDraft, collect);
      for (const key of Object.keys(localStorage)) {
        if (key !== base && !key.startsWith(base + ':')) continue;
        const raw = localStorage.getItem(key);
        if (raw !== null) JSON.parse(raw, collect);
      }
    } catch { throw new Error('无法核对本机草稿，未清理任何图片'); }
    let removed = 0;
    for (const key of keys) {
      if (keep.has(key[2])) continue;
      store.delete(key);
      removed++;
    }
    return removed;
  });
}
