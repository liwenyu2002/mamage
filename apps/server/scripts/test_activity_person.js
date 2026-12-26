const assert = require('node:assert/strict');
const { test } = require('node:test');
const { sandbox, addPhotoFields } = require('./test_activity_assets_mysql');

const { forPerson } = require('../lib/activity_person');
const { withTransaction } = require('../lib/db_transaction');
const workspace = { userId: 7, orgId: 10, enabled: true, unitId: 20, role: 'manager' };
const ctx = { workspace, scope: '10:20' };

test('person selectors and workspace permissions fail closed before any person lookup', async () => {
  for (const value of ['', undefined, null, 0, '01', '-1', '1e2', '1,2', ['1'], {}, '9007199254740992']) {
    await assert.rejects(forPerson(null, ctx, value), { code: 'INVALID_ID', status: 400 });
  }
  for (const overrides of [{ role: 'viewer' }, { role: 'unknown' }, { unitId: 30 }, { orgId: 11 },
    { unitId: null }, { enabled: false }]) {
    await assert.rejects(forPerson(null, { ...ctx, workspace: { ...workspace, ...overrides } }, 1), { status: 403 });
  }
  const db = { async query(sql) {
    if (sql.includes('role_permissions')) return [[{}]];
    if (sql.includes('face_search_grants')) return [[{ college_wide: 0, can_manage: 1 }]];
    assert.fail(sql);
  } };
  await assert.rejects(forPerson({ query: async () => [[]] }, ctx, 1), { code: 'forbidden' });
  for (const ownPhotosOnly of [false, true]) {
    await assert.rejects(forPerson(db, { ...ctx, workspace: { ...workspace, ownPhotosOnly } }, 1),
      { code: 'FACE_SEARCH_GRANT_REQUIRED' });
  }
});

test('limits never return partial event counts or query reports for omitted events', async () => {
  let albums, reportIds;
  const db = { async query(sql, params) {
    if (sql.includes('role_permissions')) return [[{}]];
    if (sql.includes('face_search_grants')) return [[{ college_wide: 1 }]];
    if (sql.includes('photo_faces')) return [albums.slice(0, params.at(-1))];
    if (sql.includes('activity_assets')) {
      reportIds = params[1];
      return [[]];
    }
    assert.fail(sql);
  } };
  albums = Array.from({ length: 41 }, (_, i) => ({ eventId: i + 1, projectId: 1, photoCount: '2' }));
  const limited = await forPerson(db, ctx, '1');
  assert.equal(limited.events.length, 40);
  assert.deepEqual(reportIds, Array.from({ length: 40 }, (_, i) => i + 1));
  assert.equal(limited.truncated, true);
  albums = [albums[0], ...Array.from({ length: 200 }, (_, i) => ({ eventId: 100, projectId: i + 1, photoCount: 1 }))];
  const split = await forPerson(db, ctx, 1);
  assert.deepEqual(split.events.map(e => [e.id, e.photoCount]), [[1, 2]]);
  assert.equal(split.truncated, true);
  assert.deepEqual(reportIds, [1]);
});

