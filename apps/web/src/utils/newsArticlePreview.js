import { withGalleryPhotoId } from './galleryOriginals.js';
import { marked } from 'marked';
import { markdownLines, sanitizeArticleBody } from './newsMarkdown';
import { groupDraftImages, renderDraftArticle, withoutImageGroupMarkers } from './newsArticle';
import { newsPhotoUrls, withArticleDescriptions, indexArticleDescriptions, indexArticleGallerySources } from './newsPhotoSelection';

export function countVisibleChars(md) {
  try {
    if (!md) return 0;
    let s = withoutImageGroupMarkers(md);
    // Replace markdown image syntax ![alt](url) with the alt text only
    s = s.replace(/!\[([^\]]*?)\]\([^)]*?\)/g, (m, alt) => alt || '');
    // Replace HTML <img ... alt="..." ...> with its alt text when available
    s = s.replace(/<img\b[^>]*alt=(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi, (m, a, b, c) => a || b || c || '');
    // Remove any remaining http(s) URLs
    s = s.replace(/https?:\/\/[^\s)"']+/g, '');
    // Collapse whitespace and return length
    return s.replace(/\r\n/g, '\n').length;
  } catch (e) {
    return String(md || '').length;
  }
}

// Older drafts sometimes embedded an entire Markdown image in another image's destination.
function legacyImage(source) {
  if (!/^(?:!?\[|(?:!|%21)?%5b)/i.test(source)) return null;
  let raw = source;
  if (!raw.includes('](')) {
    try {
      // Marked can encode only the brackets and alt. In that case the URL is already usable.
      const partial = /^!?%5b(.*?)%5d\((.*)\)$/i.exec(raw);
      raw = partial && /^(?:https?:\/\/|\/)/i.test(partial[2])
        ? `![${decodeURIComponent(partial[1])}](${partial[2]})` : decodeURIComponent(raw);
    } catch { return null; }
  }
  const match = /^!?\[([^\]]*)\]\(\s*(https?:\/\/[^\s]+|\/(?!\/)[^\s]+)\s*\)$/i.exec(raw);
  return match ? { alt: match[1], url: match[2] } : null;
}

