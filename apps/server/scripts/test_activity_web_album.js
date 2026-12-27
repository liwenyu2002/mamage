const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sandbox, addPhotoFields, activityDbTest } = require('./test_activity_assets_mysql');
const { albumSample, albumDay } = require('../lib/queries/activity_web_album');
const { createAlbumSample, reviewContext } = require('../lib/activity_web_sample');
const { readRefs } = require('../lib/activity_web_context');

const job = { scope: '10:20', projectId: 1, sectionId: null };
const ids = rows => rows.map(row => row.id);

test('checking old evidence loads only missing IDs and defers rotation until comparison', async () => {
  const photo = id => ({ id, thumbUrl: 'fixture-' + id, photoVersion: 1 });
  const base = Array.from({ length: 256 }, (_, i) => photo(i + 1));
  const evidence = [{ mediaVersion: 1, pins: [[1, 1], [301, 1], [302, 1]] },
    { mediaVersion: 1, pins: [[303, 1]] }];
  for (const mode of ['same', 'subset', 'direct']) {
    const calls = [];
    const db = { async query(sql, params) {
      if (Array.isArray(params.at(-1))) {
        calls.push(params.at(-1));
        return [[photo(301), photo(303)]]; // 302 has been deleted.
      }
      calls.push('rotate');
      return [[...base.slice(1), photo(257)]];
    } };
    const album = createAlbumSample(db, { ...job, round: 1 }, base);
    if (mode !== 'direct') {
      const context = await album.context(evidence);
      assert.deepEqual(calls, [[301, 302, 303]]);
      assert.deepEqual([...context.byId.keys()], [...ids(base), 301, 303]);
      assert.equal(album.base.byId.size, 256);
    }
    const gallery = await album.gallery(mode === 'subset' ? evidence.slice(0, 1) : evidence);
    assert.deepEqual(calls, [[301, 302, 303], 'rotate']);
    assert.ok(ids(gallery.photos).includes(301));
    assert.equal(ids(gallery.photos).includes(303), mode !== 'subset');
    assert.equal(gallery.context.byId.has(302), false);
    assert.equal(gallery.context.byId.has(303), mode !== 'subset');
    assert.equal(await album.gallery(), gallery);
  }
});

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
  assert.deepEqual(rows.map(row => row.sectionTotal), [2, 2, 1, 1, 1]);
  assert.deepEqual(rows.map(({ photoVersion, legacyPhotoVersion, sectionTotal, ...row }) => row), [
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
  const next = ids(await albumSample(db, job, { round: 1 }));
  assert.equal(next.length, 256);
  assert.equal(new Set(next).size, 256);
  assert.ok(next.every(id => id >= 1 && id <= 300));
  assert.equal(new Set([...ids(rows), ...next]).size, 300);
  for (const round of [0, -1, 1.5, '1', true, NaN, Infinity]) {
    assert.deepEqual(ids(await albumSample(db, job, { round })), ids(rows));
  }
  assert.deepEqual(ids(await albumSample(db, { ...job, round: 1 })), ids(rows));
  await db.query('UPDATE photos SET timeline_section_id=11');
  assert.deepEqual(ids(await albumSample(db, { ...job, sectionId: 11 })), ids(rows));
}));

test('16 repeatable samples span the timeline and cover all 3943 photos in the selected section', activityDbTest, () => sandbox(async db => {
  await addPhotoFields(db);
  const section = { ...job, sectionId: 11 };
  await db.query('INSERT INTO photos(id,project_id,timeline_section_id) VALUES ?',
    [Array.from({ length: 3943 }, (_, i) => [i + 1, 1, 11])]);
  await db.query(`INSERT INTO photos(id,project_id,timeline_section_id,unit_id) VALUES
    (3944,1,12,20),(3945,2,21,20),(3946,1,11,30)`);
  const seen = new Set();
  for (let round = 0; round < 16; round++) {
    const sampled = await albumSample(db, section, { round });
    const picks = ids(sampled);
    assert.equal(createAlbumSample(db, { ...section, round }, sampled).illustrationRound, 0);
    assert.equal(createAlbumSample(db, { ...section, round: round + 16 }, sampled).illustrationRound, 1);
    assert.equal(picks.length, 256);
    assert.equal(new Set(picks).size, 256);
    assert.ok(picks.every(id => id >= 1 && id <= 3943));
    assert.equal(new Set(picks.map(id => Math.floor((id - 1) * 32 / 3943))).size, 32);
    if (round === 1) assert.deepEqual(ids(await albumSample(db, section, { round })), picks);
    for (const id of picks) seen.add(id);
  }
  assert.equal(seen.size, 3943);
}));

