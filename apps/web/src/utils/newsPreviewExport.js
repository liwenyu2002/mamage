import { renderNewsPreview } from '../services/newsMatrixService';
import { getToken, assertCurrentSession } from '../services/sessionToken';
import { readImageFile } from './imageFile';

function check(signal, token) {
  if (signal.aborted) throw new DOMException('已取消', 'AbortError');
  assertCurrentSession(token);
}

// Only the browser fallback needs an embedded bitmap. Reuse an image that is
// already decoded when possible. A third party never receives session headers.
async function inlinePhoto(image, signal) {
  const url = new URL(image.currentSrc || image.src, location.href);
  let objectUrl;
  const canvas = document.createElement('canvas');
  try {
    let source = image;
    if (url.origin !== location.origin && url.protocol !== 'data:' || !image.naturalWidth) {
      if (!['https:', 'http:', 'blob:', 'data:'].includes(url.protocol)) throw new Error();
      const { blob } = await readImageFile(url, { signal, credentials: 'same-origin', maxBytes: 32 * 1024 * 1024 });
      objectUrl = URL.createObjectURL(blob);
      source = new Image();
      source.src = objectUrl;
      await source.decode();
    }
    const scale = Math.min(1, 1800 / Math.max(source.naturalWidth, source.naturalHeight));
    canvas.width = Math.max(1, Math.round(source.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(source.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL('image/jpeg', 0.94);
    if (!data.startsWith('data:image/')) throw new Error();
    return data;
  } finally {
    canvas.width = canvas.height = 0;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

async function browserCapture(article, width, token, signal) {
  const { toBlob } = await import(/* webpackChunkName: "news-image-export" */ 'html-to-image');
  check(signal, token);
  const clone = article.cloneNode(true);
  const originals = article.querySelectorAll('img');
  const pictures = [...clone.querySelectorAll('img')];
  for (const [index, image] of pictures.entries()) {
    check(signal, token);
    image.removeAttribute('srcset');
    image.loading = 'eager';
    try {
      image.src = await inlinePhoto(originals[index], signal);
      await image.decode();
    } catch {
      check(signal, token);
      throw new Error(`第 ${index + 1} 张配图无法读取，请检查后重新导出`);
    }
  }
  check(signal, token);
  // Measure the actual export width after images load. A mobile preview can be
  // several times taller than its exported version.
  const mount = document.createElement('div');
  mount.style.cssText = 'position:fixed;left:-100000px;top:0;pointer-events:none;opacity:0';
  mount.setAttribute('aria-hidden', 'true');
  Object.assign(clone.style, { width: `${width}px`, maxWidth: 'none', boxSizing: 'border-box',
    animation: 'none', margin: 0, minHeight: 0, color: '#111', background: 'white', boxShadow: 'none' });
  mount.appendChild(clone);
  document.body.appendChild(mount);
  try {
    const height = Math.ceil(clone.getBoundingClientRect().height);
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2, 16384 / height, Math.sqrt(16000000 / (width * height)));
    if (!height || pixelRatio < 0.65) throw new Error('稿件过长，请分段导出或使用 Word');
    const blob = await toBlob(clone, { width, height, pixelRatio, skipFonts: true, backgroundColor: '#fff',
      fetchRequestInit: { credentials: 'same-origin', signal } });
    check(signal, token);
    if (!blob?.size) throw new Error('长图生成失败，请重试');
    return blob;
  } finally { mount.remove(); }
}

export async function exportArticlePreview(article, headers, signal) {
  const token = getToken();
  check(signal, token);
  const width = Math.min(1800, Math.max(720, Math.ceil(article.scrollWidth)));
  try {
    // Includes the separate manual/Word headline as well as the rendered body.
    return await renderNewsPreview({ html: article.innerHTML, width, height: article.scrollHeight,
      baseHref: location.origin + '/' }, headers, signal);
  } catch (error) {
    check(signal, token);
    if (error.status && error.status < 500 && ![404, 408, 413].includes(error.status)) throw error;
    return browserCapture(article, width, token, signal);
  }
}
