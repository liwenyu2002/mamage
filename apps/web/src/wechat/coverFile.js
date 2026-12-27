import { requestOriginalBatch, galleryDeliveryUrl, galleryOriginalId, galleryRenditionKey, photoAddress } from '../utils/galleryOriginals';
import { readImageFile } from '../utils/imageFile';
import { assertCurrentSession, getToken, sessionHeaders, subscribeSessionChange, tabWorkspaceHeaders } from '../services/sessionToken';
import { loadRecoveryPhotos } from '../services/wechatRecoveryPhotosService';
import { isPlaceholderImage } from './imagePlaceholders';
import { coverIdentity } from './coverIdentity';

const maxCoverBytes = 32 * 1024 * 1024;

function decodeCover(url, signal) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    const finish = error => {
      signal.removeEventListener('abort', abort);
      image.onload = image.onerror = null;
      if (error) {
        image.removeAttribute('src');
        reject(error);
      } else resolve();
    };
    const abort = () => finish(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { abort(); return; }
    image.onload = () => finish(image.naturalWidth > 0 ? null : new Error('无法读取封面图片'));
    image.onerror = () => finish(new Error('无法读取封面图片'));
    image.src = url;
  });
}

// The renewed address and the decoded blob are for this read only. Drafts keep their existing cover reference.
export async function openCoverImage(value, headers, signal, storedId) {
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
    const src = typeof value === 'string' ? value.trim() : '';
    const identity = coverIdentity(src, storedId);
    if (identity.conflict) throw new Error('封面图库编号不一致，请重新选图');
    let address = photoAddress(src);
    if (isPlaceholderImage(src) || (!address && !/^data:image\//i.test(src) &&
      (!src.startsWith('blob:') || new URL(src).origin !== window.location.origin))) {
      throw new Error('封面地址不可用，请重新选图');
    }
    const photoId = address && galleryOriginalId(src, identity.id);
    if (photoId) {
      const [original] = await requestOriginalBatch([photoId], sessionHeaders(token, headers), controller.signal);
      check();
      const refreshed = galleryDeliveryUrl(original, src);
      const rendition = galleryRenditionKey(src);
      if (!original || !rendition) throw new Error('无法核对当前封面版本，请重新选图');
      if (galleryRenditionKey(refreshed) === rendition) address = photoAddress(refreshed);
      else {
        // The original manifest cannot renew a separately stored gallery edit or thumbnail.
        const [photo] = await loadRecoveryPhotos([photoId], controller.signal, sessionHeaders(token, headers));
        check();
        const match = [photo?.url, photo?.thumbUrl].find(candidate => galleryRenditionKey(candidate) === rendition);
        if (!match) throw new Error('无法核对当前封面版本，请重新选图');
        address = photoAddress(match);
      }
    }
    const external = address && address.origin !== window.location.origin;
    if (external && address.protocol !== 'https:') throw new Error('封面地址不可用，请重新选图');
    const file = await readImageFile(address?.href || src, {
      signal: controller.signal, maxBytes: maxCoverBytes, credentials: 'omit', cache: 'no-store',
      redirect: 'error', referrerPolicy: 'no-referrer', ...(address && { mode: external ? 'cors' : 'same-origin' }),
    });
    check();
    const url = URL.createObjectURL(file.blob);
    const release = () => URL.revokeObjectURL(url);
    try {
      await decodeCover(url, controller.signal);
      check();
      return { ...file, url, release };
    } catch (error) {
      release();
      throw error;
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    unsubscribe();
  }
}

export function coverFilename(title, square, format) {
  const name = Array.from(String(title || '')).slice(0, 60).join('')
    .replace(/[/:*?"<>|\\]/g, '_').replace(/\p{Cc}/gu, '').trim();
  return `${name || '公众号'}-${square ? '小图封面' : '大图封面'}.${format}`;
}
