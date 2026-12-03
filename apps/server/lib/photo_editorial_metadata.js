const { automaticTags } = require('./college_window_policy');

// MySQL evaluates assignments in a single-table UPDATE from left to right.
// Claim an empty, unowned field before writing. A populated legacy field keeps its unknown source.
function automaticDescriptionUpdate(description) {
  if (!description) return { sql: 'description = description', params: [] };
  return {
    sql: `description_source = IF(description_source IS NULL AND NULLIF(TRIM(description), '') IS NULL, 'ai', description_source),
          description = IF(description_source = 'ai', ?, description)`,
    params: [description],
  };
}

function automaticTagUpdate(generated) {
  if (!generated) return { sql: 'tags = tags', params: [] };
  const tags = automaticTags(generated);
  return {
    sql: `tags_source = IF(tags_source IS NULL AND COALESCE(JSON_LENGTH(tags), 0) = 0, 'ai', tags_source),
          tags = IF(tags_source = 'ai', ${tags.sql}, tags)`,
    params: tags.params,
  };
}

module.exports = { automaticDescriptionUpdate, automaticTagUpdate };
