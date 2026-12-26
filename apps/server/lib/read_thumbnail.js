async function readThumbnail(photo, signal, storage = require('./cos_storage')) {
  signal.throwIfAborted();
  const key = storage.keyFromUrlOrPath(photo.thumbUrl || photo.photoUrl);
  if (!storage.isConfigured() || !key || !storage.isSafeKey(key)) throw Error('VISUAL_SOURCE_UNAVAILABLE');
  const source = await storage.getObject(key, { signal });
  const abort = () => source.Body?.destroy?.();
  signal.addEventListener('abort', abort, { once: true });
  const limit = 8 * 1024 * 1024;
  let bytes = 0; const chunks = [];
  try {
    signal.throwIfAborted();
    if (Number(source.ContentLength) > limit) throw Error('VISUAL_SOURCE_TOO_LARGE');
    for await (const chunk of source.Body) {
      signal.throwIfAborted(); bytes += chunk.length;
      if (bytes > limit) throw Error('VISUAL_SOURCE_TOO_LARGE');
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks, bytes);
  } finally {
    signal.removeEventListener('abort', abort);
    abort();
  }
}

module.exports = { readThumbnail };
