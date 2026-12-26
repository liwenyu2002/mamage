import DOMPurify from 'dompurify';

// Preserve backgrounds in imported content, while blocking script URLs in CSS.
export function guardStyles(DOMPurify) {
  if (!DOMPurify?.addHook || DOMPurify.__mamageStyleUrlHook) return DOMPurify;
  DOMPurify.__mamageStyleUrlHook = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node && node.getAttribute && node.hasAttribute && node.hasAttribute('style')) {
      const style = node.getAttribute('style');
      if (/url\(\s*['"]?\s*(javascript|vbscript)\s*:/i.test(style)) {
        node.setAttribute('style', style.replace(/url\(\s*['"]?\s*(javascript|vbscript)\s*:[^)]*\)/gi, 'none'));
      }
    }
  });
  return DOMPurify;
}

export default guardStyles(DOMPurify);
