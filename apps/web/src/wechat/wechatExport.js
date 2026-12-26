// Keep clipboard compatibility transformations separate from the canvas and preview.
import { copyContent } from '../utils/clipboard';
import { docToHtmlRaw, safeLayoutHref, sanitizeWechatHtml, unproxyWeChatImages } from './docModel';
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

function flattenSvg(svg) {
  const section = svg.ownerDocument.createElement('section');
  function copy(node, parent) {
    const { localName: tag } = node;
    if (SVG_METADATA.has(tag)) return;
    if (tag === 'img' || tag === 'image') {
      const src = (node.getAttribute('src') || node.getAttribute('href') || node.getAttribute('xlink:href') || '').trim();
      if (COPY_IMAGE_SRC.test(src)) parent.append(copyPicture(node, src));
      return;
    }
    const background = backgroundPhoto(node);
    if (background) parent.append(copyPicture(node, background));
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
    }
    for (const child of node.children) copy(child, container);
    if (container !== parent && container.childNodes.length) parent.append(container);
  }
  copy(svg, section);
  const pictures = [...section.querySelectorAll('img')];
  // A known translating carousel may repeat its first frame as the last frame.
  // Never deduplicate ordinary photos or separate backgrounds by URL.
  const first = pictures[0], last = pictures.at(-1);
  if (svg.querySelector('animateTransform[type="translate"][repeatCount="indefinite"]') && pictures.length > 2
      && first.dataset.gallerySlot !== undefined && first.dataset.gallerySlot === last.dataset.gallerySlot
      && first.getAttribute('src') === last.getAttribute('src')) last.remove();
  if (!section.childNodes.length) return false;
  svg.replaceWith(section);
  return true;
}

function preserveClipboardBlocks(fragment) {
  let flattenedSvg = false;
  for (const svg of fragment.querySelectorAll('svg')) {
    if (fragment.contains(svg) && !svg.parentElement?.closest('svg') && flattenSvg(svg)) flattenedSvg = true;
  }
  for (const node of fragment.querySelectorAll('[style]')) {
    if (node.closest('svg') || node.localName === 'img') continue;
    const background = backgroundPhoto(node);
    if (!background) continue;
    const style = node.getAttribute('style').replace(BACKGROUND_IMAGE, '').replace(/^;\s*/, '');
    node.setAttribute('style', style);
    node.prepend(copyPicture(node, background));
  }
  for (const paragraph of fragment.querySelectorAll('p')) {
    if (!paragraph.childElementCount && /^[ \t\n\r]*$/.test(paragraph.textContent)) {
      paragraph.append(fragment.ownerDocument.createElement('br'));
    }
  }
  return flattenedSvg;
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
const hasTemplatePlaceholder = html => /\{\{[^}]+\}\}/.test(html);
const visibleText = text => String(text ?? '').replace(/\s+/g, '');

function restoreImageLinks(node, items, includeNative = false) {
  const bySource = new Map();
  for (const { block } of items) {
    if (block?.type !== 'imageCard') continue;
    const source = comparableImageUrl(block.src);
    if (!bySource.has(source)) bySource.set(source, []);
    bySource.get(source).push(safeLayoutHref(block.linkHref));
  }
  const selector = includeNative ? 'img[src],image,[data-gallery-slot][style]' : 'img[src]';
  for (const image of node.querySelectorAll(selector)) {
    const src = image.getAttribute('src') || (image.localName === 'image'
      ? image.getAttribute('href') || image.getAttribute('xlink:href') : backgroundPhoto(image));
    const slot = image.getAttribute('data-gallery-slot');
    const href = includeNative && slot !== null && src
      ? safeLayoutHref(items[Number(slot)]?.block?.linkHref)
      : bySource.get(comparableImageUrl(src))?.shift();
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

function resolveClipboardUrls(html, origin) {
  const template = clipboardTemplate(html);
  for (const node of template.content.querySelectorAll('img[src],a[href]')) {
    const attribute = node.localName === 'img' ? 'src' : 'href';
    const value = node.getAttribute(attribute).trim();
    if (!/^\/(?!\/)/.test(value)) continue;
    try {
      const url = new URL(value, origin);
      if (url.origin === origin) node.setAttribute(attribute, url.href);
    } catch { /* Leave an invalid link for the export check to flag. */ }
  }
  return template.innerHTML;
}

export function renderLinkedWechatPreview(doc, options, asFragment = false) {
  const { html, runs, grouped, pageStyle } = docToHtmlRaw(doc, { ...options, trackDelivery: true });
  if (!doc.some(block => block.type === 'imageCard' && safeLayoutHref(block.linkHref))) return sanitizeWechatHtml(html, asFragment);
  const template = clipboardTemplate('<section></section>');
  const article = template.content.firstElementChild;
  article.style.cssText = pageStyle;
  for (const [index, { items }] of runs.entries()) {
    const run = clipboardTemplate(grouped[index]);
    restoreImageLinks(run.content, items, true);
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
    const flattenedSvg = preserveClipboardBlocks(run);
    const sources = items[0].block?.kind === 'raw' ? imageSourcesIn(run)
      : items.flatMap(({ block }) => block?.type === 'imageCard' ? [block.src] : []);
    for (const image of run.querySelectorAll('img')) {
      if (isPlaceholderImage(image.getAttribute('src')?.trim())) image.remove();
    }
    article.append(run);
    return { sources, flattenedSvg };
  });
  const safe = sanitizeWechatHtml(template.innerHTML, true);
  template.content.replaceChildren(safe);
  const diagnostics = [], imageSources = [];
  let imageCount = 0;
  for (const node of [...template.content.firstElementChild.children]) {
    const runIndex = Number(node.dataset.mmDeliveryRun);
    const { items } = runs[runIndex];
    const { sources, flattenedSvg } = expected[runIndex];
    let urls = imageSourcesIn(node);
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
    restoreImageLinks(node, items);
    if (!missing && (simplifiedStyle || (!duplicate && !reordered))) restoreClipboardDescriptions(node, items);
    imageSources.push(...urls);
    imageCount += sources.length;
    if (missing || hasPlaceholder || simplifiedStyle || flattenedSvg) diagnostics.push({
      index: items[0].index, missingImages: missing, hasPlaceholder, simplifiedStyle, flattenedSvg,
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
export async function copyWechatRichText({ html, plainText }) {
  await copyContent({ html: resolveClipboardUrls(String(html || ''), window.location.origin), plainText: String(plainText || '') });
  return { ok: true };
}
