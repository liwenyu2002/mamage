import React from 'react';
import useAlbumThumbnailVisibility from './useAlbumThumbnailVisibility';

const maxDimension = 384;
const pending = new Set();
let decoding = false;

async function openPreviewImage(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { image: bitmap, release: () => bitmap.close() };
    } catch { /* Older browsers and some formats require the image element. */ }
  }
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
  const { image, release } = await openPreviewImage(file);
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
  const output = React.useRef(null);
  React.useEffect(() => () => {
    if (output.current?.url) URL.revokeObjectURL(output.current.url);
    output.current = null;
  }, [file]);
  React.useEffect(() => {
    if (!file || !nearViewport || output.current?.file === file) return undefined;
    const job = { file, cancelled: false, done(blob) {
      let url = '';
      try { if (blob) url = URL.createObjectURL(blob); } catch { /* Upload still uses the original. */ }
      output.current = { file, url };
      setPreview(output.current);
    } };
    pending.add(job);
    void decodeNext();
    return () => { job.cancelled = true; pending.delete(job); };
  }, [file, nearViewport]);

  const result = file && preview?.file === file ? preview : null;
  return {
    url: result?.url,
    failed: Boolean(result && !result.url),
    onError() {
      if (!result?.url || result !== output.current) return;
      URL.revokeObjectURL(result.url);
      output.current = { file, url: '' };
      setPreview(output.current);
    },
  };
}
