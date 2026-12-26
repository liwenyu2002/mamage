import { renderNewsPreview } from '../services/newsMatrixService';
import { getToken, assertCurrentSession, tabWorkspaceHeaders } from '../services/sessionToken';
import { readableStationPhotos } from '../services/newsStationPhotos';
import { galleryOriginalId, isGalleryImageAddress } from './galleryOriginals';
import { indexArticleGallerySources } from './newsPhotoSelection';
import { readImageFile } from './imageFile';

async function prepareGalleryImages(html, workspaceId, signal, check) {
  // An inert copy lets the server path update signed URLs without starting
  // another set of asset requests in this tab.
  const template = document.createElement('template');
  template.innerHTML = html;
  const pictures = [...template.content.querySelectorAll('img')];
  const refs = pictures.flatMap((image, index) => {
    const href = image.getAttribute('src') || '';
    const id = galleryOriginalId(href);
    return id ? [{ image, index, href, id }] : [];
  });
  if (!refs.length) return template;
  const photos = await readableStationPhotos(refs, { workspaceId, signal, requireScopedProjection: true });
  check();
  const allowed = new Set(photos.map(photo => photo.id));
  const freshSource = indexArticleGallerySources(photos);
  for (const { image, index, href, id } of refs) {
    if (!allowed.has(id)) throw new Error(`第 ${index + 1} 张配图在当前小组已不可用，请重新选择`);
    const fresh = freshSource(href);
    if (fresh) image.setAttribute('src', fresh.url);
    image.removeAttribute('srcset');
  }
  return template;
}

async function inlinePhoto(image, href, signal) {
  const url = new URL(href, location.href);
  let objectUrl;
  const canvas = document.createElement('canvas');
  try {
    let source = image;
    // A decoded private image may predate revocation. Reload its bytes even
    // when the current preview still has a usable bitmap.
    if (isGalleryImageAddress(url) || (url.origin !== location.origin && url.protocol !== 'data:') ||
        !image.naturalWidth || (image.currentSrc || image.src) !== url.href) {
      if (!['https:', 'http:', 'blob:', 'data:'].includes(url.protocol)) throw new Error();
      const { blob } = await readImageFile(url, { signal, credentials: 'same-origin', cache: 'no-store',
        maxBytes: 32 * 1024 * 1024 });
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

async function browserCapture(article, template, width, signal, check) {
  const { toBlob } = await import(/* webpackChunkName: "news-image-export" */ 'html-to-image');
  check();
  const originals = article.querySelectorAll('img');
  const pictures = [...template.content.querySelectorAll('img')];
  for (const [index, image] of pictures.entries()) {
    check();
    image.removeAttribute('srcset');
    image.loading = 'eager';
    try {
      image.src = await inlinePhoto(originals[index], image.getAttribute('src') || '', signal);
    } catch {
      check();
      throw new Error(`第 ${index + 1} 张配图无法读取，请检查后重新导出`);
    }
  }
  check();
  const clone = article.cloneNode(false);
  clone.append(template.content);
  for (const [index, image] of pictures.entries()) {
    try { await image.decode(); }
    catch { throw new Error(`第 ${index + 1} 张配图无法读取，请检查后重新导出`); }
    check();
  }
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
    check();
    if (!blob?.size) throw new Error('长图生成失败，请重试');
    return blob;
  } finally { mount.remove(); }
}

export async function exportArticlePreview(article, headers, signal) {
  const token = getToken(), binding = tabWorkspaceHeaders(token);
  const workspaceId = headers?.['x-mamage-unit-id'] ?? binding?.['x-mamage-unit-id'];
  const check = () => {
    if (signal.aborted) throw signal.reason ?? new DOMException('已取消', 'AbortError');
    assertCurrentSession(token);
    if (binding !== tabWorkspaceHeaders(token) ||
        (binding && workspaceId !== binding['x-mamage-unit-id'])) throw new Error('工作空间已切换，请重新导出');
  };
  check();
  const width = Math.min(1800, Math.max(720, Math.ceil(article.scrollWidth)));
  const html = article.innerHTML;
  const prepared = await prepareGalleryImages(html, workspaceId, signal, check);
  check();
  try {
    // Includes the separate manual/Word headline as well as the rendered body.
    const blob = await renderNewsPreview({ html: prepared.innerHTML, width, height: article.scrollHeight,
      baseHref: location.origin + '/' }, headers, signal);
    check();
    return blob;
  } catch (error) {
    check();
    if (error.status && error.status < 500 && ![404, 408, 413].includes(error.status)) throw error;
    const refreshed = await prepareGalleryImages(html, workspaceId, signal, check);
    return browserCapture(article, refreshed, width, signal, check);
  }
}
