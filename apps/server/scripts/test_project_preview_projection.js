const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { format } = require('mysql2');

const dbFile = require.resolve('../db');
require.cache[dbFile] = { id: dbFile, filename: dbFile, loaded: true, exports: {} };
const { listProjectPreviewPhotos } = require('../lib/queries/projects');
const { createProjectPreviewReader } = require('../lib/project_previews');

function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  // Count evaluations of the thumbnail column, including rows discarded after ranking.
  let reads = 0;
  sql.function('read_thumb', id => { reads++; return `/thumb/${id}.jpg`; });
  sql.function('GREATEST', (a, b) => Math.max(a, b));
  sql.function('SUBSTRING_INDEX', (text, delimiter, count) => text.split(delimiter).slice(0, count).join(delimiter));
  sql.function('REGEXP', (pattern, text) => Number(new RegExp(pattern).test(text)));
  sql.function('JSON_CONTAINS', (json, value) => Number(JSON.parse(json).includes(JSON.parse(value))));
  sql.function('JSON_UNQUOTE', json => json);
  sql.exec(`
    CREATE TABLE source (id INTEGER PRIMARY KEY, project_id INT, organization_id INT, photographer_id INT, type TEXT);
    WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 1200)
      INSERT INTO source SELECT n, 5, 2, 7, 'normal' FROM ids;
    INSERT INTO source VALUES (1201,5,2,7,'video'), (1202,5,2,8,'normal'), (1203,5,3,7,'normal'), (1204,6,2,7,'normal');
    CREATE VIEW photos AS SELECT *, '/' || id || '.jpg' AS url, read_thumb(id) AS thumb_url,
      NULL AS playback_url, '2026-01-01' AS created_at,
      CASE WHEN id = 1 THEN '["合影","推荐"]' ELSE '[]' END AS tags FROM source;
  `);
  const db = { async query(query, params) {
    if (query.includes('FROM ai_image_embeddings')) return [[]];
    return [sql.prepare(format(query.replaceAll('<=>', 'IS'), params)).all()];
  } };
  return { db, reads: () => reads };
}

test('列表只为每册最新照片和额外入选的旧封面读取缩略图', async t => {
  const { db, reads } = fixture(t);
  const photos = await listProjectPreviewPhotos(db, {
    projectIds: [5, 6], orgId: 2, workspace: { ownPhotosOnly: true, userId: 7 },
  });
  assert.deepEqual(photos.map(p => p.id), [1200, 1199, 1198, 1197, 1196, 1195, 1, 1204]);
  assert.equal(photos[6].thumbUrl, '/thumb/1.jpg');
  assert.equal(photos[6].tags, '["合影","推荐"]');
  assert.equal(reads(), photos.length);
});

test('悬停预览只为按时间采样的候选照片读取缩略图', async t => {
  const { db, reads } = fixture(t);
  const { photos, candidateCount } = await createProjectPreviewReader(db)(5, 2, 7);
  assert.equal(candidateCount, 141);
  assert.equal(photos.length, 21);
  assert.equal(photos[0].thumbUrl, '/thumb/1200.jpg');
  assert.equal(photos.at(-1).thumbUrl, '/thumb/10.jpg');
  assert.equal(reads(), candidateCount);
});