test('large sections share the budget and retain their endpoints alongside tiny sections', activityDbTest, () => sandbox(async db => {
  await addPhotoFields(db);
  await db.query(`INSERT INTO project_timeline_sections(id,project_id,name) VALUES (13,1,'合影');
    INSERT INTO photos(id,project_id,timeline_section_id) VALUES ?`, [[
    ...Array.from({ length: 900 }, (_, i) => [i + 1, 1, 11]),
    ...Array.from({ length: 300 }, (_, i) => [i + 901, 1, 12]),
    [1201, 1, 13], [1202, 1, 13], [1203, 1, 13], [1204, 1, null],
  ]]);
  await db.query("UPDATE photos SET thumb_url=CONCAT('thumb-',id) WHERE project_id=1");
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
  const rotated = await albumSample(db, job, { round: 1 });
  assert.equal(rotated.length, 256);
  assert.deepEqual(ids(rotated.slice(-4)), [1201, 1202, 1203, 1204]);
  for (const section of [11, 12]) {
    const part = ids(rotated.filter(row => row.sectionId === section));
    assert.equal(new Set(part).size, 126);
    assert.notDeepEqual(part, ids(rows.filter(row => row.sectionId === section)));
  }
  const taken = new Set([...ids(rows), ...ids(rotated)]);
  const offSample = (await albumSample(db, job, { round: 2 })).filter(row => !taken.has(row.id));
  const pins = [11, 12].flatMap(section => offSample.filter(p => p.sectionId === section).slice(0, 3).map(p => [p.id, 0]));
  assert.equal(pins.length, 6);
  const evidence = [{ mediaVersion: 1, pins }];
  const sample = createAlbumSample(db, { ...job, round: 1 }, rows);
  const { photos } = await sample.gallery(evidence);
  assert.equal(new Set(ids(photos)).size, 256);
  assert.deepEqual(ids(photos.slice(-4)), [1201, 1202, 1203, 1204]);
  assert.ok(pins.every(([id]) => photos.some(p => p.id === id)));
  const [outside, valid] = pins;
  await db.query('UPDATE photos SET project_id=2 WHERE id=?', [outside[0]]);
  const reviewed = await reviewContext(db, job, rows, null, [
    ...evidence, { mediaVersion: 1, pins: [['123', 0], [null, 0]] }, null,
  ]);
  assert.equal(reviewed.byId.has(outside[0]), false);
  assert.ok(reviewed.byId.has(valid[0]));
  assert.equal(reviewed.byId.size, sample.base.byId.size + 5);
  assert.deepEqual(readRefs(reviewed, { ...evidence[0], refs: ['invalid'], versions: [0] }), []);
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
  assert.deepEqual(ids(await albumSample(db, job, { round: 0 })), ids(rows));
  const next = await albumSample(db, job, { round: 1 });
  assert.ok(next.length <= 256);
  const covered = new Set([...rows, ...next].map(row => row.sectionId));
  assert.deepEqual(covered, new Set(sections.map(([id]) => id)));
  const omitted = sections.find(([id]) => !rows.some(row => row.sectionId === id))[0];
  await db.query('DELETE FROM photos WHERE timeline_section_id=? AND id<>?', [omitted, omitted * 10 + 1]);
  assert.ok(ids(await albumSample(db, job)).includes(omitted * 10 + 1));
}));

test('whole-album date uses photo counts while visual sampling stays balanced across sections', activityDbTest, () => sandbox(async db => {
  await addPhotoFields(db);
  const major = '2026-06-01', minor = '2026-06-08';
  await db.query('INSERT INTO project_timeline_sections(id,project_id,name) VALUES ?',
    [Array.from({ length: 10 }, (_, i) => [100 + i, 1, '合成环节' + i])]);
  await db.query('INSERT INTO photos(id,project_id,timeline_section_id,thumb_url,capture_time) VALUES ?',
    [Array.from({ length: 1080 }, (_, i) => [i + 1, 1, i < 900 ? 100 : 101 + Math.floor((i - 900) / 20),
      'fixture-' + i, i < 900 ? major : minor])]);
  const sample = await albumSample(db, job);
  assert.equal(sample.length, 256);
  assert.equal(sample.filter(photo => photo.day === minor).length, 180);
  assert.equal(await albumDay(db, job), major);
  assert.equal(await albumDay(db, { ...job, sectionId: 101 }), minor);
}));

test('date votes only count distinct eligible media in the selected workspace and scope', activityDbTest, () => sandbox(async db => {
  await addPhotoFields(db);
  const day = '2026-06-01', other = '2026-06-02';
  await db.query(`INSERT INTO photos(id,project_id,timeline_section_id,thumb_url,url,capture_time,organization_id,unit_id,type)
    VALUES (1,1,11,'a.jpg',NULL,?,10,20,'image'),(2,1,11,NULL,'b.jpg',?,10,20,'image'),
      (3,1,11,'c.jpg',NULL,?,10,20,'image'),(4,1,11,'missing-date.jpg',NULL,NULL,10,20,'image'),
      (5,1,11,'a.jpg',NULL,?,10,20,'image'),(6,1,11,'video.jpg','clip.mp4',?,10,20,'image'),
      (7,1,11,'other-org.jpg',NULL,?,11,20,'image'),(8,1,11,'other-unit.jpg',NULL,?,10,30,'image'),
      (9,1,21,'foreign-section.jpg',NULL,?,10,20,'image'),(10,2,21,'other-album.jpg',NULL,?,10,20,'image')`,
  [day, day, day, day, other, other, other, other, other]);
  assert.equal(await albumDay(db, job), day);
  assert.equal(await albumDay(db, { ...job, sectionId: 21 }), null);
  assert.equal(await albumDay(db, { ...job, scope: '10:30' }), null);
  await db.query('UPDATE photos SET capture_time=? WHERE id=5', [other]);
  assert.equal(await albumDay(db, job), null, 'conflicting thumbnail copies do not vote');
  await db.query('UPDATE photos SET capture_time=? WHERE id=5', [day]);
  await db.query("INSERT INTO photos(id,project_id,thumb_url,type) VALUES(11,1,'unknown.jpg','image')");
  assert.equal(await albumDay(db, job), null, 'undated eligible photos count toward the threshold');
  assert.equal(await albumDay(db, { ...job, sectionId: 11 }), day);
}));
