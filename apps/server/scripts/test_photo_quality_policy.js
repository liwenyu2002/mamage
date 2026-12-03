const assert = require('node:assert/strict');
const { test } = require('node:test');
const { qualityFilter } = require('../lib/photo_quality_policy');
const { readPhotoTags } = require('../lib/photo_tags');
const { photoQualityTier } = require('../lib/editor_shared/photoQuality.mjs');

const fixtures = [
  [1, 40, []], [2, 41, ['AI medium']], [3, 54, ['AI medium']], [4, 55, []], [5, 74, []],
  [6, 75, []], [7, 45, ['AI rejected']], [8, null, []], [9, null, ['AI recommended']],
  [10, 80, ['AI rejected', 'AI recommended']], [11, 50, ['不推荐']], [12, 54, ['中等']],
  [13, 60, ['不推荐背景']], [14, 62, ['推荐']], [15, null, ['推荐']],
  [16, 42, ['AI recommended','推荐'], 'rejected'], [17, 80, ['AI rejected'], 'recommended'],
  [18, 63, ['AI medium'], 'unknown'], [19, 92, '校园活动，AI rejected；推荐'],
  [20, 80, '["中等","推荐"]'], [21, 80, '夜景,不推荐背景'], [22, null, ['夜景，AI rejected']],
  [23, null, 'AI recommended'], [24, 87, '夜景\nAI rejected'],
];
const expected = {
  rejected: [1, 7, 10, 11, 16, 19, 24],
  medium: [2, 3, 4, 5, 12, 13, 14, 18, 20],
  recommended: [6, 9, 17, 21, 23],
};

if (require.main === module) test('album classifications preserve defect labels, ties and unknown evaluations', () => {
  for (const [label, ids] of Object.entries(expected)) {
    assert.deepEqual(fixtures.filter(([, score, tags, tier]) =>
      photoQualityTier(tier, readPhotoTags(tags), score) === label).map(([id]) => id), ids);
  }
});

// Run the complete partition against the same MySQL JSON types as the search endpoint.
async function verifyPhotoQualitySql(pool) {
  const conn = await pool.getConnection();
  try {
    await conn.query('CREATE TEMPORARY TABLE quality_examples (id INT PRIMARY KEY, ai_score INT, tags JSON, ai_quality JSON)');
    await conn.query('INSERT INTO quality_examples VALUES ?', [fixtures.map(([id, score, tags, tier]) =>
      [id, score, JSON.stringify(tags), tier ? JSON.stringify({ tier }) : null])]);
    for (const [label, ids] of Object.entries(expected)) {
      const filter = qualityFilter(label);
      const [rows] = await conn.query('SELECT id FROM quality_examples p WHERE ' + filter.sql + ' ORDER BY id', filter.params);
      assert.deepEqual(rows.map(row => row.id), ids);
    }
  } finally {
    try { await conn.query('DROP TEMPORARY TABLE IF EXISTS quality_examples'); }
    finally { conn.release(); }
  }
}
module.exports = { verifyPhotoQualitySql };
