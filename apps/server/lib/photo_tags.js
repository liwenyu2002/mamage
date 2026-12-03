const { decodePhotoTags } = require('./editor_shared/photoTags.mjs');

function readPhotoTags(value, fallback = []) {
  const tags = decodePhotoTags(value);
  return Array.isArray(tags) ? tags : fallback;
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