function repairNestedImages(line) {
  if (!/\]\(\s*(?:!?\[|(?:!|%21)?%5b)/i.test(line)) return line;
  return marked.Lexer.lexInline(line).map(token => {
    const nested = token.type === 'image' && legacyImage(token.href);
    if (!nested) return token.raw;
    const label = token.text ? token.raw.slice(0, token.raw.indexOf('](') + 1)
      : `![${nested.alt.replace(/[\\[\]]/g, '\\$&')}]`;
    return `${label}(${nested.url.replace(/\(/g, '%28').replace(/\)/g, '%29')})`;
  }).join('');
}

export function normalizeDraftMarkdown(markdown) {
  return markdownLines(markdown).map(({ line, literal }) => {
    if (literal) return line;
    const original = line.replace(/^[\uFEFF\u200B-\u200F]+/u, '');
    // A paired social topic can start a paragraph in a repurposed note.
    if (/^ {0,3}[#＃][^\s#＃][^#＃]*[#＃](?:\s|$)/u.test(original)) return repairNestedImages(original);
    const cleaned = original
      .replace(/^( {0,3})([#＃]{1,6})(?![#＃])([\u3000\u00a0]*)(?=\S)/u,
        (_, indent, hashes) => indent + '#'.repeat(hashes.length) + ' ')
      .replace(/^( {0,3})([＃#]{1,6})(?=[ \t]|$)/u, (_, indent, hashes) => indent + '#'.repeat(hashes.length));
    return repairNestedImages(cleaned);
  }).join('\n');
}

function addFigure(image) {
  const nested = legacyImage(image.getAttribute('src') || '');
  if (nested) {
    image.setAttribute('src', nested.url);
    if (!image.alt) image.alt = nested.alt;
  }
  if (image.closest('figure')) return;
  const doc = image.ownerDocument;
  const figure = doc.createElement('figure');
  // Keep a picture-only link around the image, outside the caption.
  const link = image.parentElement;
  const content = link.matches('a') && link.childElementCount === 1 && !link.textContent.trim() ? link : image;
  content.replaceWith(figure);
  figure.append(content);
  let next = figure.nextSibling;
  while (next?.nodeType === 3 && !next.textContent.trim()) next = next.nextSibling;
  const labelText = (image.dataset.caption || image.alt || '').trim();
  const neighbour = next?.nodeType === 1 ? next : null;
  const neighbourText = neighbour?.textContent.trim();
  const markedCaption = neighbour?.matches('.caption, .image-caption, [data-caption]');
  // Earlier exports put the picture and one italic caption alone in a container.
  const parent = figure.parentElement;
  const styled = neighbour?.matches('em, small');
  const legacyCaption = styled && parent.matches('p, div, section') && parent.childElementCount === 2
    && !Array.from(parent.childNodes).some(node => node.nodeType === 3 && node.textContent.trim());
  const caption = (image.dataset.caption || ((markedCaption || legacyCaption) && neighbourText) || labelText).trim();
  if (neighbourText && neighbourText === caption && (markedCaption || styled)) neighbour.remove();
  if (caption) {
    const label = doc.createElement('figcaption');
    label.textContent = caption;
    figure.append(label);
  }
}

// The HTML clipboard and exported long image also render outside the site's stylesheet.
function formatImageGroups(body) {
  for (const group of body.querySelectorAll('section.news-draft-image-group[data-gallery-columns]')) {
    const columns = group.dataset.galleryColumns;
    if (!['1', '2', '3'].includes(columns)) continue;
    Object.assign(group.style, { display: 'grid', gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
      gap: '8px', margin: '24px 0' });
    for (const figure of group.querySelectorAll(':scope > section > figure')) {
      figure.parentElement.style.minWidth = '0';
      figure.style.margin = '0';
      const img = figure.querySelector('img');
      if (img) Object.assign(img.style, { width: '100%', height: 'auto', aspectRatio: columns === '1' ? 'auto' : '4 / 3',
        objectFit: 'contain', backgroundColor: '#f3f4f5' });
    }
  }
}

// Give each wide table its own scroll area without changing the clipboard HTML.
export function cloneArticlePreview(body) {
  const copy = body?.cloneNode(true);
  if (!copy) return null;
  for (const table of copy.querySelectorAll('table')) {
    const container = copy.ownerDocument.createElement('div');
    container.className = 'news-preview-table';
    table.replaceWith(container);
    container.append(table);
  }
  return copy;
}

export function renderNewsPreviewHtml(markdown, fallbackHtml, selectedPhotos, articlePhotos) {
  return renderNewsPreviewBody(markdown, fallbackHtml, selectedPhotos, articlePhotos)?.innerHTML || '';
}

export function renderNewsPreviewBody(markdown, fallbackHtml, selectedPhotos, articlePhotos) {
  const draft = markdown && normalizeDraftMarkdown(markdown);
  const html = draft ? renderDraftArticle(draft) : fallbackHtml;
  if (!html || !/<img\b/i.test(html)) return sanitizeArticleBody(html);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (draft) groupDraftImages(doc, draft);
  const all = [...(selectedPhotos || []), ...(articlePhotos || [])];
  const byId = newsPhotoUrls(all);
  const gallerySource = indexArticleGallerySources(all);
  const altFor = indexArticleDescriptions(withArticleDescriptions(all, articlePhotos), undefined, byId);
  doc.querySelectorAll('img').forEach(image => {
    const href = image.getAttribute('src') || '';
    const id = /^PHOTO:([\w-]+)$/.exec(href)?.[1];
    const selected = id && byId.has(id) ? { id, url: byId.get(id) } : null;
    const current = gallerySource(selected ? withGalleryPhotoId(selected.url, id) : href) || selected;
    if (current) image.setAttribute('src', withGalleryPhotoId(current.url, current.id));
    addFigure(image);
    const description = altFor(href);
    if (description !== undefined) image.alt = description;
  });
  const body = sanitizeArticleBody(doc.body.innerHTML);
  if (body) formatImageGroups(body);
  return body;
}
