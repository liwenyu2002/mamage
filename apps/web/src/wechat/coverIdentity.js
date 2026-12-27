import { parseRecordId } from '../utils/recordId';

export function coverIdentity(src, storedId) {
  if (!src?.trim()) return { id: null, conflict: false };
  const ids = new URLSearchParams(src.split('#', 2)[1]).getAll('mamage-photo');
  const marker = ids.length === 1 ? parseRecordId(ids[0]) : null;
  const explicit = typeof storedId === 'string' ? parseRecordId(storedId) : null;
  const conflict = (ids.length > 0 && !marker) || Boolean(explicit && marker && explicit !== marker);
  return { id: conflict ? null : explicit || marker, conflict };
}

export function setCoverSlot(meta, field, src, photoId) {
  const key = `${field}PhotoId`;
  const next = { ...meta, [field]: src };
  delete next[key];
  const id = parseRecordId(photoId);
  if (src.trim() && id) next[key] = String(id);
  return next;
}

function renditionKey(src, origin) {
  try {
    const url = new URL(src, origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const hash = url.hash.slice(1).split('&').filter(part => !part.startsWith('mamage-photo=')).join('&');
    if (url.origin === origin && url.pathname.startsWith('/api/image/') &&
        url.searchParams.getAll('ma').length === 1 && url.searchParams.get('ma')) {
      url.searchParams.delete('ma');
    }
    url.hash = hash;
    return url.href.replace(/\(/g, '%28').replace(/\)/g, '%29');
  } catch { return null; }
}

export function sameCoverRendition(a, b, origin = globalThis.location?.origin || 'https://local.invalid') {
  if (!a || !b) return false;
  const first = renditionKey(a, origin);
  return Boolean(first && first === renditionKey(b, origin));
}
