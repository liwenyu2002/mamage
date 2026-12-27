import { localVideoSelection } from '../../../server/lib/editor_shared/videoCut.mjs';

// Only a complete digest proves identity. Larger files go through explicit reconnection.
const MAX_IDENTITY_BYTES = 8 * 1024 * 1024;

function localSelection(file, fileModifiedAt) {
  // Only an actual selection has an in-memory lifetime. Do not retain its bytes or URL.
  return typeof Blob !== 'undefined' && file instanceof Blob
    ? { fileModifiedAt, [localVideoSelection]: {} } : { fileModifiedAt };
}

export async function videoSourceIdentity(file) {
  const fileModifiedAt = Number(file.lastModified) || 0;
  if (file.size <= 0 || file.size > MAX_IDENTITY_BYTES || !globalThis.crypto?.subtle) return localSelection(file, fileModifiedAt);
  try {
    const bytes = await file.arrayBuffer();
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return { fileModifiedAt, fileFingerprint: 'sha256:' + hex };
  } catch {
    return localSelection(file, fileModifiedAt);
  }
}

export function canReconnectVideoSource(source) {
  return !source.assetId && !source.productionPhotoId && !source.pendingUploadSession &&
    (source.offline || source.uploadPhase === 'failed');
}
