import { mapConcurrent } from '../../../server/lib/editor_shared/mapConcurrent.mjs';
import { getMediaKind } from '../../../server/lib/editor_shared/mediaKind.mjs';
import { assertCurrentSession, getToken, sessionHeaders, subscribeSessionChange, tabWorkspaceHeaders } from '../services/sessionToken.js';
import { downloadBlob } from './downloadBlob.js';
import { readImageFile } from './imageFile.js';
import { normalizeXhsPages, xhsPhotoIds } from './xhsPages.mjs';
import { ORIGINAL_FETCH, PHOTO_SOURCE_BATCH, galleryDeliveryUrl, galleryDeliveryVariant, galleryOriginalId, isGalleryImageAddress, photoAddress, requestOriginalBatch } from './galleryOriginals.js';
import { parseRecordId } from './recordId.js';
import { workspaceHeaders } from './workspaceHeaders.mjs';

const MAX_PHOTOS = 30;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_MEDIA_BYTES = 96 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024;
let delivering = false;
let awaitingArchiveRelease = false;

function placementUrl(photo) {
  return photo?.url || photo?.fullUrl || photo?.thumbUrl || photo?.thumbSrc || photo?.thumb || photo?.src;
}

function checkSizeHints(ids, photos, sizes) {
  let bytes = 0;
  for (let index = 0; index < ids.length; index++) {
    const photo = photos[index];
    const size = sizes?.get(ids[index])?.[galleryDeliveryVariant(placementUrl(photo))] ?? photo.fileSize;
    if (!Number.isSafeInteger(size) || size <= 0) continue;
    bytes += size;
    if (size > MAX_IMAGE_BYTES || bytes > MAX_MEDIA_BYTES) throw mediaLimit();
  }
}

async function loadPhotoSources(ids, photos, headers, signal, check, canStream) {
  // Up to six images fit if each meets the per-file limit. Larger sets may
  // exceed the total even when every image individually fits.
  if (canStream) checkSizeHints(ids, photos);
  const sizes = canStream && ids.length * MAX_IMAGE_BYTES > MAX_MEDIA_BYTES ? new Map() : null;
  const galleryIds = [...new Set(ids.filter(Number.isSafeInteger))];
  const signed = new Map();
  for (let start = 0; start < galleryIds.length; start += PHOTO_SOURCE_BATCH) {
    check();
    const batch = galleryIds.slice(start, start + PHOTO_SOURCE_BATCH);
    const urls = await requestOriginalBatch(batch, headers, signal, sizes);
    check();
    urls.forEach((url, i) => {
      const id = batch[i];
      if (!url) throw new Error(`第 ${ids.indexOf(id) + 1} 张照片缺少同源原图地址`);
      signed.set(id, url);
    });
  }
  if (sizes) checkSizeHints(ids, photos, sizes);
  return ids.map((id, index) => typeof id === 'string' ? id
    : galleryDeliveryUrl(signed.get(id), placementUrl(photos[index])));
}

function abortReason(signal) {
  return signal.reason ?? new DOMException('已取消打包', 'AbortError');
}

function imageEntryStem(index) {
  const number = String(index + 1).padStart(2, '0');
  return `图片/${number}${index === 0 ? '_封面' : ''}`;
}

// ZIP uses CRC-32 (IEEE). Update it as the existing image stream delivers bytes.
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});
function updateCrc32(crc, bytes) {
  for (let index = 0; index < bytes.length; index++) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[index]) & 0xff];
  }
  return crc;
}

