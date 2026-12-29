const { Readable } = require('node:stream');

function isMediaErrorDocument(contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  return !type.startsWith('image/') && /(?:\/html|[+/]json|[+/]xml)$/.test(type);
}

// A rejected object has no reader to handle errors from asynchronous teardown.
function discardMediaBody(body) {
  const ignore = () => {};
  body.once('error', ignore);
  body.once('close', () => body.off('error', ignore));
  body.destroy();
}

function boundedMediaStream(body, { length, maxBytes, idleTimeoutMs, signal, verifyFinalChunk = false }) {
  if (signal?.aborted || (length != null && Number(length) > maxBytes)) {
    discardMediaBody(body);
    signal?.throwIfAborted();
    throw new Error('MEDIA_TOO_LARGE');
  }
  let cancelRead;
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
          // The upstream may cancel synchronously from its first read.
          const interrupted = new Promise((resolve, reject) => {
            cancelRead = resolve;
            deadline = setTimeout(() => reject(new Error('MEDIA_READ_TIMEOUT')), idleTimeoutMs);
            deadline.unref?.();
          });
          next = await Promise.race([iterator.next(), interrupted]);
        } finally {
          clearTimeout(deadline);
          cancelRead = undefined;
        }
        if (result.destroyed) return;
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

  // An async generator queues return() behind its pending next(). Wake that
  // read first, even when the upstream never completes its own destroy().
  const reader = chunks();
  const result = Readable.from({
    [Symbol.asyncIterator]() { return this; },
    next: () => reader.next(),
    return() {
      cancelRead?.();
      return reader.return();
    },
  }, { objectMode: false, signal });
  const stopBody = () => body.destroy();
  const fail = error => result.destroy(error);
  body.once('error', fail);
  signal?.addEventListener('abort', stopBody, { once: true });
  result.once('close', () => {
    signal?.removeEventListener('abort', stopBody);
    body.off('error', fail);
    if (!body.closed) discardMediaBody(body);
  });
  return result;
}

module.exports = { boundedMediaStream, discardMediaBody, isMediaErrorDocument };
