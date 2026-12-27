// Keep clipboard compatibility transformations separate from the canvas and preview.
import { copyContent } from '../utils/clipboard';
import { hasAsciiControl } from '../utils/asciiControl';
import { dequoteWeChatCssUrls, docToHtmlRaw, safeLayoutHref, sanitizeWechatHtml, unproxyWeChatImages } from './docModel';
import { galleryDeliveryUrl, galleryOriginalId, isGalleryImageAddress, photoAddress, PHOTO_SOURCE_BATCH,
  requestOriginalBatch, withGalleryPhotoId } from '../utils/galleryOriginals';
import { assertCurrentSession, getToken, sessionHeaders, tabWorkspaceHeaders } from '../services/sessionToken';
import { requestDeadline } from '../services/requestDeadline';
import { readableStationPhotos } from '../services/newsStationPhotos';
import { wechatSampleReference } from './sampleReferences';
import { isPlaceholderImage } from './imagePlaceholders';

function clipboardTemplate(html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template;
}

const COPY_IMAGE_SRC = /^(?:https?:\/\/|\/(?!\/)|data:image\/(?:png|jpeg|webp|gif);base64,)/i;
const SVG_METADATA = new Set(['title', 'desc', 'metadata', 'defs', 'script', 'style']);
const BACKGROUND_IMAGE = /(?:^|;)\s*background-image\s*:\s*url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)\s*(?:!important\s*)?(?=;|$)/i;

function backgroundPhoto(node) {
  const match = BACKGROUND_IMAGE.exec(node.getAttribute('style') || '');
  const src = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
  return COPY_IMAGE_SRC.test(src) ? src : '';
}

