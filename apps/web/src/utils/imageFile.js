import { isMediaResponse } from '../services/downloadResponse.js';

const IMAGE_HEADER_BYTES = 96;

function imageFormat(bytes) {
  const header = String.fromCharCode(...bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (/^GIF8[79]a/.test(header)) return 'gif';
  if (header.startsWith('BM')) return 'bmp';
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') return 'webp';
  if (/^(?:II\x2a\0|MM\0\x2a)/.test(header)) return 'tif';
  if (header.slice(4, 8) === 'ftyp') {
    const brands = header.slice(8);
    if (/avif|avis/.test(brands)) return 'avif';
    if (/heic|heix|hevc|hevx/.test(brands)) return 'heic';
    if (/mif1|msf1/.test(brands)) return 'heif';
  }
  throw new Error('素材未返回可识别的图片');
}

const abortReason = signal => signal.reason ?? new DOMException('已取消读取图片', 'AbortError');

function tooLarge() {
  return Object.assign(new Error('图片超过体积上限'), { code: 'IMAGE_FILE_TOO_LARGE' });
}

async function readBoundedImage(response, maxBytes, type, { signal, onBytes }) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('无法流式读取配图');
  const chunks = [];
  const header = new Uint8Array(IMAGE_HEADER_BYTES);
  let size = 0;
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (signal?.aborted) throw abortReason(signal);
    if (Number(response.headers.get('content-length')) > maxBytes) throw tooLarge();
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw abortReason(signal);
      if (done) break;
      if (size + value.byteLength > maxBytes) throw tooLarge();
      onBytes?.(value.byteLength, value);
      if (size < header.length) header.set(value.subarray(0, header.length - size), size);
      size += value.byteLength;
      chunks.push(value);
    }
    const format = imageFormat(header.subarray(0, Math.min(size, header.length)));
    return { blob: new Blob(chunks, { type }), format };
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function imageFileFromResponse(response, maxBytes, options = {}) {
  const type = response.headers.get('content-type') || '';
  if (!isMediaResponse(response) || /^(?:audio\/|video\/|application\/(?:pdf|zip)\b)/i.test(type)) throw new Error('无法读取配图');
  if (maxBytes != null || options.onBytes) return readBoundedImage(response, maxBytes ?? Infinity, type, options);
  const blob = await response.blob();
  const header = new Uint8Array(await blob.slice(0, IMAGE_HEADER_BYTES).arrayBuffer());
  return { blob, format: imageFormat(header) };
}

// onBytes(size, chunk) observes each accepted chunk before buffering and may throw to stop the read.
// Treat the chunk as read-only: it is also used in the resulting Blob.
export async function readImageFile(url, { signal, maxBytes, onBytes, ...fetchOptions } = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort(abortReason(signal));
  const timer = setTimeout(() => controller.abort(), 30000);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    if (signal?.aborted) abort();
    if (controller.signal.aborted) throw abortReason(controller.signal);
    const response = await fetch(url, { ...fetchOptions, signal: controller.signal });
    const image = await imageFileFromResponse(response, maxBytes, { signal: controller.signal, onBytes });
    if (controller.signal.aborted) throw abortReason(controller.signal);
    return image;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    controller.abort();
  }
}
