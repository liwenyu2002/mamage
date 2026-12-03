import { decodePhotoTags, photoTagStrings, splitTagText } from '../../../server/lib/editor_shared/photoTags.mjs';

export function readPhotoTags(input, { namedEntries = false } = {}) {
  let value = decodePhotoTags(input);
  if (namedEntries && value && typeof value === 'object' && !Array.isArray(value)) value = Object.values(value);
  if (namedEntries && Array.isArray(value)) value = value.map(item => item?.name ?? item);
  return photoTagStrings(value);
}

export function readAlbumTags(album) {
  return readPhotoTags(album?.tags || album?.labels || album?.projectTags || album?.tagList, { namedEntries: true });
}

export function appendTagDraft(tags, draft) {
  const additions = splitTagText(draft);
  if (!additions.length) return tags;
  return [...tags, ...new Set(additions.filter(tag => !tags.includes(tag)))];
}
