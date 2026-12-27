import { requestOriginalBatch, galleryDeliveryUrl, galleryOriginalId, galleryRenditionKey, photoAddress } from '../utils/galleryOriginals';
import { readImageFile } from '../utils/imageFile';
import { assertCurrentSession, getToken, sessionHeaders, subscribeSessionChange, tabWorkspaceHeaders } from '../services/sessionToken';

const maxCoverBytes = 32 * 1024 * 1024;

export async function readCoverFile(src, headers, signal) {
  const controller = new AbortController();
  const token = getToken();
  const binding = tabWorkspaceHeaders(token);
  const abort = () => controller.abort();
  const unsubscribe = subscribeSessionChange(abort);
  const timer = setTimeout(() => controller.abort(new Error('封面读取超时，请重试')), 30000);
  const check = () => {
    if (controller.signal.aborted) throw controller.signal.reason;
    assertCurrentSession(token);
    if (binding !== tabWorkspaceHeaders(token)) throw new Error('工作空间已切换，请重新读取封面');
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    if (signal?.aborted) abort();
    check();
    let address = photoAddress(src);
    if (!address && (typeof src !== 'string' || (!/^data:image\//i.test(src) &&
      (!src.startsWith('blob:') || new URL(src).origin !== window.location.origin)))) {
      throw new Error('封面地址不可用，请重新选图');
    }
    const photoId = address && galleryOriginalId(src);
    if (photoId) {
      const [original] = await requestOriginalBatch([photoId], sessionHeaders(token, headers), controller.signal);
      check();
      const refreshed = galleryDeliveryUrl(original, src);
      // An edited gallery rendition may have its own path. Its existing signed
      // address can still serve that rendition after workspace access is checked.
      if (refreshed && galleryRenditionKey(refreshed) === galleryRenditionKey(src)) {
        address = photoAddress(refreshed);
      }
    }
    const external = address && address.origin !== window.location.origin;
    if (external && address.protocol !== 'https:') throw new Error('封面地址不可用，请重新选图');
    const file = await readImageFile(address?.href || src, {
      signal: controller.signal, maxBytes: maxCoverBytes, credentials: 'omit',
      redirect: 'error', referrerPolicy: 'no-referrer', ...(address && { mode: external ? 'cors' : 'same-origin' }),
    });
    check();
    return file;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    unsubscribe();
  }
}

export function coverFilename(title, square, format) {
  const name = Array.from(String(title || '')).slice(0, 60).join('')
    .replace(/[\/:*?"<>|\\]/g, '_').replace(/\p{Cc}/gu, '').trim();
  return `${name || '公众号'}-${square ? '小图封面' : '大图封面'}.${format}`;
}
