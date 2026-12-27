import { renderWechatMobilePreviewHtml } from './wechatExport';

const HTML_LIMIT = 2 * 1024 * 1024;
const INLINE_RASTER = /data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+/gi;
export const PREVIEW_SIZE_MESSAGE = '手机预览仍超过 2 MiB，请缩小稿件中的内嵌图片后再试。排版内容未改动。';

async function previewRaster(source, maxSide, quality) {
  const image = new Image();
  image.src = source;
  try {
    await image.decode();
    const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    // A PNG crop may contain transparency. WebP preserves it at preview sizes.
    const candidate = canvas.toDataURL(source.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/webp', quality);
    return candidate.startsWith('data:image/') && candidate.length < source.length ? candidate : source;
  } catch {
    return source;
  }
}

export async function buildWechatMobilePreview(doc, options, signal, workspaceId) {
  let html = await renderWechatMobilePreviewHtml(doc, options, signal, workspaceId);
  const encoder = new TextEncoder();
  if (encoder.encode(html).length <= HTML_LIMIT) return html;
  // Optimize only raster bytes already embedded in the output. Never fetch
  // external or original photos, change the draft, or drop a picture to fit.
  for (const [maxSide, quality] of [[1200, 0.78], [800, 0.66]]) {
    const replacements = new Map();
    for (const [source] of html.matchAll(INLINE_RASTER)) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('已取消', 'AbortError');
      if (source.length < 64 * 1024 || replacements.has(source)) continue;
      replacements.set(source, await previewRaster(source, maxSide, quality));
    }
    if (!replacements.size) break;
    html = html.replace(INLINE_RASTER, source => replacements.get(source) || source);
    if (encoder.encode(html).length <= HTML_LIMIT) return html;
  }
  throw new RangeError(PREVIEW_SIZE_MESSAGE);
}