function copyPicture(node, src) {
  const image = node.ownerDocument.createElement('img');
  const alt = node.getAttribute('alt') ?? node.getAttribute('aria-label');
  const policy = node.getAttribute('referrerpolicy');
  const gallerySlot = node.getAttribute('data-gallery-slot');
  image.setAttribute('src', src);
  if (alt !== null) image.setAttribute('alt', alt);
  if (gallerySlot !== null) image.setAttribute('data-gallery-slot', gallerySlot);
  if (policy !== null) image.setAttribute('referrerpolicy', policy);
  else if (/^https?:\/\//i.test(src)) image.setAttribute('referrerpolicy', 'no-referrer');
  image.style.cssText = 'display:block;width:100%;height:auto;';
  return image;
}

// Flatten a positioned single raster without discarding its viewBox clipping.
function clippedSvgImage(svg) {
  const images = svg.querySelectorAll('image');
  if (images.length !== 1) return null;
  const image = images[0];
  const box = (svg.getAttribute('viewBox') || '').trim().split(/[ ,]+/).map(Number);
  const x = Number(image.getAttribute('x') || 0), y = Number(image.getAttribute('y') || 0);
  const width = Number(image.getAttribute('width')), height = Number(image.getAttribute('height'));
  // Preserve complex clipping/coordinate transforms in their native form.
  if (svg.matches('[transform],[mask],[clip-path]') || svg.querySelector('[transform],[mask],[clip-path]')) return false;
  if (box.length !== 4 || ![...box, x, y, width, height].every(Number.isFinite) ||
      Math.min(box[2], box[3], width, height) <= 0) return x || y ? false : null;
  if (x === box[0] && y === box[1] && width === box[2] && height === box[3]) return null;
  if (svg.querySelector('text,foreignObject,animate,set')) return false;
  return { image, left: 100 * (x - box[0]) / box[2], top: 100 * (y - box[1]) / box[3],
    width: 100 * width / box[2], height: 100 * height / box[3], ratio: 100 * box[3] / box[2] };
}

function flattenSvg(svg) {
  const section = svg.ownerDocument.createElement('section');
  const crop = clippedSvgImage(svg);
  if (crop === false) return false;
  if (crop) section.style.cssText = `position:relative;overflow:hidden;width:100%;height:0;padding-top:${crop.ratio}%;`;
  function copy(node, parent) {
    const { localName: tag } = node;
    if (SVG_METADATA.has(tag)) return;
    if (tag === 'img' || tag === 'image') {
      const src = (node.getAttribute('src') || node.getAttribute('href') || node.getAttribute('xlink:href') || '').trim();
      if (COPY_IMAGE_SRC.test(src)) {
        const image = copyPicture(node, src);
        if (crop?.image === node) {
          image.style.cssText = `position:absolute;display:block;max-width:none;left:${crop.left}%;top:${crop.top}%;width:${crop.width}%;height:${crop.height}%;`;
          image.style.objectFit = node.getAttribute('preserveAspectRatio') === 'none' ? 'fill' : 'contain';
        }
        parent.append(image);
      }
      return;
    }
    const background = backgroundPhoto(node);
    if (background && tag !== 'a') parent.append(copyPicture(node, background));
    if (tag === 'text') {
      if (!node.textContent.trim()) return;
      const paragraph = svg.ownerDocument.createElement('p');
      paragraph.textContent = node.textContent;
      const color = node.getAttribute('fill') || node.style?.fill;
      if (color && /^#[0-9a-f]{3,8}$/i.test(color)) paragraph.style.color = color;
      parent.append(paragraph);
      return;
    }
    if (tag === 'foreignObject') {
      parent.append(...node.childNodes);
      return;
    }
    let container = parent;
    if (tag === 'a') {
      container = svg.ownerDocument.createElement('a');
      container.setAttribute('href', node.getAttribute('href') || node.getAttribute('xlink:href') || '');
      if (background) container.append(copyPicture(node, background));
    }
    for (const child of node.children) copy(child, container);
    if (container !== parent && container.childNodes.length) parent.append(container);
  }
  const frame = crop ? svg.ownerDocument.createElement('section') : section;
  if (crop) {
    frame.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;';
    section.append(frame);
  }
  copy(svg, frame);
  const pictures = [...section.querySelectorAll('img')];
  // A known translating carousel may repeat its first frame as the last frame.
  // Never deduplicate ordinary photos or separate backgrounds by URL.
  const first = pictures[0], last = pictures.at(-1);
  if (svg.querySelector('animateTransform[type="translate"][repeatCount="indefinite"]') && pictures.length > 2
      && first.dataset.gallerySlot !== undefined && first.dataset.gallerySlot === last.dataset.gallerySlot
      && first.getAttribute('src') === last.getAttribute('src')) last.remove();
  if (!frame.childNodes.length) return false;
  svg.replaceWith(section);
  return true;
}

function preserveClipboardBlocks(fragment, raw) {
  let flattenedSvg = false, retainedSvgCrop = false;
  for (const svg of fragment.querySelectorAll('svg')) {
    if (!fragment.contains(svg) || svg.parentElement?.closest('svg')) continue;
    if (flattenSvg(svg)) flattenedSvg = true;
    else if (clippedSvgImage(svg) === false) retainedSvgCrop = true;
  }
  for (const node of fragment.querySelectorAll('[style]')) {
    if (node.closest('svg') || node.localName === 'img') continue;
    const background = backgroundPhoto(node);
    if (!background) continue;
    const originalStyle = node.getAttribute('style');
    if (raw && /(?:^|;)\s*background-(?:size|position)\s*:/i.test(originalStyle)) {
      // These hidden images are sizing placeholders, not image placements.
      for (const image of node.querySelectorAll('img[style]')) {
        let owner = image.parentElement;
        while (owner && !backgroundPhoto(owner)) owner = owner.parentElement;
        if (owner === node && /(?:^|;)\s*(?:opacity\s*:\s*0(?:\.0+)?|visibility\s*:\s*hidden)\s*(?:!important\s*)?(?:;|$)/i.test(image.getAttribute('style'))) {
          image.remove();
        }
      }
      continue;
    }
    const style = originalStyle.replace(BACKGROUND_IMAGE, '').replace(/^;\s*/, '');
    node.setAttribute('style', style);
    node.prepend(copyPicture(node, background));
  }
  for (const paragraph of fragment.querySelectorAll('p')) {
    if (!paragraph.childElementCount && /^[ \t\n\r]*$/.test(paragraph.textContent)) {
      paragraph.append(fragment.ownerDocument.createElement('br'));
    }
  }
  return { flattenedSvg, retainedSvgCrop };
}

function comparableImageUrl(value) {
  if (!value) return '';
  // Observed templates encode delimiters used by CSS url(), while ordinary
  // image cards keep them literal. They refer to the same image.
  return unproxyWeChatImages(value).replace(/&amp;/gi, '&')
    .replace(/%2[2789]|%3[ce]|%5c/gi, encoded => decodeURIComponent(encoded));
}

function compareRunImages(expected, actual) {
  const order = expected.map(comparableImageUrl);
  const expectedUrls = new Set(order.filter(Boolean));
  const emitted = actual.map(comparableImageUrl).filter(url => expectedUrls.has(url));
  const remaining = new Map();
  for (const url of emitted) remaining.set(url, (remaining.get(url) || 0) + 1);
  let missing = 0;
  let duplicate = false;
  for (const url of order) {
    const count = remaining.get(url) || 0;
    if (count) remaining.set(url, count - 1);
    else missing++;
  }
  for (const url of expectedUrls) duplicate ||= remaining.get(url) > 0;
  return { missing, duplicate, reordered: !missing && !duplicate && emitted.some((url, index) => url !== order[index]) };
}

const imageSourcesIn = node => [...node.querySelectorAll('img')].map(img => img.getAttribute('src')?.trim() || '');
const rawImageSourcesIn = node => [...node.querySelectorAll('img,image,[style]')].flatMap(element => {
  if (element.closest('defs,mask,clipPath,symbol')) return [];
  if (element.localName === 'img') return [element.getAttribute('src')?.trim() || ''];
  if (element.localName === 'image') return [element.getAttribute('href') || element.getAttribute('xlink:href') || ''];
  const background = backgroundPhoto(element);
  return background ? [background] : [];
});
const hasTemplatePlaceholder = html => /\{\{[^}]+\}\}/.test(html);
const visibleText = text => String(text ?? '').replace(/\s+/g, '');

function restoreImageLinks(node, items, includeNative = false, markGallery = false) {
  const bySource = new Map();
  for (const { block } of items) {
    if (block?.type !== 'imageCard') continue;
    const source = comparableImageUrl(block.src);
    if (!bySource.has(source)) bySource.set(source, []);
    bySource.get(source).push(block);
  }
  const selector = includeNative ? 'img[src],image,[data-gallery-slot][style]' : 'img[src]';
  for (const image of node.querySelectorAll(selector)) {
    const src = image.getAttribute('src') || (image.localName === 'image'
      ? image.getAttribute('href') || image.getAttribute('xlink:href') : backgroundPhoto(image));
    const slot = image.getAttribute('data-gallery-slot');
    const block = includeNative && slot !== null && src
      ? items[Number(slot)]?.block : bySource.get(comparableImageUrl(src))?.shift();
    if (markGallery && block?.photoId && src) {
      const identified = withGalleryPhotoId(src, block.photoId);
      if (identified !== src) setClipboardImageUrl(image, identified);
    }
    const href = safeLayoutHref(block?.linkHref);
    if (!href) continue;
    const existing = image.closest('a');
    if (existing && node.contains(existing)) {
      existing.removeAttribute('xlink:href');
      existing.setAttribute('href', href);
    }
    else {
      const anchor = image.namespaceURI === 'http://www.w3.org/2000/svg'
        ? node.ownerDocument.createElementNS(image.namespaceURI, 'a') : node.ownerDocument.createElement('a');
      if (includeNative && anchor.style && image.localName !== 'img' && image.localName !== 'image') anchor.style.display = 'block';
      anchor.setAttribute('href', href);
      image.replaceWith(anchor);
      anchor.append(image);
    }
  }
}

function restoreClipboardDescriptions(node, items) {
  const descriptions = new Map();
  for (const { block } of items) {
    if (block?.type !== 'imageCard') continue;
    const source = comparableImageUrl(block.src);
    const alt = typeof block.altText === 'string' ? block.altText : block.caption || undefined;
    if (!descriptions.has(source)) descriptions.set(source, []);
    descriptions.get(source).push(alt);
  }
  for (const image of node.querySelectorAll('img[src]')) {
    const alt = descriptions.get(comparableImageUrl(image.getAttribute('src')))?.shift();
    if (alt !== undefined) image.setAttribute('alt', alt);
  }
}

function clipboardImageUrl(element) {
  if (element.localName === 'img') return element.getAttribute('src')?.trim() || '';
  if (element.localName === 'image') return (element.getAttribute('href') || element.getAttribute('xlink:href') || '').trim();
  return backgroundPhoto(element);
}

function setClipboardImageUrl(element, url) {
  if (element.localName === 'img') {
    element.setAttribute('src', url);
    element.removeAttribute('srcset');
  } else if (element.localName === 'image') {
    element.setAttribute('href', url);
    element.removeAttribute('xlink:href');
  } else {
    element.setAttribute('style', element.getAttribute('style').replace(BACKGROUND_IMAGE,
      (match, first, second, third) => match.replace(first ?? second ?? third, () => url)));
  }
}

function resolveClipboardLinks(root, base) {
  for (const anchor of root.querySelectorAll('a[href],a[xlink\\:href]')) {
    const href = (anchor.getAttribute('href') || anchor.getAttribute('xlink:href') || '').trim();
    if (!href || (href.startsWith('#') && base === window.location.href) || /^(mailto|tel):/i.test(href)) continue;
    try {
      const url = new URL(href, base);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || hasAsciiControl(href) || /[\\\u007f]/.test(href)) throw Error();
      anchor.setAttribute('href', url.href);
    } catch { anchor.removeAttribute('href'); }
    anchor.removeAttribute('xlink:href');
  }
}

