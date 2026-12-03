import { marked } from 'marked';
import DOMPurify from 'dompurify';

export { markdownLines, reviewRole } from '../../../server/lib/editor_shared/markdownLines.mjs';

export function parseNewsMarkdown(value, options = {}) {
  return marked.parse(String(value || ''), { gfm: true, mangle: false, headerIds: false, ...options });
}

export function sanitizeArticleHtml(dirty) {
  try {
    return DOMPurify.sanitize(String(dirty || ''), {
      FORBID_TAGS: ['style', 'form', 'input', 'iframe', 'object', 'embed', 'script'],
      FORBID_ATTR: ['style']
    });
  } catch (e) {
    console.error('sanitizeHtml error', e);
    return '';
  }
}
