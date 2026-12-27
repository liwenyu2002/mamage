import { hasAsciiControl } from './asciiControl.js';
import { parseRecordId } from './recordId.js';

export const ORIGINAL_FETCH = { mode: 'same-origin', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' };
export const PHOTO_SOURCE_BATCH = 30;

export function photoAddress(value) {
  if (typeof value !== 'string' || !value || hasAsciiControl(value) || /[\s\\]/.test(value)) return null;
  try {
    const url = new URL(value, window.location.origin);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch { return null; }
}

export function photoPlacementId(url) {
  const ids = new URLSearchParams(url.hash.slice(1)).getAll('mamage-photo');
  return ids.length === 1 ? parseRecordId(ids[0]) : null;
}

function managed(url) {
  return !!url && url.origin === window.location.origin && url.pathname.startsWith('/api/image/')
    && url.pathname !== '/api/image/' && url.searchParams.getAll('ma').length === 1 && Boolean(url.searchParams.get('ma'));
}

export function isGalleryImageAddress(url) {
  return !!url && url.origin === window.location.origin &&
    (url.pathname.startsWith('/api/image/') || url.pathname.startsWith('/uploads/'));
}

function withoutPlacement(hash) {
  return hash.split('&').filter(part => !part.startsWith('mamage-photo=')).join('&');
}

export function withGalleryPhotoId(value, id) {
  const url = photoAddress(value);
  if (!managed(url) || !parseRecordId(id) || photoPlacementId(url) === Number(id)) return value;
  const [address, hash = ''] = value.split('#', 2);
  const fragment = withoutPlacement(hash);
  return address + '#' + (fragment ? fragment + '&' : '') + 'mamage-photo=' + id;
}

// A renewed signature identifies the same pixels only at the same rendition address.
export function galleryRenditionKey(value) {
  const url = photoAddress(value);
  if (!managed(url)) return null;
  url.searchParams.delete('ma');
  const fragment = withoutPlacement(url.hash.slice(1));
  const pathname = url.pathname.replace(/\(/g, '%28').replace(/\)/g, '%29');
  return pathname + url.search + (fragment ? '#' + fragment : '');
}

// A cropped, embedded or external rendition must keep its own pixels even
// when the editor also knows which gallery item it was derived from.
export function galleryOriginalId(value, explicitId) {
  if (!value && explicitId) return parseRecordId(explicitId);
  const url = photoAddress(value);
  if (!managed(url)) return null;
  return explicitId ? parseRecordId(explicitId) : photoPlacementId(url);
}

// The proxy signs a storage key. With no original flag it resolves that key
// to the gallery's saved edit at read time. Only carry the editor's variant,
// never the placement's stale signature, thumbnail path or arbitrary options.
export function galleryDeliveryVariant(placement) {
  const current = photoAddress(placement);
  return managed(current) && current.searchParams.get('original') !== '1' ? 'display' : 'original';
}

export function galleryDeliveryUrl(freshOriginal, placement) {
  if (!freshOriginal) return null;
  if (galleryDeliveryVariant(placement) === 'original') return freshOriginal;
  const displayed = new URL(freshOriginal, window.location.origin);
  displayed.searchParams.delete('original');
  return displayed.pathname + displayed.search;
}

// Validate the whole ordered manifest before accepting any response URL.
// A Word export can keep a placeholder. A ZIP requires all entries.
export async function requestOriginalBatch(ids, headers, signal, sizes) {
  const response = await fetch('/api/photos/delivery-sources', {
    ...ORIGINAL_FETCH, method: 'POST', credentials: 'same-origin', headers, signal,
    body: JSON.stringify({ photoIds: ids, ...(sizes && { includeSizes: true }) }),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw Object.assign(new Error(`无法获取照片（HTTP ${response.status}）`), { code: result?.error });
  }
  const { items } = await response.json();
  if (!Array.isArray(items) || items.length !== ids.length ||
      items.some((item, i) => parseRecordId(item?.id) !== ids[i])) throw new Error('服务未返回完整的照片清单');
  return items.map(item => {
    if (sizes) sizes.set(Number(item.id), { original: item.originalBytes, display: item.displayBytes });
    const url = photoAddress(item.url);
    if (!managed(url) || url.hash || url.searchParams.getAll('original').length !== 1 ||
        url.searchParams.get('original') !== '1') return null;
    return url.pathname + url.search;
  });
}