function resolveRawLinks(root, block) {
  const sample = block?.kind === 'raw' && wechatSampleReference(block.sampleReference);
  if (sample) resolveClipboardLinks(root, sample.sourceUrl);
}

export function renderLinkedWechatPreview(doc, options, asFragment = false) {
  return renderNativeLayout(doc, options, asFragment);
}

function renderNativeLayout(doc, options, asFragment, markGallery = false) {
  const { html, runs, grouped, pageStyle } = docToHtmlRaw(doc, { ...options, trackDelivery: true });
  if (!markGallery && !doc.some(block => block.type === 'imageCard' && safeLayoutHref(block.linkHref))) return sanitizeWechatHtml(html, asFragment);
  const template = clipboardTemplate('<section></section>');
  const article = template.content.firstElementChild;
  article.style.cssText = pageStyle;
  for (const [index, { items }] of runs.entries()) {
    const run = clipboardTemplate(grouped[index]);
    if (markGallery) resolveRawLinks(run.content, items[0].block);
    restoreImageLinks(run.content, items, true, markGallery);
    article.append(run.content);
  }
  return sanitizeWechatHtml(template.innerHTML, asFragment);
}

export function renderClipboardArticle(doc, options) {
  const { template, ...details } = clipboardArticle(doc, options);
  return { html: template.innerHTML, ...details };
}

