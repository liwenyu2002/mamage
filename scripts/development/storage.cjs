const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

function localStorage(profile, storage) {
  function file(key, write = false) {
    const normalized = storage.normalizeKey(key);
    const article = /^private\/activity-articles\/[0-9a-f]{64}\.webp$/.test(normalized);
    if (!storage.isSafeKey(normalized) || (!article && !/^uploads\//.test(normalized)) ||
        normalized.split('/').some(s => !s || s === '.' || s === '..')) throw Error('Invalid local key');
    const match = /^uploads\/units\/1\/snapshot\/(\d+)\.jpg$/.exec(normalized);
    if (match) {
      if (write) throw Error('Read-only snapshot');
      return path.join(profile.snapshot, 'media', match[1] + '.jpg');
    }
    return path.join(profile.overlay, 'objects', normalized);
  }
  async function headObject(key) {
    const stat = await fs.promises.stat(file(key));
    return { ContentLength: stat.size, LastModified: stat.mtime, ETag: '"' + stat.mtimeMs + '-' + stat.size + '"' };
  }
  async function getObject(key, { signal, range } = {}) {
    const meta = await headObject(key);
    // The client can disconnect during stat. Reject the request before a
    // pre-aborted stream can emit an error without a consumer attached.
    signal?.throwIfAborted();
    let start, end;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      const n = meta.ContentLength;
      if (!match) throw Object.assign(Error('Invalid range'), { name: 'InvalidRange' });
      start = match[1] ? Number(match[1]) : Math.max(0, n - Number(match[2]));
      end = match[1] && match[2] ? Math.min(Number(match[2]), n - 1) : n - 1;
      if (start > end) throw Object.assign(Error('Invalid range'), { name: 'InvalidRange' });
      meta.ContentRange = `bytes ${start}-${end}/${n}`;
      meta.ContentLength = end - start + 1;
      meta.$metadata = { httpStatusCode: 206 };
    }
    return { ...meta, Body: fs.createReadStream(file(key), { signal, start, end }) };
  }
  async function uploadStream(key, stream) {
    const dest = file(key, true);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await pipeline(stream, fs.createWriteStream(dest));
    return { key, url: storage.objectUrlForKey(key), data: await headObject(key) };
  }
  async function deleteObjects(keys) {
    const results = { deleted: [], errors: [], skipped: [] };
    for (const key of keys) {
      if (file(key).startsWith(profile.snapshot + path.sep)) {
        results.skipped.push(key);
        continue;
      }
      await fs.promises.rm(file(key, true), { force: true });
      results.deleted.push(key);
    }
    return results;
  }
  return {
    isConfigured: () => true, headObject, getObject, deleteObjects, uploadStream,
    uploadFile: (key, src) => uploadStream(key, fs.createReadStream(src)),
    uploadBuffer: (key, bytes) => uploadStream(key, [bytes]),
  };
}
module.exports = { localStorage };
