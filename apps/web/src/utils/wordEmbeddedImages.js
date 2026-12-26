import { hasAsciiControl, replaceAsciiControls } from './asciiControl';

export const WORD_IMAGE_LIMIT = 30;
const FILE_LIMIT = 8 * 1024 * 1024;
const TOTAL_LIMIT = 24 * 1024 * 1024;
const PIXEL_LIMIT = 40_000_000;
const WP_NAMESPACES = [
  'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing',
];

const PICTURE_NAMESPACES = [
  'http://schemas.openxmlformats.org/drawingml/2006/picture',
  'http://purl.oclc.org/ooxml/drawingml/picture',
];
const DRAWING_NAMESPACES = [
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main',
];

export function wordImagePart(target) {
  if (!target || hasAsciiControl(target) || /[?#\\]/.test(target)) return null;
  try {
    const path = target.startsWith('/') ? target.slice(1) : 'word/' + target.replace(/^\.\//, '');
    const parts = path.split('/').map(decodeURIComponent);
    if (parts[0] !== 'word' || parts[1] !== 'media' || parts.length < 3 ||
        parts.some(part => !part || part === '.' || part === '..' || hasAsciiControl(part) || /[\\/?#]/.test(part))) return null;
    const name = parts.join('/');
    return /\.(?:png|jpe?g)$/i.test(name) ? name : null;
  } catch {
    return null;
  }
}

function jpegDimensions(bytes, view) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let index = 2;
  while (index < bytes.length) {
    if (bytes[index++] !== 0xff) return null;
    while (bytes[index] === 0xff) index++;
    const marker = bytes[index++];
    if (marker === 0xda || marker === 0xd9 || index + 2 > bytes.length) return null;
    const size = view.getUint16(index);
    if (size < 2 || index + size > bytes.length) return null;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return size >= 8 ? [view.getUint16(index + 5), view.getUint16(index + 3)] : null;
    }
    index += size;
  }
  return null;
}

function imageType(bytes, path) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const png = /\.png$/i.test(path);
  const dimensions = png
    ? bytes.length >= 33 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a &&
      view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452 && [view.getUint32(16), view.getUint32(20)]
    : jpegDimensions(bytes, view);
  if (!dimensions || !dimensions.every(value => value > 0) || dimensions[0] * dimensions[1] > PIXEL_LIMIT) return null;
  return png ? 'image/png' : 'image/jpeg';
}

function readBounded(entry, declaredSize, budget) {
  return new Promise(resolve => {
    const stream = entry.internalStream('uint8array');
    const bytes = new Uint8Array(declaredSize);
    let offset = 0;
    stream.on('data', chunk => {
      budget.remaining -= chunk.byteLength;
      if (budget.remaining < 0 || offset + chunk.byteLength > declaredSize) {
        stream.pause();
        resolve(null);
        return;
      }
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }).on('error', () => resolve(null)).on('end', () => resolve(offset === declaredSize ? bytes : null)).resume();
  });
}

function snippet(text) {
  return replaceAsciiControls(String(text || ''), ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
}

function pictureDescription(node, paragraph) {
  for (let parent = node.parentElement; parent && parent !== paragraph; parent = parent.parentElement) {
    if (WP_NAMESPACES.includes(parent.namespaceURI) && ['anchor', 'inline'].includes(parent.localName)) {
      const props = Array.from(parent.children).find(child => child.localName === 'docPr' && child.namespaceURI === parent.namespaceURI);
      return snippet(props?.getAttribute('descr') || props?.getAttribute('title'));
    }
    if (parent.localName === 'shape' && parent.namespaceURI === 'urn:schemas-microsoft-com:vml') {
      return snippet(parent.getAttribute('alt') || node.getAttributeNS('urn:schemas-microsoft-com:office:office', 'title'));
    }
  }
  return '';
}

function pictureRotation(node) {
  let picture = node.parentElement;
  while (picture && ((PICTURE_NAMESPACES.includes(picture.namespaceURI) && picture.localName === 'blipFill') ||
      DRAWING_NAMESPACES.includes(picture.namespaceURI))) picture = picture.parentElement;
  if (!picture || !PICTURE_NAMESPACES.includes(picture.namespaceURI) || picture.localName !== 'pic') return 0;
  const properties = Array.from(picture.children).find(child => child.namespaceURI === picture.namespaceURI && child.localName === 'spPr');
  const transform = Array.from(properties?.children || []).find(child => DRAWING_NAMESPACES.includes(child.namespaceURI) && child.localName === 'xfrm');
  const raw = transform?.getAttribute('rot');
  if (!/^-?\d{1,10}$/.test(raw || '') || Math.abs(Number(raw)) > 2147483647) return 0;
  return (Number(raw) % 21600000 + 21600000) % 21600000 / 60000;
}

export async function extractWordImages(zip, sizes, occurrences, paragraphText) {
  const budget = { remaining: TOTAL_LIMIT };
  const assets = new Map();
  const images = [];
  for (const { number, node, paragraph, path } of occurrences) {
    if (!assets.has(path)) {
      const size = sizes.get(path);
      const entry = zip.file(path);
      const bytes = entry?.unsafeOriginalName === path && size > 0 && size <= FILE_LIMIT && size <= budget.remaining
        ? await readBounded(entry, size, budget) : null;
      const type = bytes && imageType(bytes, path);
      assets.set(path, type ? new Blob([bytes], { type }) : null);
    }
    const blob = assets.get(path);
    if (!blob) continue;
    const altText = pictureDescription(node, paragraph);
    const nearbyText = snippet(paragraphText(paragraph) || paragraphText(paragraph.nextElementSibling) ||
      paragraphText(paragraph.previousElementSibling));
    const rotation = pictureRotation(node);
    images.push({ number, blob, altText, nearbyText, ...(rotation && { rotation }) });
  }
  return images;
}
