import { readXhsLocalImage } from './xhsLocalImages';

// Only mounted consumers keep the small, encoded previews alive. Each <img>
// owns its URL, so leaving the main page releases its decoded surface even
// while the strip still needs the thumbnail.
const previews = new Map();
let busy = false;

function scale(source, edge) {
  const ratio = Math.min(1, edge / Math.max(source.width, source.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(source.width * ratio));
  canvas.height = Math.max(1, Math.round(source.height * ratio));
  canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function encode(canvas) {
  try {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.92));
    if (!blob) throw new Error('无法生成本机图片预览');
    return blob;
  } finally {
    canvas.width = canvas.height = 0;
  }
}

async function resize(entry) {
  const blob = await readXhsLocalImage(entry.page, entry.scope);
  if (!entry.users) return;
  const bitmap = await createImageBitmap(blob);
  let main;
  try {
    if (!entry.users) return;
    main = scale(bitmap, 960);
  } finally {
    bitmap.close();
  }
  if (Math.max(main.width, main.height) <= 192) {
    const small = await encode(main);
    return [small, small];
  }
  const thumb = scale(main, 192);
  return Promise.all([encode(main), encode(thumb)]);
}

// Serialize original reads and decodes. A newly selected page goes ahead
// of queued thumbnails, and unmounted pages disappear from the queue.
async function drain() {
  if (busy) return;
  busy = true;
  try {
    while (true) {
      let next;
      for (const entry of previews.values()) {
        if (!entry.pending) continue;
        if (!next || entry.main) next = entry;
        if (entry.main) break;
      }
      if (!next) return;
      const { resolve, reject } = next.pending;
      next.pending = null;
      try { resolve(await resize(next)); }
      catch (error) {
        next.ready = null;
        reject(error);
      }
    }
  } finally {
    busy = false;
  }
}

export function acquireXhsPreview(key, page, scope, thumb) {
  let entry = previews.get(key);
  if (!entry) {
    entry = { page, scope, users: 0, main: 0 };
    previews.set(key, entry);
  }
  if (!entry.ready) {
    entry.ready = new Promise((resolve, reject) => { entry.pending = { resolve, reject }; });
  }
  const { ready } = entry;
  entry.users++;
  if (!thumb) entry.main++;
  queueMicrotask(drain);
  return {
    ready: ready.then(pair => pair?.[thumb ? 1 : 0]),
    invalidate() {
      // A late <img> error must not discard a newer retry shared with the strip.
      if (entry.ready === ready) entry.ready = null;
    },
    release() {
      if (!thumb) entry.main--;
      entry.users--;
      if (!entry.users) previews.delete(key);
    },
  };
}
