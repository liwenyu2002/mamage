const sourceKey = photo => photo.selectionKey || String(photo.id);

// Try ranked candidates first. Move an automatic choice only when that frees a photo for another slot.
export function selectSlotPhotos(slots, byQuery, previous) {
  const reserved = new Set();
  for (const row of Object.values(previous)) {
    const selected = !row.skipped && row.items.find(photo => photo.id === row.selectedId);
    if (selected) reserved.add(sourceKey(selected));
  }

  const owner = new Map();
  const picks = new Map();
  function assign(slot, visited) {
    const items = byQuery.get(slot.semantic).items;
    const take = photo => {
      owner.set(sourceKey(photo), slot);
      picks.set(slot.uid, photo.id);
      return true;
    };
    for (const photo of items) {
      const key = sourceKey(photo);
      if (!reserved.has(key) && !owner.has(key)) return take(photo);
    }
    for (const photo of items) {
      const key = sourceKey(photo);
      if (reserved.has(key) || visited.has(key)) continue;
      visited.add(key);
      if (assign(owner.get(key), visited)) return take(photo);
    }
    return false;
  }
  for (const slot of slots) assign(slot, new Set());
  return picks;
}
