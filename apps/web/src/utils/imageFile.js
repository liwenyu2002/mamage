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

export async function imageFileFromResponse(response) {
  const type = response.headers.get('content-type') || '';
  if (!isMediaResponse(response) || /^(?:audio\/|video\/|application\/(?:pdf|zip)\b)/i.test(type)) throw new Error('无法读取配图');
  const blob = await response.blob();
  return { blob, format: await imageFormat(blob) };
}

export async function readImageFile(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    return await imageFileFromResponse(response);
  } finally { clearTimeout(timer); controller.abort(); }
}