async function seed(db) {
  await addPhotoFields(db);
  await db.query(`CREATE TABLE users (id INT PRIMARY KEY, organization_id INT, role VARCHAR(32));
    CREATE TABLE role_permissions (role VARCHAR(32), permission VARCHAR(64));
    CREATE TABLE face_search_grants (organization_id INT, user_id INT, college_wide INT, can_manage INT);
    INSERT INTO users VALUES (7,10,'editor');
    INSERT INTO role_permissions VALUES ('editor','photos.view');
    INSERT INTO face_search_grants VALUES (10,7,1,0);
    CREATE TABLE face_persons (id INT PRIMARY KEY, organization_id INT, name VARCHAR(50), status VARCHAR(16), merged_into INT);
    INSERT INTO face_persons VALUES (1,10,'同名','active',NULL),(2,10,'同名','active',NULL),(3,11,'同名','active',NULL);
    CREATE TABLE photo_faces (id INT PRIMARY KEY, photo_id INT, project_id INT, organization_id INT,
      person_id INT, status VARCHAR(32), extra JSON);
    CREATE TABLE face_identity_feedback (face_id INT, photo_id INT, organization_id INT, person_id INT, sample_kind VARCHAR(16));
    INSERT INTO photos (id,project_id,timeline_section_id) VALUES
      (10,1,11),(11,1,11),(12,1,12),(13,2,21),(14,1,12),(15,1,12),(16,1,12),(17,1,12),(18,1,12),(19,1,12);
    UPDATE photos SET type='video' WHERE id=15;
    UPDATE photos SET unit_id=30 WHERE id=16;
    UPDATE photos SET organization_id=11 WHERE id=17;
    INSERT INTO photo_faces VALUES
      (1,10,1,10,1,'confirmed',NULL),(2,10,1,10,1,'confirmed',NULL),(3,11,1,10,1,'confirmed',NULL),
      (4,12,1,10,2,'confirmed',NULL),(5,13,2,10,1,'confirmed',NULL),(6,14,1,10,1,'suspect',NULL),
      (7,15,1,10,1,'confirmed',NULL),(8,16,1,10,1,'confirmed',NULL),(9,17,1,10,1,'confirmed',NULL),
      (10,18,1,10,1,'confirmed',JSON_OBJECT('clusterDecision','strong_match')),(11,19,1,10,1,'confirmed',NULL);
    INSERT INTO face_identity_feedback SELECT id,photo_id,organization_id,person_id,'explicit' FROM photo_faces WHERE id<>10;
    UPDATE face_identity_feedback SET sample_kind='group' WHERE face_id=3;
    UPDATE face_identity_feedback SET sample_kind='inherited' WHERE face_id=5;
    UPDATE face_identity_feedback SET person_id=2 WHERE face_id=11;
    INSERT INTO activity_events (id,scope_key,name,event_date,created_by) VALUES
      (1,'10:20','主场','2026-01-02',7),(2,'10:20','整册','2026-01-01',7),(3,'10:20','同名',NULL,7),
      (4,'10:20','受限',NULL,7),(5,'10:30','跨域',NULL,7),(6,'10:20','跨组',NULL,7),
      (7,'10:20','跨组织',NULL,7),(8,'10:20','解绑',NULL,7),(9,'10:20','错误环节',NULL,7);
    INSERT INTO activity_albums (event_id,project_id,section_id,detached) VALUES
      (1,1,11,0),(1,2,21,0),(2,1,NULL,0),(2,2,NULL,0),(2,4,NULL,1),(3,1,12,0),
      (4,1,NULL,0),(4,4,NULL,0),(5,1,NULL,0),(6,1,NULL,0),(6,3,NULL,0),
      (7,1,NULL,0),(7,5,NULL,0),(8,1,NULL,1),(9,1,21,0);
    INSERT INTO activity_assets (id,event_id,title,channel,source_url,url_hash,state,article_id,revision_id,published_at) VALUES
      (1,1,'报道','公众号','https://example.test/a','a','linked',1,1,'2026-01-03'),
      (2,1,'待定','网站','b','b','pending',NULL,NULL,NULL),
      (3,1,'排除','网站','c','c','excluded',NULL,NULL,NULL),
      (4,1,'跨域','网站','d','d','linked',2,2,NULL),
      (5,2,'无效版本','网站','e','e','linked',1,2,NULL),
      (6,3,'同名','网站','f','f','linked',NULL,NULL,NULL),
      (7,4,'秘密','网站','g','g','linked',NULL,NULL,NULL);`);
}