export function renderClipboardPreview(doc, options) {
  return clipboardArticle(doc, options).template.content;
}

function clipboardArticle(doc, options) {
  const { runs, grouped, pageStyle } = docToHtmlRaw(doc, { ...options, compatibleGalleries: true, trackDelivery: true });
  const template = clipboardTemplate('<section></section>');
  const article = template.content.firstElementChild;
  article.style.cssText = pageStyle;
  // Parse each run inside an inert container so a raw source cannot close or
  // masquerade as another run's wrapper. These wrappers never enter the clipboard.
  const expected = runs.map(({ items }, runIndex) => {
    const run = article.ownerDocument.createElement('section');
    run.dataset.mmDeliveryRun = String(runIndex);
    run.innerHTML = unproxyWeChatImages(grouped[runIndex]);
    const raw = items[0].block?.kind === 'raw';
    resolveRawLinks(run, items[0].block);
    const { flattenedSvg, retainedSvgCrop } = preserveClipboardBlocks(run, raw);
    const sources = raw ? rawImageSourcesIn(run)
      : items.flatMap(({ block }) => block?.type === 'imageCard' ? [block.src] : []);
    for (const image of run.querySelectorAll('img')) {
      if (isPlaceholderImage(image.getAttribute('src')?.trim())) image.remove();
    }
    article.append(run);
    return { sources, flattenedSvg, retainedSvgCrop, raw };
  });
  const safe = sanitizeWechatHtml(template.innerHTML, true);
  template.content.replaceChildren(safe);
  const diagnostics = [], imageSources = [];
  let imageCount = 0;
  for (const node of [...template.content.firstElementChild.children]) {
    const runIndex = Number(node.dataset.mmDeliveryRun);
    const { items } = runs[runIndex];
    const { sources, flattenedSvg, retainedSvgCrop, raw } = expected[runIndex];
    let urls = raw ? rawImageSourcesIn(node) : imageSourcesIn(node);
    let { missing, duplicate, reordered } = compareRunImages(sources, urls);
    const hasPlaceholder = hasTemplatePlaceholder(node.innerHTML);
    let simplifiedStyle = false;
    const block = items[0].block;
    const style = options?.blocksById?.[block?.blockId];
    const hiddenText = !sources.length && (block?.kind === 'para' || block?.content)
      && style?.htmlTemplate && !style.htmlTemplate.includes('{{content}}');
    const renderedText = visibleText(node.textContent);
    const hiddenCaption = sources.length && items.some(({ block: item }) => item.caption && !renderedText.includes(visibleText(item.caption)));
    const usableImages = sources.length && sources.every(src => COPY_IMAGE_SRC.test(src))
      && items.every(({ block: item }) => item?.type === 'imageCard');
    if (!hasPlaceholder && (hiddenText || (usableImages && (missing || duplicate || reordered || hiddenCaption)))) {
      // Fall back to standard blocks when the template would substitute or hide
      // authored content. Keep the original document and grouping intact.
      const plain = items.map(({ block: item }) => ({ ...item, blockId: null, galleryTemplate: null, galleryStyle: null }));
      const fallback = docToHtmlRaw(plain, options).html;
      const clean = sanitizeWechatHtml(unproxyWeChatImages(fallback), true).firstElementChild;
      const candidates = imageSourcesIn(clean);
      const compared = compareRunImages(sources, candidates);
      if (!compared.missing && !compared.duplicate && !compared.reordered) {
        node.replaceChildren(...clean.childNodes);
        urls = candidates;
        missing = 0;
        simplifiedStyle = true;
      }
    }
    if (!missing && (simplifiedStyle || (!duplicate && !reordered))) restoreClipboardDescriptions(node, items);
    restoreImageLinks(node, items, false, true);
    imageSources.push(...urls);
    imageCount += sources.length;
    if (missing || hasPlaceholder || simplifiedStyle || flattenedSvg || retainedSvgCrop) diagnostics.push({
      index: items[0].index, missingImages: missing, hasPlaceholder, simplifiedStyle, flattenedSvg, retainedSvgCrop,
    });
    node.replaceWith(...node.childNodes);
  }
  return { template, imageCount, diagnostics, imageSources };
}

