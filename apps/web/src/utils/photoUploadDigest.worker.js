import sha256 from 'hash.js/lib/hash/sha/256.js';

const chunkBytes = 256 * 1024;

self.onmessage = async ({ data: payload }) => {
  try {
    const digest = sha256();
    for (let offset = 0; offset < payload.size; offset += chunkBytes) {
      const bytes = await payload.slice(offset, offset + chunkBytes).arrayBuffer();
      digest.update(new Uint8Array(bytes));
    }
    self.postMessage(digest.digest('hex'));
  } catch {
    self.postMessage('');
  }
};
