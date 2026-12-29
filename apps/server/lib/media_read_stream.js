const { Readable } = require('node:stream');

function isMediaErrorDocument(contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  return !type.startsWith('image/') && /(?:\/html|[+/]json|[+/]xml)$/.test(type);
}

function boundedMediaStream(body, { length, maxBytes, idleTimeoutMs, signal, verifyFinalChunk = false }) {
  if (signal?.aborted || (length != null && Number(length) > maxBytes)) {
    body.destroy();
    signal?.throwIfAborted();
    throw new Error('MEDIA_TOO_LARGE');
  }
  async function* chunks() {
    const iterator = body[Symbol.asyncIterator]();
    let received = 0;
    let finalChunk;
    try {
      for (;;) {
        let deadline;
        let next;
        try {
          // Start the clock only when the consumer asks the upstream for more bytes.
          next = await Promise.race([iterator.next(), new Promise((_, reject) => {
            deadline = setTimeout(() => reject(new Error('MEDIA_READ_TIMEOUT')), idleTimeoutMs);
            deadline.unref?.();
          })]);
        } finally { clearTimeout(deadline); }
        if (next.done) break;
        const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
        if (!chunk.length) continue;
        received += chunk.length;
        if (received > maxBytes || (verifyFinalChunk && length != null && received > Number(length))) throw new Error('MEDIA_TOO_LARGE');
        // A Content-Length reader considers the response complete on receipt
        // of the last byte, even if the next read fails. Verify EOF first.
        if (verifyFinalChunk && length != null && received === Number(length)) finalChunk = chunk;
        else yield chunk;
      }
      if (length != null && received !== Number(length)) throw new Error('MEDIA_INCOMPLETE');
      if (finalChunk) yield finalChunk;
    } finally { body.destroy(); }
  }

  const result = Readable.from(chunks(), { objectMode: false, signal });
  const stopBody = () => body.destroy();
  const fail = error => result.destroy(error);
  body.once('error', fail);
  signal?.addEventListener('abort', stopBody, { once: true });
  result.once('close', () => {
    signal?.removeEventListener('abort', stopBody);
    body.off('error', fail);
    stopBody();
  });
  return result;
}

module.exports = { boundedMediaStream, isMediaErrorDocument };
