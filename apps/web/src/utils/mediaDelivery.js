import { mapConcurrent } from '../../../server/lib/editor_shared/mapConcurrent.mjs';
import { getMediaKind } from '../../../server/lib/editor_shared/mediaKind.mjs';
import { assertCurrentSession, getToken, sessionHeaders, subscribeSessionChange } from '../services/sessionToken.js';
import { downloadBlob } from './downloadBlob.js';
import { readImageFile } from './imageFile.js';
import { parseRecordId } from './recordId.js';
import { workspaceHeaders } from './workspaceHeaders.mjs';

const MAX_PHOTOS = 30;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_MEDIA_BYTES = 96 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024;
const CRC_CHUNK_BYTES = 256 * 1024;
const FETCH_POLICY = { mode: 'same-origin', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' };
let delivering = false;
let awaitingArchiveRelease = false;

async function loadPhotoSources(ids, headers, signal, token) {
  if (!ids.length) return [];
  const response = await fetch('/api/photos/delivery-sources', {
    ...FETCH_POLICY, method: 'POST', credentials: 'same-origin', headers, signal,
    body: JSON.stringify({ photoIds: ids }),
  });
  if (!response.ok) {
    response.body?.cancel().catch(() => {});
    throw new Error(`无法获取照片（HTTP ${response.status}）`);
  }
  const { items } = await response.json();
  assertCurrentSession(token);
  if (signal.aborted) throw abortReason(signal);
  if (!Array.isArray(items) || items.length !== ids.length) throw new Error('服务未返回完整的照片清单');
  const { origin } = window.location;
  return items.map((source, index) => {
    const url = typeof source?.url === 'string' ? new URL(source.url, origin) : null;
    if (parseRecordId(source?.id) !== ids[index] || !url || url.origin !== origin || url.username || url.password ||
        !url.pathname.startsWith('/api/image/') || url.hash || !url.searchParams.has('ma') ||
        url.searchParams.get('original') !== '1') {
      throw new Error(`第 ${index + 1} 张照片缺少同源原图地址`);
    }
    return url.pathname + url.search;
  });
}

function abortReason(signal) {
  return signal.reason ?? new DOMException('已取消打包', 'AbortError');
}

function imageEntryStem(index) {
  const number = String(index + 1).padStart(2, '0');
  return `图片/${number}${index === 0 ? '_封面' : ''}`;
}

// CRC-32 (IEEE) over bounded slices. The complete image stays in its original Blob.
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});
async function crc32(blob, check) {
  let crc = 0xffffffff;
  check();
  for (let offset = 0; offset < blob.size; offset += CRC_CHUNK_BYTES) {
    const bytes = new Uint8Array(await blob.slice(offset, offset + CRC_CHUNK_BYTES).arrayBuffer());
    check();
    for (let index = 0; index < bytes.length; index++) {
      crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[index]) & 0xff];
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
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

export async function downloadMediaDelivery({ title, body, photos, platform, workspaceId, signal, onProgress }) {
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
  if (!Array.isArray(photos) || photos.length > MAX_PHOTOS) throw new Error('最多可打包 30 张图库照片');
  const ids = Array.from(photos, (photo, index) => {
    const id = parseRecordId(photo?.id) ?? parseRecordId(photo?.photoId ?? photo?.photo_id);
    if (!id || photo.uploadPlaceholder || getMediaKind(photo) !== 'image') throw new Error(`第 ${index + 1} 张素材不是图库照片`);
    return id;
  });
  const textFiles = [['标题.txt', title], ['正文.txt', body]];
  if (platform === 'xiaohongshu' || platform === 'weibo') {
    const captions = [];
    for (const [index, photo] of photos.entries()) {
      const caption = typeof photo.manuscriptCaption === 'string' ? photo.manuscriptCaption.trim() : '';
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
  const unitId = workspaceId == null || workspaceId === 'legacy' ? null : parseRecordId(workspaceId);
  if (workspaceId != null && workspaceId !== 'legacy' && !unitId) throw new Error('工作空间无效');
  const token = getToken();
  if (!token) throw new Error('请先登录后再下载');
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
    const selections = new Map();
    ids.forEach((id, index) => {
      const current = selections.get(id);
      if (current) current.count++;
      else selections.set(id, { index, count: 1 });
    });
    const uniqueIds = [...selections.keys()];

    let done = 0, mediaBytes = 0;
    onProgress?.({ done, total: ids.length });
    const sources = await loadPhotoSources(uniqueIds, headers, controller.signal, token);
    const images = await mapConcurrent(sources, 3, async (url, sourceIndex) => {
      const id = uniqueIds[sourceIndex];
      const { index, count } = selections.get(id);
      try {
        check();
        // The proxy URL carries its own capability, so the byte request omits the session credentials.
        const { blob, format } = await readImageFile(url, {
          ...FETCH_POLICY, credentials: 'omit', signal: controller.signal, maxBytes: MAX_IMAGE_BYTES,
          onBytes(bytes) {
            check();
            // Repeated entries share a read but each consumes part of the archive budget.
            mediaBytes += bytes * count;
            if (mediaBytes > MAX_MEDIA_BYTES) {
              throw Object.assign(new Error('图片合计超过 96 MiB，请减少照片后重试'), { code: 'DELIVERY_MEDIA_LIMIT' });
            }
          },
        });
        const crc = await crc32(blob, check);
        for (let i = 0; i < count; i++) {
          check();
          done++;
          onProgress?.({ done, total: ids.length });
        }
        return [id, { blob, format, crc }];
      } catch (error) {
        const message = error?.message || '读取失败';
        const failure = new Error(`第 ${index + 1} 张照片打包失败：${message}`, { cause: error });
        if (error?.code === 'DELIVERY_MEDIA_LIMIT') failure.code = error.code;
        cancel(failure);
        throw cancellation;
      }
    }, controller.signal);

    const files = [];
    for (const [name, text] of textFiles) {
      const blob = new Blob([text]);
      files.push({ name, blob, crc: await crc32(blob, check) });
    }
    const byId = new Map(images);
    for (const [index, id] of ids.entries()) {
      const { blob, format, crc } = byId.get(id);
      files.push({ name: `${imageEntryStem(index)}.${format}`, blob, crc });
    }
    check();
    const archive = createZipBlob(files, encoder);
    check();
    const safeTitle = Array.from(title).slice(0, 64).join('').replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\p{Cc}/gu, '').trim().replace(/[. ]+$/, '');
    awaitingArchiveRelease = true;
    const releaseArchive = () => { awaitingArchiveRelease = false; };
    try {
      downloadBlob(archive, `${safeTitle || '图文交付'}-${platform}.zip`, { onRelease: releaseArchive });
    } catch (error) {
      releaseArchive();
      throw error;
    }
    return ids.length;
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
