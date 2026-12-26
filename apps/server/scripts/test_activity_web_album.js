const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sandbox, addPhotoFields, activityDbTest } = require('./test_activity_assets_mysql');
const { albumSample } = require('../lib/queries/activity_web_album');

const job = { scope: '10:20', projectId: 1, sectionId: null };
const ids = rows => rows.map(row => row.id);

test('small albums keep timeline order, capture dates and bounded sample fields and the photo revision', activityDbTest, () => sandbox(async db => {
  await addPhotoFields(db);
  assert.deepEqual(await albumSample(db, job), []);
  const text = '讲'.repeat(511) + '座';
  await db.query(`UPDATE projects SET event_date='2026-01-01' WHERE id=1;
    UPDATE project_timeline_sections SET sort_order=2, section_time='2026-01-02' WHERE id=11;
    INSERT INTO project_timeline_sections(id,project_id,name,sort_order) VALUES(13,1,'闭幕',2);
    INSERT INTO photos(id,project_id,timeline_section_id,capture_time,thumb_url,url,ocr_text) VALUES
      (1,1,NULL,NULL,NULL,'original.jpg',NULL),
      (2,1,13,NULL,NULL,NULL,NULL),
      (3,1,11,NULL,NULL,NULL,'短文'),
      (9,1,12,'2025-12-31','thumb.jpg','full.jpg',?),
      (8,1,12,'2026-01-03',NULL,NULL,NULL)`, [text + '截断']);
  const rows = await albumSample(db, job);
  assert.ok(rows.every(row => Number.isSafeInteger(row.photoVersion) && row.photoVersion > 0));
  assert.deepEqual(rows.map(({ photoVersion, legacyPhotoVersion, ...row }) => row), [
    { id: 8, thumbUrl: null, sectionId: 12, sectionName: '第13期', day: '2026-01-03', ocrText: null },
    { id: 9, thumbUrl: 'thumb.jpg', sectionId: 12, sectionName: '第13期', day: '2025-12-31', ocrText: text },
    { id: 3, thumbUrl: null, sectionId: 11, sectionName: '第16期', day: null, ocrText: '短文' },
    { id: 2, thumbUrl: null, sectionId: 13, sectionName: '闭幕', day: null, ocrText: null },
    { id: 1, thumbUrl: null, sectionId: null, sectionName: null, day: null, ocrText: null },
  ]);
  assert.deepEqual(await albumSample(db, { ...job, sectionId: 12 }), rows.slice(0, 2));
}));

test('album and photo workspace, privacy, media and current section ownership are checked together', activityDbTest, () => sandbox(async db => {
  await addPhotoFields(db);
  await db.query(`INSERT INTO photos(id,project_id,timeline_section_id,organization_id,unit_id) VALUES
      (1,1,11,10,20),(2,1,12,10,20),(3,1,NULL,10,20),(4,1,21,10,20),(5,2,21,10,20),
      (6,1,11,11,20),(7,1,11,10,30),(8,1,11,10,NULL),
      (9,3,NULL,10,20),(10,4,NULL,10,20),(11,5,NULL,10,20);
    INSERT INTO photos(id,project_id,timeline_section_id,type,url,playback_url) VALUES
      (12,1,11,'video','poster.jpg',NULL),(13,1,11,'video/mp4',NULL,NULL),
      (14,1,11,'normal','movie.MOV?frame=1',NULL),(15,1,11,NULL,'poster.jpg','stream.m3u8'),
      (16,1,11,'image','photo.jpg','preview.webp'),(17,1,11,'audio','audio.mp3',NULL),
      (18,1,11,'document','slides.pdf',NULL)`);
  assert.deepEqual(ids(await albumSample(db, job)), [1, 16, 2, 3]);
  assert.deepEqual(ids(await albumSample(db, { ...job, sectionId: 11 })), [1, 16]);
  for (const projectId of [3, 4, 5]) assert.deepEqual(await albumSample(db, { ...job, projectId }), []);
  for (const scope of ['11:20', '10:30', '10:20:30']) assert.deepEqual(await albumSample(db, { ...job, scope }), []);
  await db.query('DELETE FROM project_timeline_sections WHERE id=11');
  for (const sectionId of [11, 21, 0]) assert.deepEqual(await albumSample(db, { ...job, sectionId }), []);
  assert.deepEqual(ids(await albumSample(db, job)), [2, 3]);
}));

