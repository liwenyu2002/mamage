const { articleUrl, checkPublication, isPublishedPlatform } = require('./editor_shared/publication.mjs');

function positiveInteger(value) {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
    ? Number(value) : null;
}

function parsePublication(input) {
  return checkPublication(input).value ?? null;
}

function parseListQuery({ q = '', platform = '', page = '1' }, pageSize) {
  const number = positiveInteger(page);
  if (!number || !Number.isSafeInteger((number - 1) * pageSize) ||
      typeof q !== 'string' || q.length > 2048 || !q.isWellFormed() ||
      (platform !== '' && !isPublishedPlatform(platform))) return null;
  q = q.trim();
  if (/^https?:\/\//i.test(q)) {
    q = articleUrl(q);
    if (!q) return null;
  }
  return { q, platform, page: number };
}

function publicationItem(row, userId) {
  const { id, platform, title, url, publishedOn, body } = row;
  // Match MySQL SUBSTRING's character count without splitting emoji or copying the whole body.
  const excerpt = row.excerpt ?? body.match(/^.{0,120}/su)[0];
  return { id: Number(id), platform, title, url, publishedOn: publishedOn || '',
    canRemove: Number(row.created_by) === userId, excerpt: excerpt.replace(/\s+/g, ' ').trim(),
    ...(body === undefined ? {} : { body }) };
}

module.exports = { positiveInteger, parsePublication, parseListQuery, publicationItem };