// ZIP32 STORE records with UTF-8 names. The delivery caps keep all sizes and offsets within ZIP32.
function createZipBlob(files, encoder) {
  const parts = [], directory = [];
  let offset = 0, directorySize = 0;
  const now = new Date();
  const year = Math.max(1980, Math.min(2107, now.getFullYear()));
  const date = ((year - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);

  for (const { name, blob, crc } of files) {
    const filename = encoder.encode(name);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true); // Version needed (2.0)
    local.setUint16(6, 0x0800, true); // UTF-8 filename
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, blob.size, true);
    local.setUint32(22, blob.size, true);
    local.setUint16(26, filename.length, true);
    // Compression (STORE) and extra field length are both zero.

    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true); // Version made by (2.0, DOS)
    // The local fields from version needed through extra-field length are identical.
    new Uint8Array(central.buffer).set(new Uint8Array(local.buffer, 4), 6);
    central.setUint32(42, offset, true);
    parts.push(local.buffer, filename, blob);
    directory.push(central.buffer, filename);
    offset += local.byteLength + filename.length + blob.size;
    directorySize += central.byteLength + filename.length;
  }

  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...directory, end.buffer], { type: 'application/zip' });
}

export async function downloadMediaDelivery({ title, body, photos, platform, workspaceId, signal, onProgress, onLargePack,
  xhsPages, userId }) {
  if (signal?.aborted) throw abortReason(signal);
  if (typeof platform !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(platform)) {
    throw new Error('请选择有效交付平台');
  }
  if (typeof title !== 'string' || typeof body !== 'string') throw new Error('标题和正文须为文本');
  const encoder = new TextEncoder();
  let textBytes = title.length + body.length > MAX_TEXT_BYTES ? Infinity
    : encoder.encode(title).byteLength + encoder.encode(body).byteLength;
  if (textBytes > MAX_TEXT_BYTES) {
    throw new Error('标题和正文合计超过 512 KiB');
  }
  let pages, localBytes = 0;
  if (platform === 'xiaohongshu' && xhsPages !== undefined) {
    pages = normalizeXhsPages(xhsPages);
    if (!pages?.length) throw new Error('笔记页面无效，请核对后再打包');
    for (const [index, page] of pages.entries()) {
      if (page.kind !== 'local') continue;
      if (page.size > MAX_IMAGE_BYTES) throw new Error(`第 ${index + 1} 页本地图片超过 16 MiB`);
      localBytes += page.size;
      if (localBytes > MAX_MEDIA_BYTES) throw mediaLimit();
    }
  }
  // The 30-page cap applies to finished pages. A collage can use three inputs.
  if (!Array.isArray(photos) || photos.length > (pages ? MAX_PHOTOS * 3 : MAX_PHOTOS)) {
    throw new Error(pages ? '笔记素材无效，请核对后再打包' : '最多可打包 30 张图库照片');
  }
  let ids = Array.from(photos, (photo, index) => {
    const id = parseRecordId(photo?.id) ?? parseRecordId(photo?.photoId ?? photo?.photo_id);
    if (!id || photo.uploadPlaceholder || getMediaKind(photo) !== 'image') throw new Error(`第 ${index + 1} 张素材不是图库照片`);
    return id;
  });
  let placements = photos;
  if (pages) {
    const byId = new Map(ids.map((id, i) => [id, photos[i]]));
    ids = xhsPhotoIds(pages);
    photos = ids.map(id => {
      if (!byId.has(id)) throw new Error('笔记缺少图库照片，请重新选图');
      return byId.get(id);
    });
    // Only standalone photographs carry manuscript captions. Card backgrounds
    // are inputs, never additional placements or caption lines.
    placements = pages.map(page => page.kind === 'photo' ? byId.get(page.photoId) : null);
  }
  const textFiles = [['标题.txt', title], ['正文.txt', body]];
  if (platform === 'xiaohongshu' || platform === 'weibo') {
    const captions = [];
    for (const [index, photo] of placements.entries()) {
      const caption = typeof photo?.manuscriptCaption === 'string' ? photo.manuscriptCaption.trim() : '';
      if (!caption) continue;
      const line = `${imageEntryStem(index)}：${caption}`;
      const separatorBytes = captions.length ? 2 : 0;
      const remaining = MAX_TEXT_BYTES - textBytes - separatorBytes;
      const bytes = line.length > remaining ? Infinity : encoder.encode(line).byteLength;
      if (bytes > remaining) throw new Error('标题、正文和图题合计超过 512 KiB');
      textBytes += bytes + separatorBytes;
      captions.push(line);
    }
    if (captions.length) textFiles.push(['图题.txt', captions.join('\n\n')]);
  }
  return saveArchive({ ids, photos, pages, localBytes, userId, textFiles, title, platform, nameFor: imageEntryStem,
    encoder, workspaceId, signal, onProgress, onLargePack });
}

