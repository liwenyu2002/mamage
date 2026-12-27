import { articleImageSources } from './newsArticle';
import { indexArticlePhotoReferences, newsPhotoId, newsPhotoUrls } from './newsPhotoSelection';
import { getPhotoId } from './photoMedia';
import { recordNewsEdit } from './newsWriterState';

// Changing a placement must not replace the common source material of a
// sibling draft. Keep both versions self-contained so undo can recheck a
// hand-inserted photo even when the old draft only recorded it as a source.
export function recordArticlePhotoReplacement(base, next, selectedPhotos, options) {
  const { previousId, previousHref, photo } = options.photoReplacement;
  const from = newsPhotoId(previousId), to = getPhotoId(photo);
  if (!to) return { content: base, selectedPhotos };
  const placed = Array.isArray(base.photos) ? base.photos : [];
  // A placed image can have a different rendition from the common source.
  // Preserve the actual URL for undo, including legacy ID-only placements.
  const candidates = from ? [...placed, ...selectedPhotos].filter(item => getPhotoId(item) === from) : [];
  const hrefs = previousHref ? [previousHref] : candidates.length ? articleImageSources(base.markdownText) : [];
  const old = candidates.find(item => newsPhotoUrls([item]).size && hrefs.some(indexArticlePhotoReferences([item])))
    || candidates.find(item => newsPhotoUrls([item]).size);
  const before = old && !placed.includes(old)
    ? { ...base, photos: [...placed.filter(item => getPhotoId(item) !== from), old] } : base;
  const records = [...(before.photos || []), photo];
  const identify = indexArticlePhotoReferences(records);
  const keepOriginal = from && from !== to && articleImageSources(next.markdownText).some(href => identify(href) === from);
  const photos = (before.photos || []).filter(item => {
    const id = getPhotoId(item);
    return id !== to && (!from || id !== from || keepOriginal);
  });
  photos.push(photo);
  return {
    content: recordNewsEdit(before, { ...next, photos }, { now: options.now }),
    selectedPhotos,
  };
}
