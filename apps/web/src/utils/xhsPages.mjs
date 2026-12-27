const positive = value => Number.isSafeInteger(value) && value > 0;
const validKey = id => typeof id === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(id);
const bounded = (text, limit) => typeof text === 'string' && text.length <= limit;

// Reordering or deleting the preceding card can leave a valid but inactive link.
function validXhsContinuation({ id, continuationOf }) {
  return validKey(continuationOf) && continuationOf !== id;
}

export function followsXhsCard(previous, page) {
  return previous?.kind === 'card' && page?.kind === 'card' && page.continuationOf === previous.id &&
    validXhsContinuation(page) && typeof page.title === 'string' && !page.title.trim() &&
    Array.isArray(page.photoIds) && !page.photoIds.length;
}

export function xhsPageKey(page) {
  return page.kind === 'photo' ? page.photoId : `${page.kind}:${page.id}`;
}

// Keep the immutable array shared across copy edits. A bad page invalidates
// the whole sequence: dropping just that page could silently change the cover.
export function normalizeXhsPages(pages) {
  if (!Array.isArray(pages) || pages.length > 30) return null;
  const keys = new Set();
  let length = 0;
  for (const page of pages) {
    if (!page || typeof page !== 'object' || Array.isArray(page)) return null;
    const fields = Object.keys(page).length;
    if (page.kind === 'photo') {
      if (fields !== 2 || !positive(page.photoId)) return null;
    } else if (page.kind === 'card') {
      const { id, theme, title, body, photoIds } = page;
      const linked = Object.hasOwn(page, 'continuationOf');
      if (fields !== (linked ? 7 : 6) || (linked && !validXhsContinuation(page)) ||
          !validKey(id) || !['paper', 'blue', 'ink'].includes(theme) ||
          !bounded(title, 80) || !bounded(body, 20000) || !Array.isArray(photoIds) || photoIds.length > 3 ||
          (!photoIds.length && !title.trim() && !body.trim())) return null;
      for (const id of photoIds) if (!positive(id)) return null;
      length += title.length + body.length;
      if (length > 60000) return null;
    } else if (page.kind === 'local') {
      if (fields !== 5 || !validKey(page.id) || !bounded(page.name, 255) || !positive(page.size) ||
          !['image/jpeg', 'image/png', 'image/webp'].includes(page.mime)) return null;
    } else return null;
    const key = xhsPageKey(page);
    if (keys.has(key)) return null;
    keys.add(key);
  }
  return pages;
}

export function xhsPhotoIds(pages) {
  const ids = new Set();
  for (const page of pages || []) {
    if (page.kind === 'photo') ids.add(page.photoId);
    if (page.kind === 'card') for (const id of page.photoIds) ids.add(id);
  }
  return [...ids];
}
