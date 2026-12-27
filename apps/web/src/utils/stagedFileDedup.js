import sha256 from 'hash.js/lib/hash/sha/256.js';

const chunkSize = 256 * 1024;
const maxNativeBuffer = 8 * 1024 * 1024;
const fingerprints = new WeakMap();

async function fingerprint(file, isCurrent) {
  if (fingerprints.has(file)) return fingerprints.get(file);
  try {
    let result;
    const subtle = globalThis.crypto?.subtle;
    if (file.size <= maxNativeBuffer && typeof subtle?.digest === 'function') {
      const bytes = await subtle.digest('SHA-256', await file.arrayBuffer());
      result = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
    } else {
      const digest = sha256();
      for (let offset = 0; offset < file.size; offset += chunkSize) {
        if (!isCurrent()) return undefined;
        const bytes = await file.slice(offset, offset + chunkSize).arrayBuffer();
        digest.update(new Uint8Array(bytes));
      }
      result = digest.digest('hex');
    }
    fingerprints.set(file, result);
    return result;
  } catch { return undefined; }
}

async function sameBytes(first, second, isCurrent) {
  try {
    for (let offset = 0; offset < first.size; offset += chunkSize) {
      if (!isCurrent()) return false;
      const end = offset + chunkSize;
      const [a, b] = await Promise.all([first.slice(offset, end).arrayBuffer(), second.slice(offset, end).arrayBuffer()]);
      const bytes = new Uint8Array(b);
      if (new Uint8Array(a).some((value, index) => value !== bytes[index])) return false;
    }
    return true;
  } catch { return false; }
}

export async function isDuplicateStagedFile(file, candidates, isCurrent) {
  if (candidates.includes(file)) return true;
  if (!candidates.length) return false;
  const key = await fingerprint(file, isCurrent);
  for (const candidate of candidates) {
    if (!isCurrent()) return false;
    const otherKey = await fingerprint(candidate, isCurrent);
    if (key && otherKey && key !== otherKey) continue;
    // Full fingerprints reject unequal files. Only exact bytes can suppress a selection.
    if (await sameBytes(file, candidate, isCurrent)) return true;
  }
  return false;
}
