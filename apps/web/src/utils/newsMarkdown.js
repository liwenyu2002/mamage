import { marked } from 'marked';
import DOMPurify from './articlePurifier';

export { markdownLines, reviewRole } from '../../../server/lib/editor_shared/markdownLines.mjs';

// Marked escapes inline image labels even when it returns a token instead of HTML.
// Restore a single layer for text fields. Do not feed this string into an HTML sink.
const labelEscapes = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
export function imageLabel(token) {
  return String(token.text || '').replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => labelEscapes[name]);
}

export function parseNewsMarkdown(value, options = {}) {
  return marked.parse(String(value || ''), { gfm: true, mangle: false, headerIds: false, ...options });
}

export function sanitizeArticleBody(dirty) {
  try {
    return DOMPurify.sanitize(String(dirty || ''), {
      FORBID_TAGS: ['style', 'form', 'input', 'iframe', 'object', 'embed', 'script'],
      FORBID_ATTR: ['style'], RETURN_DOM: true
    });
  } catch (e) {
    console.error('sanitizeHtml error', e);
    return null;
  }
}

export function sanitizeArticleHtml(dirty) {
  return sanitizeArticleBody(dirty)?.innerHTML || '';
}
