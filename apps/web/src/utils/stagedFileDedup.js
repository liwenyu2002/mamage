import { getMediaKind } from '../../../server/lib/editor_shared/mediaKind.mjs';
import { photoRecoveryFingerprint } from '../services/photoUploadRecovery.js';

const chunkSize = 256 * 1024;
const maxIndexedFileSize = 8 * 1024 * 1024;

function readChunk(file, start, end) {
  const chunk = file.slice(start, end);
  if (typeof chunk.arrayBuffer === 'function') return chunk.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reader.onabort = () => reject(reader.error);
    reader.readAsArrayBuffer(chunk);
  });
}

function* comparisonOffsets(size) {
  if (!size) return;
  yield 0;
  const last = Math.floor((size - 1) / chunkSize) * chunkSize;
  if (!last) return;
  yield last;
  for (let offset = chunkSize; offset < last; offset += chunkSize) yield offset;
}

async function sameBytes(first, second, isCurrent) {
  try {
    for (const start of comparisonOffsets(first.size)) {
      if (!isCurrent()) return false;
      const end = Math.min(first.size, start + chunkSize);
      const [a, b] = await Promise.all([readChunk(first, start, end), readChunk(second, start, end)]);
      if (!isCurrent()) return false;
      const bytes = new Uint8Array(b);
      if (a.byteLength !== end - start || b.byteLength !== end - start ||
        new Uint8Array(a).some((value, index) => value !== bytes[index])) return false;
    }
    return isCurrent();
  } catch { return false; }
}

export async function isDuplicateStagedFile(file, candidates, isCurrent) {
  if (!isCurrent()) return false;
  if (candidates.includes(file)) return true;
  const comparable = candidates.filter(candidate => candidate.size === file.size);
  const useFingerprint = comparable.length > 1 && file.size <= maxIndexedFileSize &&
    getMediaKind({ type: file.type, url: file.name }) !== 'video';
  const fingerprint = useFingerprint ? await photoRecoveryFingerprint(file, isCurrent) : '';
  for (const candidate of comparable) {
    if (!isCurrent()) return false;
    const other = fingerprint && await photoRecoveryFingerprint(candidate, isCurrent);
    if (!isCurrent()) return false;
    if (fingerprint && other && fingerprint !== other) continue;
    // A differing chunk can reject a candidate, but only every byte can prove equality.
    if (await sameBytes(file, candidate, isCurrent)) return true;
  }
  return false;
}
