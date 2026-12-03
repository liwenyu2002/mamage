export const slotPhotoSource = photo => photo.selectionKey || String(photo.id);

export function indexLayoutPhotos(photos, origin) {
  const ids = new Set(), urls = new Set();
  function imageAddress(value) {
    if (!value || typeof value !== 'string' || value.startsWith('data:')) return null;
    try {
      const url = new URL(value, origin);
      if (url.origin === origin && url.pathname.startsWith('/api/image/uploads/')) {
        url.searchParams.delete('ma');
      }
      return url.href;
    } catch { return null; }
  }
  for (const photo of photos) {
    if (!photo.url) continue;
    if (photo.photoId) ids.add(String(photo.photoId));
    for (const value of [photo.url, photo.originalUrl]) {
      const address = imageAddress(value);
      if (address) urls.add(address);
    }
  }
  return photo => ids.has(String(photo.id)) || [photo.url, photo.thumbUrl].some(url => urls.has(imageAddress(url)));
}

// Try ranked candidates first. Move an automatic choice only when that frees a photo for another slot.
export function selectSlotPhotos(slots, byQuery, previous, usedSources) {
  const reserved = new Set(usedSources);
  for (const row of Object.values(previous)) {
    const selected = !row.skipped && row.items.find(photo => photo.id === row.selectedId);
    if (selected) reserved.add(slotPhotoSource(selected));
  }

  const owner = new Map();
  const picks = new Map();
  function assign(slot, visited) {
    const items = byQuery.get(slot.semantic).items;
    const take = photo => {
      owner.set(slotPhotoSource(photo), slot);
      picks.set(slot.uid, photo.id);
      return true;
    };
    for (const photo of items) {
      const key = slotPhotoSource(photo);
      if (!reserved.has(key) && !owner.has(key)) return take(photo);
    }
    for (const photo of items) {
      const key = slotPhotoSource(photo);
      if (reserved.has(key) || visited.has(key)) continue;
      visited.add(key);
      if (assign(owner.get(key), visited)) return take(photo);
    }
    return false;
  }
  for (const slot of slots) assign(slot, new Set());
  return picks;
}
