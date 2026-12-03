const fs = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const { boundedMediaStream, isMediaErrorDocument } = require('./media_read_stream');

function openHttpSource(url, signal, timeoutMs) {
  const client = url.startsWith('https:') ? https : http;
  return new Promise((resolve, reject) => {
    const request = client.get(url, { signal, headers: { 'Accept-Encoding': 'identity' } }, response => {
      clearTimeout(timer);
      if (response.statusCode !== 200 || isMediaErrorDocument(response.headers['content-type'])) {
        response.destroy();
        reject(new Error('ZIP_ENTRY_UNAVAILABLE'));
        return;
      }
      resolve({ body: response, length: response.headers['content-length'] });
    });
    // The deadline covers opening the file. After headers, the archive consumer sets the pace.
    const timer = setTimeout(() => request.destroy(new Error('ZIP_ENTRY_TIMEOUT')), timeoutMs);
    request.once('error', error => { clearTimeout(timer); reject(error); });
  });
}

async function openLocalFile(file) {
  if (!file) return null;
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const stat = await handle.stat();
    if (stat.isFile()) return { body: handle.createReadStream(), length: stat.size };
  } catch (error) {
    await handle?.close();
    if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
    return null;
  }
  await handle?.close();
  return null;
}

function createZipMediaReader({ storage, localPath, internalUrl, timeoutMs, idleTimeoutMs = 60000 }) {
  return async function openZipMedia(source, { maxBytes, signal }) {
    signal.throwIfAborted();
    let entry = await openLocalFile(localPath(source));
    if (!entry && storage.isConfigured()) {
      const key = storage.keyFromUrlOrPath(source);
      if (key) {
        let object;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try { object = await storage.getObject(key, { signal: AbortSignal.any([signal, controller.signal]) }); }
        catch { signal.throwIfAborted(); }
        finally { clearTimeout(timer); }
        if (object?.Body) {
          if (object.ContentRange || isMediaErrorDocument(object.ContentType)) {
            object.Body.destroy();
            throw new Error('ZIP_ENTRY_UNAVAILABLE');
          }
          entry = { body: object.Body, length: object.ContentLength };
        }
      }
    }
    if (!entry) {
      signal.throwIfAborted();
      const url = internalUrl(source);
      if (!/^https?:\/\//i.test(url || '')) throw new Error('ZIP_ENTRY_UNAVAILABLE');
      entry = await openHttpSource(url, signal, timeoutMs);
    }
    const { body, length } = entry;
    return boundedMediaStream(body, { length, maxBytes, idleTimeoutMs, signal });
  };
}

module.exports = { createZipMediaReader };