/**
 * 把 { html, plainText } 写入系统剪贴板（text/html + text/plain，兼容"粘贴为纯文本"场景）。
 * HTML 由调用方完成渲染与清洗。写入前补齐站内路径，跨站粘贴时仍指向原站点。
 * Secure origins use Async Clipboard; HTTP uses an explicit selection/copy fallback.
 */
const MISSING_GALLERY_SOURCE = new Set(['PHOTO_NOT_FOUND', 'PHOTO_ORIGINAL_UNAVAILABLE', 'PHOTOS_ONLY']);

async function prepareWechatImages(html, { preview = false, workspaceId, signal } = {}) {
  const retry = preview ? '重新选图后再生成手机预览' : '重新选图后再复制';
  const startedAt = Date.now();
  const template = clipboardTemplate(html);
  resolveClipboardLinks(template.content, window.location.href);
  const images = [...template.content.querySelectorAll('img,image,[style]')].flatMap(element => {
    const src = clipboardImageUrl(element);
    return src ? [{ element, src, address: photoAddress(src), id: galleryOriginalId(src) }] : [];
  });
  const placements = new Map();
  for (const [index, image] of images.entries()) {
    if (!isGalleryImageAddress(image.address) || !image.address.searchParams.has('ma')) continue;
    if (!image.id) throw Object.assign(new Error(`第 ${index + 1} 张配图无法核对图库编号，请${retry}`),
      { code: 'WECHAT_CLIPBOARD_PHOTO_UNAVAILABLE', positions: [index + 1] });
    if (!placements.has(image.id)) placements.set(image.id, []);
    placements.get(image.id).push({ ...image, index });
  }

  const token = getToken(), binding = tabWorkspaceHeaders(token);
  const isCurrent = () => token === getToken() && binding === tabWorkspaceHeaders(token);
  if (placements.size) {
    if (!token) throw new Error('登录已失效，请重新登录');
    const check = () => {
      assertCurrentSession(token);
      if (!isCurrent()) throw new Error('工作空间已切换');
      if (signal?.aborted) throw signal.reason ?? new DOMException('已取消', 'AbortError');
    };
    const ids = [...placements.keys()];
    const headers = sessionHeaders(token, { 'Content-Type': 'application/json' });
    const deadline = requestDeadline(signal, 12000);
    function unavailable(batch) {
      const positions = batch.flatMap(id => placements.get(id).map(image => image.index + 1)).sort((a, b) => a - b);
      return Object.assign(new Error(`第 ${positions.join('、')} 张图库配图无法核对或已失效，请在画布${retry}`),
        { code: 'WECHAT_CLIPBOARD_PHOTO_UNAVAILABLE', positions });
    }
    async function refresh(batch) {
      check();
      let urls;
      try { urls = await requestOriginalBatch(batch, headers, deadline.signal); }
      catch (error) {
        check();
        if (batch.length === 1 || !MISSING_GALLERY_SOURCE.has(error.code)) throw unavailable(batch);
        const middle = Math.ceil(batch.length / 2);
        await refresh(batch.slice(0, middle));
        await refresh(batch.slice(middle));
        return;
      }
      check();
      batch.forEach((id, index) => {
        if (!urls[index]) throw unavailable([id]);
        for (const { element, src } of placements.get(id)) {
          setClipboardImageUrl(element, withGalleryPhotoId(galleryDeliveryUrl(urls[index], src), id));
        }
      });
    }
    try {
      if (preview) {
        // Preview pages live longer than the five-minute delivery manifest.
        // Editor URLs keep the proxy's live access checks without embedding private pixels.
        const photos = await readableStationPhotos(ids.map(id => ({ id })), {
          workspaceId: workspaceId ?? binding?.['x-mamage-unit-id'], signal: deadline.signal, requireScopedProjection: true,
        });
        check();
        const byId = new Map(photos.map(photo => [photo.id, photoAddress(photo.url)]));
        const missing = ids.filter(id => {
          const url = byId.get(id);
          return !isGalleryImageAddress(url) || !url.searchParams.get('ma');
        });
        if (missing.length) throw unavailable(missing);
        for (const id of ids) {
          const original = byId.get(id);
          original.searchParams.set('original', '1');
          for (const { element, src } of placements.get(id)) {
            setClipboardImageUrl(element, galleryDeliveryUrl(original.href, src));
          }
        }
      } else {
        for (let start = 0; start < ids.length; start += PHOTO_SOURCE_BATCH) {
          await refresh(ids.slice(start, start + PHOTO_SOURCE_BATCH));
        }
      }
    } finally { deadline.close(); }
  }
  for (const { element, id } of images) {
    const src = clipboardImageUrl(element);
    if (/^\/(?!\/)/.test(src)) setClipboardImageUrl(element, new URL(src, window.location.origin).href);
    if (id && placements.has(id) && ['img', 'image'].includes(element.localName)) {
      // Pasting must use the renewed rendition, not a competing lazy source.
      for (const name of ['data-src', 'data-original', 'data-srcset']) element.removeAttribute(name);
      if (element.localName === 'img' && element.parentElement?.localName === 'picture') {
        for (const alternate of element.parentElement.querySelectorAll(':scope > source')) alternate.remove();
      }
    }
  }
  return { html: template.innerHTML, isCurrent, galleryCheckedAt: placements.size ? startedAt : null };
}

