import React from 'react';
import useAlbumThumbnailVisibility from './useAlbumThumbnailVisibility';

const maxDimension = 384;
const pending = new Set();
let decoding = false;

function jpegOrientation(view, start, end) {
  if (end - start < 14 || view.getUint32(start) !== 0x45786966 || view.getUint16(start + 4) !== 0) return undefined;
  const tiff = start + 6;
  const order = view.getUint16(tiff);
  if (order !== 0x4949 && order !== 0x4d4d) return undefined;
  const little = order === 0x4949;
  if (view.getUint16(tiff + 2, little) !== 42) return undefined;
  const ifd = tiff + view.getUint32(tiff + 4, little);
  if (ifd + 2 > end) return undefined;
  const count = view.getUint16(ifd, little);
  for (let i = 0, entry = ifd + 2; i < count && entry + 12 <= end; i++, entry += 12) {
    if (view.getUint16(entry, little) === 0x112 && view.getUint16(entry + 2, little) === 3
      && view.getUint32(entry + 4, little) === 1) return view.getUint16(entry + 8, little);
  }
  return undefined;
}

function jpegDimensions(view) {
  let width = 0;
  let height = 0;
  let orientation = 1;
  let offset = 2;
  while (offset + 4 <= view.byteLength && view.getUint8(offset) === 0xff) {
    const marker = view.getUint8(offset + 1);
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0xff) { offset++; continue; }
    const length = view.getUint16(offset + 2);
    const end = offset + 2 + length;
    if (length < 2 || end > view.byteLength) return null;
    if (marker === 0xe1) {
      orientation = jpegOrientation(view, offset + 4, end) ?? orientation;
    } else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 7) {
      height = view.getUint16(offset + 5);
      width = view.getUint16(offset + 7);
    }
    offset = end;
  }
  if (!width || !height) return null;
  return orientation >= 5 && orientation <= 8 ? [height, width] : [width, height];
}

async function bitmapResizeOptions(file) {
  const header = new DataView(await file.slice(0, 24).arrayBuffer());
  let dimensions = null;
  if (header.byteLength >= 24 && header.getUint32(0) === 0x89504e47 && header.getUint32(4) === 0x0d0a1a0a
    && header.getUint32(12) === 0x49484452) {
    dimensions = [header.getUint32(16), header.getUint32(20)];
  } else if (header.byteLength >= 4 && header.getUint16(0) === 0xffd8) {
    // Bound the metadata read even for very large camera originals.
    dimensions = jpegDimensions(new DataView(await file.slice(0, 256 * 1024).arrayBuffer()));
  }
  if (!dimensions || Math.max(...dimensions) <= maxDimension) return {};
  // Let the browser calculate the other side to preserve the oriented aspect ratio.
  return dimensions[0] >= dimensions[1] ? { resizeWidth: maxDimension } : { resizeHeight: maxDimension };
}

async function openPreviewImage(file, cancelled) {
  if (typeof createImageBitmap === 'function') {
    try {
      const resize = await bitmapResizeOptions(file).catch(() => ({}));
      if (cancelled()) return null;
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image', ...resize });
      return { image: bitmap, release: () => bitmap.close() };
    } catch { /* Older browsers and some formats require the image element. */ }
  }
  if (cancelled()) return null;
  const image = new Image();
  const url = URL.createObjectURL(file);
  const release = () => {
    image.removeAttribute('src');
    URL.revokeObjectURL(url);
  };
  try {
    image.decoding = 'async';
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = reject;
      image.src = url;
    });
    image.onload = image.onerror = null;
    return { image, release };
  } catch (error) {
    release();
    throw error;
  }
}

async function makeThumbnail(file, cancelled) {
  const source = await openPreviewImage(file, cancelled);
  if (!source) return null;
  const { image, release } = source;
  const canvas = document.createElement('canvas');
  try {
    if (cancelled()) return null;
    const width = image.naturalWidth ?? image.width;
    const height = image.naturalHeight ?? image.height;
    const scale = Math.min(1, maxDimension / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  } finally { release(); }
  return new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.82));
}

async function decodeNext() {
  if (decoding || !pending.size) return;
  const [job] = pending;
  pending.delete(job);
  decoding = true;
  try {
    const blob = await makeThumbnail(job.file, () => job.cancelled).catch(() => null);
    if (!job.cancelled) job.done(blob);
  } finally {
    decoding = false;
    void decodeNext();
  }
}

export default function useStagedPhotoThumbnail(ref, file) {
  const { nearViewport } = useAlbumThumbnailVisibility(ref, { trackExit: true });
  const [preview, setPreview] = React.useState(null);
  const [attempt, setAttempt] = React.useState(0);
  const output = React.useRef(null);
  const gif = Boolean(file && (file.type === 'image/gif' || /\.gif$/i.test(file.name)));
  React.useEffect(() => () => {
    if (output.current?.url) URL.revokeObjectURL(output.current.url);
    output.current = null;
  }, [file]);
  React.useEffect(() => {
    if (!file || !nearViewport || output.current?.file === file) return undefined;
    const done = blob => {
      let url = '';
      try { if (blob) url = URL.createObjectURL(blob); } catch { /* Upload still uses the original. */ }
      output.current = { file, url };
      setPreview(output.current);
    };
    if (gif) {
      // Canvas snapshots flatten GIFs. Keep the animated source attached only while near the viewport.
      done(file);
      return () => {
        const result = output.current;
        if (result?.file === file && result.url) {
          URL.revokeObjectURL(result.url);
          output.current = null;
        }
      };
    }
    const job = { file, cancelled: false, done };
    pending.add(job);
    void decodeNext();
    return () => { job.cancelled = true; pending.delete(job); };
  }, [file, gif, nearViewport, attempt]);

  const result = file && preview?.file === file ? preview : null;
  return {
    url: gif && !nearViewport ? undefined : result?.url,
    failed: Boolean(result && !result.url),
    retry() {
      if (!result || result.url || result !== output.current) return;
      output.current = null;
      setPreview(null);
      setAttempt(value => value + 1);
    },
    onError() {
      if (!result?.url || result !== output.current) return;
      URL.revokeObjectURL(result.url);
      output.current = { file, url: '' };
      setPreview(output.current);
    },
  };
}