test('sandbox: trusted photos, sections, all album permissions, confirmed revisions and revocation', {
  skip: !process.env.MAMAGE_ACTIVITY_TEST_SOCKET && 'Set MAMAGE_ACTIVITY_TEST_SOCKET to a local test socket',
}, () => sandbox(async (db, base) => {
  await seed(db);
  await db.query(`CREATE TABLE organization_access_audit (organization_id INT, unit_id INT, user_id INT,
    action VARCHAR(64), resource_type VARCHAR(40), resource_id INT)`);
  const endpoint = base + '/api/activity-assets/events?personId=1';
  const read = (personId = '1') => withTransaction(db, conn => forPerson(conn, ctx, personId));
  assert.deepEqual(await (await fetch(endpoint)).json(), await read());
  const [audit] = await db.query('SELECT action, resource_type, resource_id, unit_id, user_id FROM organization_access_audit');
  assert.deepEqual(audit, [{ action: 'face.search', resource_type: 'person', resource_id: 1, unit_id: 20, user_id: 7 }]);
  const first = { projectId: 1, title: '零一大讲堂', sectionId: 11, sectionName: '第16期' };
  const second = { projectId: 2, title: '会务相册', sectionId: 21, sectionName: '其他环节' };
  const whole = album => ({ ...album, sectionId: null, sectionName: null });
  assert.deepEqual(await read(), { events: [
    { id: 1, name: '主场', date: '2026-01-02', albums: [first, second], photoCount: 3,
      reports: [{ id: 1, title: '报道', url: 'https://example.test/a', channel: '公众号', publishedAt: '2026-01-03' }] },
    { id: 2, name: '整册', date: '2026-01-01', albums: [whole(first), whole(second)], photoCount: 3, reports: [] },
  ] });
  assert.deepEqual((await read(2)).events.map(e => [e.id, e.albums.map(a => a.projectId)]), [[2, [1]], [3, [1]]]);
  for (const id of [3, 999]) assert.deepEqual(await read(id), { events: [] });

  // Even a large number of inaccessible events must not influence truncation.
  await db.query('INSERT INTO activity_events (id,scope_key,name,created_by) VALUES ?',
    [Array.from({ length: 201 }, (_, i) => [100 + i, '10:20', '隐藏', 7])]);
  await db.query('INSERT INTO activity_albums (event_id,project_id) VALUES ?',
    [Array.from({ length: 201 }, (_, i) => [[100 + i, 1], [100 + i, 4]]).flat()]);
  const visible = await read();
  assert.equal(visible.truncated, undefined);
  assert.deepEqual(visible.events.map(e => e.id), [1, 2]);
  await db.query('DELETE FROM project_timeline_sections WHERE id=11');
  assert.deepEqual((await read()).events.map(e => [e.id, e.photoCount]), [[1, 1], [2, 3]]);
  await db.query('UPDATE projects SET restricted_to_user_id=8 WHERE id=2');
  assert.deepEqual(await read(), { events: [] });
  await db.query('UPDATE projects SET restricted_to_user_id=7 WHERE id=2');
  await db.query(`INSERT INTO activity_assets (event_id,title,channel,source_url,url_hash,state) VALUES ?`,
    [Array.from({ length: 11 }, (_, i) => [2, '报道', '网站', 'https://example.test/' + i, String(i), 'linked'])]);
  const limited = await read();
  assert.equal(limited.truncated, true);
  assert.equal(limited.events[1].reports.length, 10);
  assert.equal(limited.events[1].reports[0].id, 18);

  await db.query('UPDATE face_persons SET merged_into=2 WHERE id=1');
  assert.deepEqual(await read(), { events: [] });
  await db.query("UPDATE face_persons SET merged_into=NULL,status='archived' WHERE id=1");
  assert.deepEqual(await read(), { events: [] });
  await db.query('DELETE FROM face_search_grants');
  assert.equal((await fetch(endpoint)).status, 403);
  await assert.rejects(read(), { status: 403, code: 'FACE_SEARCH_GRANT_REQUIRED' });
  await db.query('DELETE FROM role_permissions');
  await assert.rejects(read(), { status: 403, code: 'forbidden' });
}));
