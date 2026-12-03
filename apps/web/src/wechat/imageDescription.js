import { escapeHtml } from '../utils/escapeHtml';

// Templates can place photos in HTML images, SVG images, or elements with a background.
export function describePhotoTag(tag, description) {
  if (typeof description !== 'string') return tag;
  const htmlImage = /^<img\b/i.test(tag);
  const name = htmlImage ? 'alt' : 'aria-label';
  const attribute = ' ' + name + '="' + escapeHtml(description) + '"';
  const withoutPrevious = tag.replace(htmlImage ? /\s+alt\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i
    : /\s+aria-label\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, '');
  return withoutPrevious.replace(/^<[\w:-]+/, start => start + attribute + (!htmlImage && !/\srole\s*=/i.test(tag) ? ' role="img"' : ''));
}