function layoutSource(photo, index) {
  const source = placementUrl(photo);
  if (typeof source !== 'string' || !source || /^PHOTO:/i.test(source)) {
    throw new Error(`第 ${index + 1} 张配图缺少地址，请补图后再下载`);
  }
  if (/^data:image\//i.test(source)) return source;
  const id = galleryOriginalId(source, photo.photoId);
  if (id) return id;
  const address = photoAddress(source);
  // Match WeChat copy: a temporary gallery URL cannot stand in for a fresh permission check.
  if (isGalleryImageAddress(address) && address.searchParams.has('ma')) {
    throw new Error(`第 ${index + 1} 张配图无法核对图库编号，请重新选图后再下载`);
  }
  // Layouts can also contain embedded crops and imported illustrations.
  // Do not carry account headers, credentials or referrers to their hosts.
  if (address && (address.origin === window.location.origin || address.protocol === 'https:')) {
    return address.href;
  }
  if (source.startsWith('blob:') && new URL(source).origin === window.location.origin) return source;
  throw new Error(`第 ${index + 1} 张配图地址不可用`);
}

export async function downloadImagePack({ photos, baseName, workspaceId, signal, onProgress, onLargePack }) {
  if (!Array.isArray(photos) || !photos.length) throw new Error('没有可下载的图片');
  if (photos.length >= 65535) throw new Error('图片数量超过 ZIP 上限');
  const digits = Math.max(2, String(photos.length).length);
  return saveArchive({
    ids: Array.from(photos, layoutSource), photos, title: String(baseName || '公众号'), platform: '图片',
    textFiles: [], encoder: new TextEncoder(), nameFor: i => '图' + String(i + 1).padStart(digits, '0'),
    workspaceId, signal, onProgress, onLargePack,
  });
}

function archiveName(title, platform) {
  const safeTitle = Array.from(title).slice(0, 64).join('').replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\p{Cc}/gu, '').trim().replace(/[. ]+$/, '');
  return `${safeTitle || '图文交付'}-${platform}.zip`;
}

const mediaLimit = () => Object.assign(new Error('图片合计超过 96 MiB，请减少照片后重试'), { code: 'DELIVERY_MEDIA_LIMIT' });

async function xhsPageEntry(page, photos, index, total, scope, signal, check) {
  let blob;
  if (page.kind === 'card') {
    const { renderXhsPage } = await import('./xhsExport.js');
    check();
    blob = await renderXhsPage(page, photos, index, total, signal, check);
    if (blob.type !== 'image/png' || !blob.size || blob.size > MAX_IMAGE_BYTES) throw new Error('设计图无效或超过 16 MiB');
  } else {
    const { readXhsLocalImage } = await import('./xhsLocalImages.js');
    check();
    blob = await readXhsLocalImage(page, scope);
    if (!blob || blob.size !== page.size || blob.type !== page.mime) throw new Error('本地图片缺失或已变更，请重新添加');
  }
  check();
  // Keep the original Blob in the ZIP. Reading CRC chunks must not create
  // a second full-size copy of a local poster or encoded canvas.
  const reader = blob.stream().getReader();
  let crc = 0xffffffff;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      check();
      if (done) break;
      crc = updateCrc32(crc, value);
    }
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const format = blob.type === 'image/jpeg' ? 'jpg' : blob.type.slice(6);
  return { blob, format, crc: (crc ^ 0xffffffff) >>> 0 };
}

