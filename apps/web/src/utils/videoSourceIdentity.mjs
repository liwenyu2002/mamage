// Only a complete digest proves identity. Larger files go through explicit reconnection.
const MAX_IDENTITY_BYTES = 8 * 1024 * 1024;

export async function videoSourceIdentity(file) {
  const fileModifiedAt = Number(file.lastModified) || 0;
  if (file.size <= 0 || file.size > MAX_IDENTITY_BYTES || !globalThis.crypto?.subtle) return { fileModifiedAt };
  try {
    const bytes = await file.arrayBuffer();
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return { fileModifiedAt, fileFingerprint: 'sha256:' + hex };
  } catch {
    return { fileModifiedAt };
  }
}

export function canReconnectVideoSource(source) {
  return !source.assetId && !source.productionPhotoId && !source.pendingUploadSession &&
    (source.offline || source.uploadPhase === 'failed');
}
