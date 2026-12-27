export const photoPage = photoId => ({ kind: 'photo', photoId });

// The picker owns standalone images only. Keep the anchors of unrelated cards,
// including when a previously chosen photo is removed before a cover.
export function pickXhsPhotos(pages, selectedIds) {
  const selected = new Set(selectedIds);
  const old = new Set(pages.filter(p => p.kind === 'photo').map(p => p.photoId));
  const kept = selectedIds.filter(id => old.has(id));
  let index = 0;
  const next = [];
  for (const page of pages) {
    if (page.kind !== 'photo') next.push(page);
    else if (selected.has(page.photoId)) next.push(photoPage(kept[index++]));
  }
  for (const id of selectedIds) if (!old.has(id)) next.push(photoPage(id));
  return next;
}

// Explicit missing-photo recovery may discard unresolvable photos, never
// the authored text or the local artwork on other slides.
export function repairXhsPages(pages, missingIds) {
  const missing = new Set(missingIds.map(Number));
  const next = [];
  for (const page of pages) {
    if (page.kind === 'photo' && missing.has(page.photoId)) continue;
    if (page.kind === 'card' && page.photoIds.some(id => missing.has(id))) {
      const photoIds = page.photoIds.filter(id => !missing.has(id));
      if (photoIds.length || page.title.trim() || page.body.trim()) next.push({ ...page, photoIds });
    } else next.push(page);
  }
  return next;
}