async function saveArchive(options) {
  const { ids, photos, textFiles, platform, title, onLargePack, signal } = options;
  const imageOnly = !textFiles.length;
  const canStream = !options.pages && onLargePack && ids.length && ids.length <= 1000 && ids.every(Number.isSafeInteger) &&
    (imageOnly || platform === 'xiaohongshu' || platform === 'weibo');
  try {
    return await saveLocalArchive(options, canStream);
  } catch (error) {
    if (!canStream || error?.code !== 'DELIVERY_MEDIA_LIMIT' || signal?.aborted) throw error;
    // Only IDs and renditions leave the editor. Embedded crops and imported art
    // must retain their own pixels, even if a source photo ID was recorded.
    const placements = ids.map((id, i) => ({ id, variant: galleryDeliveryVariant(placementUrl(photos[i])) }));
    const articlePack = { platform: imageOnly ? 'wechat_article' : platform, placements };
    if (!imageOnly) {
      articlePack.texts = { title: textFiles[0][1], body: textFiles[1][1] };
      if (textFiles[2]) articlePack.texts.captions = textFiles[2][1];
    }
    return onLargePack({
      photoIds: [...new Set(ids)], articlePack, zipName: imageOnly ? '公众号图片.zip' : archiveName(title, platform),
    });
  }
}

