import { marked } from 'marked';
import { articleImageSources } from './newsArticle';
import { indexArticlePhotoReferences, newsPhotoId, newsPhotoUrls } from './newsPhotoSelection';
import { galleryOriginalId } from './galleryOriginals.js';
import { hasAsciiControl } from './asciiControl.js';

function mayHaveImages(source) {
  return source.includes('![') || /<img\b/i.test(source);
}

// Hand-inserted images may exist only in Markdown. A placement identifies a
// lookup candidate, never a URL that may be reused without a current record.
export function historyMarkdownPlacements(markdown, recorded = []) {
  const source = String(markdown ?? '');
  if ((!source.includes('PHOTO:') && !source.includes('mamage-photo')) || !mayHaveImages(source)) return [];
  const known = newsPhotoUrls(recorded);
  const placements = [];
  for (const href of new Set(articleImageSources(source))) {
    const id = /^PHOTO:\d+$/.test(href) ? newsPhotoId(href.slice(6)) : galleryOriginalId(href);
    // Recorded IDs already have rendition checks, including independent crops.
    if (id && !known.has(String(id))) placements.push({ id, url: href });
  }
  return placements;
}

// Mark destinations on a disposable copy. Marked resolves references and nested
// images, but its tokens have no offsets and its block text normalizes newlines.
function destinationEdits(source, changes) {
  let serial = 0;
  while (source.includes('history-photo-' + serial + ':')) serial++;
  const prefix = 'history-photo-' + serial + ':';
  const tagged = source.replace(/\](?:\(|:)\s*<?/g, (open, offset) => open + prefix + (offset + open.length) + ':');
  const links = new Set();
  const edits = new Map();
  marked.walkTokens(marked.lexer(tagged), token => {
    if (!['image', 'link'].includes(token.type) || !token.href?.startsWith(prefix)) return;
    const end = token.href.indexOf(':', prefix.length);
    const start = Number(token.href.slice(prefix.length, end));
    const href = token.href.slice(end + 1);
    if (!changes.has(href)) return;
    if (token.type === 'link') links.add(start);
    else edits.set(start, href);
  });

  const parts = [];
  let cursor = 0;
  for (const [start, href] of [...edits].sort(([a], [b]) => a - b)) {
    // A definition shared with a text link cannot be rewritten in place.
    const raw = source.startsWith(href, start) ? href : href.replace(/[()]/g, '\\$&');
    if (links.has(start) || start < cursor || !source.startsWith(raw, start)) return null;
    parts.push(source.slice(cursor, start), changes.get(href));
    cursor = start + raw.length;
  }
  return parts.join('') + source.slice(cursor);
}

// Return null rather than partially restoring a draft whose targets cannot be verified.
export function rebindHistoryMarkdown(markdown, previousPhotos, checkedPhotos,
  placements = historyMarkdownPlacements(markdown, previousPhotos)) {
  const source = String(markdown ?? '');
  const previous = [...(previousPhotos || []), ...placements].filter(Boolean);
  if (!previous.length || !mayHaveImages(source)) return source;
  // Without a DOM parser articleImageSources cannot inspect raw HTML images.
  if (typeof DOMParser === 'undefined' && /<img\b/i.test(source)) {
    let rawImage = false;
    marked.walkTokens(marked.lexer(source), token => {
      if (token.type === 'html' && /<img\b/i.test(token.raw)) rawImage = true;
    });
    if (rawImage) return null;
  }
  const idFor = indexArticlePhotoReferences(previous);
  const urls = newsPhotoUrls(checkedPhotos);
  const images = articleImageSources(source);
  const changes = new Map();
  let individual;
  for (const href of new Set(images)) {
    let id = idFor(href);
    // Older manuscript imports append a placement ID even to unsigned URLs.
    const placement = !id && href?.includes('#') && /[#&]mamage-photo=(\d+)$/.exec(href);
    if (placement && idFor(href.slice(0, placement.index)) === Number(placement[1])) id = Number(placement[1]);
    if (!id) {
      // Multiple records can share a rendition. Never guess which grant applies.
      individual ??= previous.map(photo => indexArticlePhotoReferences([photo]));
      if (individual.some(resolve => resolve(href))) return null;
      continue;
    }
    const url = urls.get(String(id));
    if (url && (hasAsciiControl(url) || /[\s\\<>|]/.test(url))) return null;
    const next = url ? url.replace(/\(/g, '%28').replace(/\)/g, '%29') : 'PHOTO:' + id;
    if (next !== href) changes.set(href, next);
  }
  if (!changes.size) return source;
  const result = destinationEdits(source, changes);
  if (result === null) return null;
  // Reject unsupported spellings or any change to how the manuscript parses.
  const after = articleImageSources(result);
  return after.length === images.length && images.every((href, i) => after[i] === (changes.get(href) ?? href))
    ? result : null;
}