test('300 unclassified photos and a single large section span the full album within 256 slots', activityDbTest, () => sandbox(async db => {
  await addPhotoFields(db);
  await db.query('INSERT INTO photos(id, project_id) VALUES ?', [Array.from({ length: 300 }, (_, i) => [i + 1, 1])]);
  const rows = await albumSample(db, job);
  assert.equal(rows.length, 256);
  assert.ok(rows.every(row => row.sectionId === null && row.sectionName === null));
  assert.equal(rows[0].id, 1);
  assert.equal(rows.at(-1).id, 300);
  for (let i = 1; i < rows.length; i++) assert.ok([1, 2].includes(rows[i].id - rows[i - 1].id));
  await db.query('UPDATE photos SET timeline_section_id=11');
  assert.deepEqual(ids(await albumSample(db, { ...job, sectionId: 11 })), ids(rows));
}));

test('large sections share the budget and retain their endpoints alongside tiny sections', activityDbTest, () => sandbox(async db => {
  await addPhotoFields(db);
  await db.query(`INSERT INTO project_timeline_sections(id,project_id,name) VALUES (13,1,'合影');
    INSERT INTO photos(id,project_id,timeline_section_id) VALUES ?`, [[
    ...Array.from({ length: 900 }, (_, i) => [i + 1, 1, 11]),
    ...Array.from({ length: 300 }, (_, i) => [i + 901, 1, 12]),
    [1201, 1, 13], [1202, 1, 13], [1203, 1, 13], [1204, 1, null],
  ]]);
  const rows = await albumSample(db, job);
  assert.equal(rows.length, 256);
  assert.equal(new Set(ids(rows)).size, 256);
  for (const [section, first, last] of [[11, 1, 900], [12, 901, 1200]]) {
    const part = ids(rows.filter(row => row.sectionId === section));
    assert.equal(part.length, 126);
    assert.equal(part[0], first);
    assert.equal(part.at(-1), last);
    assert.ok(part.some(id => Math.abs(id - (first + last) / 2) <= 4));
  }
  assert.deepEqual(ids(rows.slice(-4)), [1201, 1202, 1203, 1204]);
}));

test('over 256 sections get distinct, repeatable picks across the timeline, favoring small sections', activityDbTest, () => sandbox(async db => {
  await addPhotoFields(db);
  const sections = Array.from({ length: 300 }, (_, i) => [100 + i, 1, '环节' + i, i]);
  await db.query('INSERT INTO project_timeline_sections(id,project_id,name,sort_order) VALUES ?', [sections]);
  const photos = sections.flatMap(([id]) => [1, 2, 3].map(n => [id * 10 + n, 1, id]));
  await db.query('INSERT INTO photos(id,project_id,timeline_section_id) VALUES ?', [photos]);
  const rows = await albumSample(db, job);
  assert.equal(new Set(rows.map(row => row.sectionId)).size, 256);
  assert.equal(rows.length, 256);
  assert.ok(rows[0].sectionId < 110 && rows.at(-1).sectionId >= 390);
  assert.ok(rows.every(row => row.id === row.sectionId * 10 + 2));
  assert.deepEqual(ids(await albumSample(db, job)), ids(rows));
  const omitted = sections.find(([id]) => !rows.some(row => row.sectionId === id))[0];
  await db.query('DELETE FROM photos WHERE timeline_section_id=? AND id<>?', [omitted, omitted * 10 + 1]);
  assert.ok(ids(await albumSample(db, job)).includes(omitted * 10 + 1));
}));
