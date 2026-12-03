const { exactPhotoTag } = require('./photo_tags');
const { REJECT_MAX, RECOMMEND_MIN, tierTags } = require('./editor_shared/photoQuality.mjs');

function qualityFilter(label, alias = 'p') {
  if (!Object.hasOwn(tierTags, label)) throw new Error('INVALID_QUALITY_LABEL');
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error('INVALID_SQL_ALIAS');
  const params = [Object.keys(tierTags)];
  const legacy = Object.entries(tierTags).map(([tier, tags]) => {
    const checks = tags.map(tag => exactPhotoTag(alias, tag));
    for (const check of checks) params.push(...check.params);
    return `WHEN (${checks.map(check => check.sql).join(' OR ')}) THEN '${tier}'`;
  });
  const tier = `${alias}.ai_quality ->> '$.tier'`;
  return {
    sql: `(CASE WHEN ${tier} IN (?) THEN ${tier}
      ${legacy.join(' ')}
      WHEN ${alias}.ai_score IS NULL THEN NULL
      WHEN ${alias}.ai_score <= ${REJECT_MAX} THEN 'rejected'
      WHEN ${alias}.ai_score >= ${RECOMMEND_MIN} THEN 'recommended'
      ELSE 'medium' END = ?)`,
    params: [...params, label],
  };
}

module.exports = { qualityFilter };
