export const ALBUM_TRANSFER_LIMIT = 100;

export function albumTransferBatch(photoIds, start = 0) {
  return photoIds.slice(start, start + ALBUM_TRANSFER_LIMIT);
}
