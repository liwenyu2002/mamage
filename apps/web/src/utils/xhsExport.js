import { drawXhsCard } from './xhsCardCanvas.js';

// The strip is at most 924 × 1180. Leave room for a cover crop even
// on 16:9 photos, but bound the working surface for panoramas too.
function keepPhoto(images, source) {
  const width = source.naturalWidth ?? source.width;
  const height = source.naturalHeight ?? source.height;
  const scale = Math.min(1, 1200 / Math.min(width, height), 2160 / Math.max(width, height));
  if (scale < 1 || !source.close) {
    const tile = document.createElement('canvas');
    images.push(tile);
    // Choose the layout before downsampling introduces rounding at half
    // pixels. Fractional content bounds below are for the actual crop.
    tile.originalSize = { width, height };
    tile.naturalWidth = width * scale;
    tile.naturalHeight = height * scale;
    tile.width = Math.ceil(tile.naturalWidth);
    tile.height = Math.ceil(tile.naturalHeight);
    const ctx = tile.getContext('2d');
    if (!ctx) throw new Error('无法创建画布');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, tile.naturalWidth, tile.naturalHeight);
  } else {
    images.push(source); // Small bitmaps need no extra copy.
  }
}

async function decodePhoto(blob, images, signal, cancelled) {
  if (typeof createImageBitmap === 'function') {
    let bitmap;
    try {
      bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    } catch (error) {
      // Older engines may reject the orientation option or the codec.
      if (signal.aborted || typeof Image === 'undefined') throw error;
    }
    if (bitmap) {
      try {
        if (!signal.aborted) keepPhoto(images, bitmap);
      } finally {
        // Native decoding may finish after the page was cancelled.
        if (!images.includes(bitmap)) bitmap.close();
      }
      return;
    }
  }

  const image = new Image();
  const url = URL.createObjectURL(blob);
  try {
    image.decoding = 'async';
    image.src = url;
    await Promise.race([image.decode(), cancelled]);
    if (!signal.aborted) keepPhoto(images, image);
  } finally {
    image.removeAttribute('src');
    URL.revokeObjectURL(url);
  }
}

function releasePhotos(images) {
  for (const image of images) {
    if (image.close) image.close();
    else image.width = image.height = 0;
  }
  images.length = 0;
}

export async function renderXhsPage(card, photos, index, total, signal, check) {
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = 1440;
  const images = [];
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    for (const id of card.photoIds) {
      check();
      await Promise.race([decodePhoto(photos.get(id).blob, images, signal, cancelled), cancelled]);
    }
    check();
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建画布');
    const { overflow } = drawXhsCard(ctx, card, images, { index, total });
    releasePhotos(images);
    if (overflow) throw new Error('文字放不下，请拆分或精简后再打包');
    check();
    const png = await Promise.race([new Promise(resolve => canvas.toBlob(resolve, 'image/png')), cancelled]);
    if (!png) throw new Error('无法生成设计图');
    return png;
  } finally {
    signal.removeEventListener('abort', abort);
    releasePhotos(images);
    canvas.width = canvas.height = 0;
  }
}
