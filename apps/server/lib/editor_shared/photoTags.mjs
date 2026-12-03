export function splitTagText(text) {
  return text.split(/[,，;；\r\n]+/).map(tag => tag.trim()).filter(Boolean);
}

// Keep native arrays intact, including punctuation inside a single tag.
export function decodePhotoTags(input) {
  if (typeof input !== 'string') return input;
  if (!input.trim()) return null;
  let value;
  try { value = JSON.parse(input); } catch { value = input; }
  if (typeof value === 'string') return splitTagText(value);
  return typeof value === 'number' ? [input.trim()] : value;
}

export function photoTagStrings(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(item => typeof item === 'string' || typeof item === 'number')
    .map(item => String(item).trim()).filter(Boolean);
}

export function withEditorPick(tags, picked) {
  const isPick = tag => typeof tag === 'string' && tag.trim() === '推荐';
  if (tags.some(isPick) === picked) return tags;
  return picked ? [...tags, '推荐'] : tags.filter(tag => !isPick(tag));
}
