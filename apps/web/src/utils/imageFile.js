import { isMediaResponse } from '../services/downloadResponse.js';

async function imageFormat(blob) {
  const bytes = new Uint8Array(await blob.slice(0, 96).arrayBuffer());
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

async function boundedImageBlob(response, maxBytes, type, { signal, onBytes }) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('无法流式读取配图');
  const chunks = [];
  let size = 0;
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (signal?.aborted) throw abortReason(signal);
    if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('图片超过体积上限');
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw abortReason(signal);
      if (done) return new Blob(chunks, { type });
      size += value.byteLength;
      if (size > maxBytes) throw new Error('图片超过体积上限');
      onBytes?.(value.byteLength);
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function imageFileFromResponse(response, maxBytes, options = {}) {
  const type = response.headers.get('content-type') || '';
  if (!isMediaResponse(response) || /^(?:audio\/|video\/|application\/(?:pdf|zip)\b)/i.test(type)) throw new Error('无法读取配图');
  const blob = maxBytes == null && !options.onBytes ? await response.blob()
    : await boundedImageBlob(response, maxBytes ?? Infinity, type, options);
  return { blob, format: await imageFormat(blob) };
}

// onBytes receives each accepted chunk size before buffering and may throw to stop the read.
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