async function saveLocalArchive({ ids, photos, pages, localBytes = 0, userId, textFiles, title, platform, nameFor,
  encoder, workspaceId, signal, onProgress }, canStream) {
  const unitId = workspaceId == null || workspaceId === 'legacy' ? null : parseRecordId(workspaceId);
  if (workspaceId != null && workspaceId !== 'legacy' && !unitId) throw new Error('工作空间无效');
  const token = getToken();
  const workspace = tabWorkspaceHeaders(token);
  if (!token) throw new Error('请先登录后再下载');
  if (pages && workspace && workspace['x-mamage-unit-id'] !== workspaceHeaders(unitId)['x-mamage-unit-id']) {
    throw new Error('工作空间已切换，请重新打包');
  }
  if (pages?.some(page => page.kind === 'local') && (!Number.isSafeInteger(userId) || userId < 1 || workspaceId === undefined)) {
    throw new Error('请确认当前账号与工作空间后再打包本地图片');
  }
  if (delivering) throw new Error('已有图文包正在打包');
  if (awaitingArchiveRelease) {
    throw Object.assign(new Error('上一个图文包刚交给浏览器，请几秒后重试'), { code: 'DELIVERY_DOWNLOAD_PENDING' });
  }

  const controller = new AbortController();
  let cancellation;
  const cancel = reason => {
    if (controller.signal.aborted) return;
    cancellation = reason;
    controller.abort(reason);
  };
  const abort = () => cancel(abortReason(signal));
  const leave = () => cancel(new DOMException('已离开页面，取消打包', 'AbortError'));
  const check = () => {
    assertCurrentSession(token);
    if (workspace !== tabWorkspaceHeaders(token)) throw new Error('工作空间已切换，请重新打包');
    if (controller.signal.aborted) throw cancellation;
  };
  delivering = true;
  const unsubscribe = subscribeSessionChange(() => {
    try { assertCurrentSession(token); }
    catch (error) { cancel(error); }
  });
  signal?.addEventListener('abort', abort, { once: true });
  window.addEventListener('pagehide', leave);
  const timeout = setTimeout(() => cancel(new DOMException('打包超时，请缩小选图范围后重试', 'TimeoutError')), 120000);
  try {
    if (signal?.aborted) abort();
    check();
    const headers = sessionHeaders(token, { ...workspaceHeaders(unitId), 'Content-Type': 'application/json' });
    const total = pages ? pages.length : ids.length;
    let done = 0, mediaBytes = localBytes;
    onProgress?.({ done, total });
    const sources = await loadPhotoSources(ids, photos, headers, controller.signal, check, canStream);
    // One authorization per photo ID, one byte stream per distinct rendition.
    const selections = new Map();
    sources.forEach((url, index) => {
      const current = selections.get(url);
      if (current) current.count++;
      else selections.set(url, { index, count: 1 });
    });
    const images = await mapConcurrent([...selections.keys()], 3, async url => {
      const { index, count } = selections.get(url);
      try {
        check();
        let crc = 0xffffffff;
        // The proxy URL carries its own capability, so the byte request omits the session credentials.
        const { blob, format } = await readImageFile(url, {
          ...ORIGINAL_FETCH, mode: typeof ids[index] === 'string' ? 'cors' : 'same-origin', credentials: 'omit',
          signal: controller.signal, maxBytes: MAX_IMAGE_BYTES,
          onBytes(bytes, chunk) {
            check();
            // Repeated entries share a read but each consumes part of the archive budget.
            mediaBytes += bytes * count;
            if (mediaBytes > MAX_MEDIA_BYTES) throw mediaLimit();
            crc = updateCrc32(crc, chunk);
          },
        });
        for (let i = 0; !pages && i < count; i++) {
          check();
          done++;
          onProgress?.({ done, total });
        }
        return [url, { blob, format, crc: (crc ^ 0xffffffff) >>> 0 }];
      } catch (error) {
        const message = error?.message || '读取失败';
        const failure = new Error(`第 ${index + 1} 张照片打包失败：${message}`, { cause: error });
        if (error?.code === 'DELIVERY_MEDIA_LIMIT' || error?.code === 'IMAGE_FILE_TOO_LARGE') {
          failure.code = 'DELIVERY_MEDIA_LIMIT';
        }
        cancel(failure);
        throw cancellation;
      }
    }, controller.signal);

    const files = [];
    for (const [name, text] of textFiles) {
      check();
      const bytes = encoder.encode(text);
      const crc = (updateCrc32(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
      files.push({ name, blob: new Blob([bytes]), crc });
    }
    const byUrl = new Map(images);
    const byId = pages && new Map(ids.map((id, i) => [id, byUrl.get(sources[i])]));
    for (let index = 0; index < total; index++) {
      const page = pages?.[index];
      let entry;
      if (!page) entry = byUrl.get(sources[index]);
      else if (page.kind === 'photo') entry = byId.get(page.photoId);
      else {
        try {
          check();
          entry = await xhsPageEntry(page, byId, index, total, { userId, workspaceId: unitId }, controller.signal, check);
          // Local sizes are reserved before fetching. Encoded pages and source
          // photos share that same memory budget, even for card-only inputs.
          if (page.kind === 'card') mediaBytes += entry.blob.size;
          if (mediaBytes > MAX_MEDIA_BYTES) throw mediaLimit();
        } catch (error) {
          check();
          throw new Error(`第 ${index + 1} 页打包失败：${error.message}`, { cause: error });
        }
      }
      files.push({ name: `${nameFor(index)}.${entry.format}`, blob: entry.blob, crc: entry.crc });
      if (pages) {
        check();
        onProgress?.({ done: ++done, total });
      }
    }
    check();
    const archive = createZipBlob(files, encoder);
    check();
    awaitingArchiveRelease = true;
    const releaseArchive = () => { awaitingArchiveRelease = false; };
    try {
      downloadBlob(archive, archiveName(title, platform), { onRelease: releaseArchive });
    } catch (error) {
      releaseArchive();
      throw error;
    }
    return total;
  } catch (error) {
    assertCurrentSession(token);
    if (controller.signal.aborted) throw cancellation;
    throw error;
  } finally {
    clearTimeout(timeout);
    window.removeEventListener('pagehide', leave);
    signal?.removeEventListener('abort', abort);
    unsubscribe();
    controller.abort();
    delivering = false;
  }
}
