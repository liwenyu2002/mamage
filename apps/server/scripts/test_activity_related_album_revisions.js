const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { crc32 } = require('node:zlib');
const { photoRevisions } = require('../lib/queries/activity_related_albums');

test('scoped photo revision detects changed evidence with the existing photo columns', async t => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.function('CRC32', value => crc32(value));
  sqlite.aggregate('BIT_XOR', { start: 0, step: (value, next) => (value ^ next) >>> 0 });
  sqlite.function('DATEDIFF', (value, anchor) => value && (Date.parse(value) - Date.parse(anchor)) / 86400000);
  sqlite.function('SUBSTRING_INDEX', (value, separator, count) => value?.split(separator).slice(0, count).join(separator));
  sqlite.function('regexp', (pattern, value) => Number(new RegExp(pattern).test(value)));
  sqlite.exec(`
    CREATE TABLE projects (id INTEGER, organization_id INTEGER, unit_id INTEGER, restricted_to_user_id INTEGER);
    INSERT INTO projects VALUES (2,10,20,NULL),(3,10,20,NULL),(4,10,20,7),(5,11,20,NULL);
    CREATE TABLE project_timeline_sections (id INTEGER, project_id INTEGER);
    INSERT INTO project_timeline_sections VALUES (7,2);
    CREATE TABLE photos (id INTEGER, project_id INTEGER, organization_id INTEGER, unit_id INTEGER,
      timeline_section_id INTEGER, thumb_url TEXT, capture_time TEXT, url TEXT, type TEXT, playback_url TEXT, activity_media_version INTEGER);
    INSERT INTO photos VALUES
      (21,2,10,20,7,'thumb21','2026-04-03','/photo.jpg',NULL,NULL,0),
      (22,2,10,20,NULL,'thumb22','2026-04-02','/photo.jpg',NULL,NULL,0),
      (23,2,10,30,NULL,'wrong unit','2026-04-03','/photo.jpg',NULL,NULL,0),
      (24,2,10,20,NULL,'old','2025-04-01','/photo.jpg',NULL,NULL,0),
      (25,2,10,20,99,'wrong section','2026-04-03','/photo.jpg',NULL,NULL,0),
      (26,2,10,20,NULL,'video','2026-04-03','/video.mp4',NULL,NULL,0),
      (31,3,10,20,NULL,'thumb31',NULL,'/photo.jpg',NULL,NULL,0),
      (41,4,10,20,NULL,'restricted','2026-04-03','/photo.jpg',NULL,NULL,0),
      (51,5,11,20,NULL,'wrong org','2026-04-03','/photo.jpg',NULL,NULL,0);
  `);
  const db = { async query(query, params) {
    const arrays = params.filter(Array.isArray);
    let index = 0;
    const sql = query.replaceAll('IN (?)', () => 'IN (' + arrays[index++].map(() => '?').join(',') + ')');
    return [sqlite.prepare(sql).all(...params.flat())];
  } };
  const read = () => photoRevisions(db, { workspace: { orgId: 10, unitId: 20 } }, [2, 3, 4, 5],
    { anchor: '2026-04-03', before: 3, after: 3, dated: [3] });
  const first = await read();
  assert.deepEqual([...first].map(([id, row]) => [id, row.count]), [[2, 2], [3, 1]]);
  sqlite.exec("UPDATE photos SET thumb_url='replaced' WHERE id=22");
  const replaced = await read();
  assert.notDeepEqual(replaced.get(2), first.get(2));
  assert.deepEqual(replaced.get(3), first.get(3));
  sqlite.exec("UPDATE photos SET url='replacement.jpg',activity_media_version=1 WHERE id=22");
  const replacedOriginal = await read();
  assert.notDeepEqual(replacedOriginal.get(2), replaced.get(2));
  assert.deepEqual(replacedOriginal.get(3), replaced.get(3));
  sqlite.exec('UPDATE photos SET project_id=3 WHERE id=22');
  assert.deepEqual([...(await read())].map(([id, row]) => [id, row.count]), [[2, 1], [3, 2]]);
});
