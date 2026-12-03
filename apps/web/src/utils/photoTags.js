const separators = /[,，;；\r\n]+/;

// JSON arrays can contain punctuation inside one tag. Only legacy text lists use delimiters.
export function readPhotoTags(input, { namedEntries = false } = {}) {
  let value = input;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { /* An older text list. */ }
    if (typeof value === 'string') value = value.split(separators);
    else if (typeof value === 'number') value = [input];
  }
  if (namedEntries && value && typeof value === 'object' && !Array.isArray(value)) value = Object.values(value);
  if (!Array.isArray(value)) return [];
  return value.map(item => namedEntries ? item?.name ?? item : item)
    .filter(item => typeof item === 'string' || typeof item === 'number')
    .map(item => String(item).trim()).filter(Boolean);
}

export function readAlbumTags(album) {
  return readPhotoTags(album?.tags || album?.labels || album?.projectTags || album?.tagList, { namedEntries: true });
}

export function appendTagDraft(tags, draft) {
  const additions = draft.split(separators).map(tag => tag.trim()).filter(Boolean);
  if (!additions.length) return tags;
  return [...tags, ...new Set(additions.filter(tag => !tags.includes(tag)))];
}
