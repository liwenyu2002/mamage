// Drivers can return a JSON array, serialized JSON, or the text of a legacy string value.
function readPhotoTags(value, fallback = []) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    const decoded = JSON.parse(value);
    if (Array.isArray(decoded)) return decoded;
    if (typeof decoded === 'number') return [value.trim()];
    if (typeof decoded !== 'string') return fallback;
    value = decoded;
  } catch { /* Plain text from an older import. */ }
  return value.split(/[,，;；\r\n]/).map(tag => tag.trim()).filter(Boolean);
}

// Calls supply a trusted table alias and bind the tag and its delimited-text pattern.
function exactPhotoTag(alias, tag) {
  const column = `${alias}.tags`;
  const text = `JSON_UNQUOTE(${column})`;
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    sql: `CASE WHEN JSON_TYPE(${column}) = 'STRING' THEN
            CASE WHEN JSON_VALID(${text}) THEN COALESCE(JSON_CONTAINS(${text}, JSON_QUOTE(?)), 0)
                 ELSE ${text} REGEXP ? END
          ELSE COALESCE(JSON_CONTAINS(${column}, JSON_QUOTE(?)), 0) END`,
    params: [tag, `(^|[,，;；\r\n])[[:space:]]*${escaped}[[:space:]]*($|[,，;；\r\n])`, tag],
  };
}

module.exports = { readPhotoTags, exactPhotoTag };