export async function renderWechatMobilePreviewHtml(doc, options, signal, workspaceId) {
  const layout = renderNativeLayout(doc, options, false, true);
  const prepared = await prepareWechatImages(layout, { preview: true, signal, workspaceId });
  if (!prepared.isCurrent()) throw new Error('工作空间已切换，请重新生成手机预览');
  return prepared.html;
}

async function writeWechatClipboard(prepared, content, { isCurrent = () => true, onNeedsGesture } = {}) {
  const checkCurrent = () => isCurrent() && prepared.isCurrent();
  const write = async () => {
    if (!checkCurrent()) throw new Error('稿件或工作空间已变化，请重新复制');
    if (prepared.galleryCheckedAt !== null && Date.now() - prepared.galleryCheckedAt >= 45000) {
      throw new Error('配图核验已超时，请关闭后重新复制');
    }
    await copyContent({ ...content, isCurrent: checkCurrent });
    if (!checkCurrent()) throw new Error('稿件或工作空间已变化，请重新复制');
  };
  if (!checkCurrent()) throw new Error('稿件或工作空间已变化，请重新复制');
  const hasAsyncClipboard = window.isSecureContext && (content.html === undefined
    ? typeof navigator.clipboard?.writeText === 'function'
    : typeof navigator.clipboard?.write === 'function' && typeof window.ClipboardItem === 'function');
  if (onNeedsGesture && prepared.galleryCheckedAt !== null && !hasAsyncClipboard && !navigator.userActivation?.isActive) {
    onNeedsGesture(write);
    return { ok: false };
  }
  await write();
  return { ok: true };
}

export async function copyWechatRichText({ html, plainText }, options) {
  const prepared = await prepareWechatImages(String(html || ''));
  return writeWechatClipboard(prepared, { html: prepared.html, plainText: String(plainText || '') }, options);
}

export async function copyWechatSvgSource(doc, options, clipboardOptions) {
  const layout = renderNativeLayout(doc, options, false, true);
  if (hasTemplatePlaceholder(layout)) throw new Error('仍有未替换的模板占位符，先在画布中补全再复制');
  const prepared = await prepareWechatImages(unproxyWeChatImages(layout));
  return writeWechatClipboard(prepared, { plainText: dequoteWeChatCssUrls(prepared.html) }, clipboardOptions);
}
