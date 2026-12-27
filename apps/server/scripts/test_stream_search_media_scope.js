const assert = require('node:assert/strict');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const express = require('express');

const secret = 'offline-search-media-scope';
Object.assign(process.env, {
  MEDIA_URL_SECRET: secret, ORGANIZATION_UNITS_ACTIVE: '1',
  IAM_ACCOUNT_GUARD: '1', OIDC_ENABLED: '0', MAMAGE_DISTRIBUTED_RUNTIME: '0',
  SEARCH_VISUAL_ENABLED: '1', SEARCH_VISUAL_USER_IDS: '', SEARCH_VISUAL_ENQUEUE_ENABLED: '0',
  PHOTO_PERSON_OBSERVATIONS_ENABLED: '0',
});

function stub(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

test('stream frames and media links honor the live recipient workspace', async t => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.function('NOW', () => '2026-01-02');
  sqlite.function('GREATEST', (a, b) => Math.max(a, b));
  sqlite.function('SUBSTRING_INDEX', (value, delimiter, count) => value.split(delimiter).slice(0, count).join(delimiter));
  sqlite.function('CHAR_LENGTH', value => value?.length ?? null);
  sqlite.function('LOCATE', (needle, value) => value?.indexOf(needle) + 1 || 0);
  sqlite.function('REGEXP_REPLACE', (value, pattern, replacement) =>
    value?.replace(new RegExp(pattern.replace('[:space:]', '\\s'), 'giu'), replacement) ?? null);
  sqlite.function('CONCAT_WS', { varargs: true }, (separator, ...values) => values.filter(v => v != null).join(separator));
  sqlite.function('regexp', (pattern, value) => Number(new RegExp(pattern).test(value)));
  sqlite.function('IF', (condition, yes, no) => condition ? yes : no);
  sqlite.function('JSON_CONTAINS', (json, value) => Number(JSON.parse(json).includes(JSON.parse(value))));
  sqlite.function('JSON_UNQUOTE', value => value);
  sqlite.function('JSON_SEARCH', { varargs: true }, () => null);
  sqlite.exec(`
    CREATE TABLE photo_video_semantics (photo_id INTEGER, analysis_json TEXT);
    CREATE TABLE users (id INTEGER, role TEXT, organization_id INTEGER, active_unit_id INTEGER,
      view_organization_photos INTEGER, name TEXT, nickname TEXT, student_no TEXT);
    INSERT INTO users VALUES (7,'viewer',1,24,1,'viewer',NULL,NULL);
    CREATE TABLE role_permissions (role TEXT, permission TEXT);
    INSERT INTO role_permissions VALUES ('viewer','photos.view');
    CREATE TABLE iam_user_state (user_id INTEGER, disabled INTEGER, session_version INTEGER, media_revoked_before INTEGER);
    INSERT INTO iam_user_state VALUES (7,0,0,0);
    CREATE TABLE organization_units (id INTEGER, organization_id INTEGER, archived_at TEXT);
    INSERT INTO organization_units VALUES (23,1,NULL),(24,1,NULL),(29,1,NULL);
    CREATE TABLE organization_unit_memberships (user_id INTEGER, unit_id INTEGER, role TEXT, removed_at TEXT);
    INSERT INTO organization_unit_memberships VALUES (7,23,'viewer',NULL),(7,24,'viewer',NULL);
    CREATE TABLE organization_admin_grants (organization_id INTEGER, user_id INTEGER);
    CREATE TABLE face_search_grants (organization_id INTEGER, user_id INTEGER, college_wide INTEGER, can_manage INTEGER);
    INSERT INTO face_search_grants VALUES (1,7,1,0);
    CREATE TABLE face_persons (id INTEGER, person_no TEXT, name TEXT, organization_id INTEGER, updated_at TEXT);
    INSERT INTO face_persons VALUES (91,'P91','林岚',1,'2026-01-01'),(92,'P92','周晓',1,'2026-01-01');
    CREATE TABLE photo_faces (photo_id INTEGER, person_id INTEGER, organization_id INTEGER, status TEXT);
    INSERT INTO photo_faces VALUES
      (1,91,1,'confirmed'),(1,91,1,'confirmed'),(2,91,1,'confirmed'),(3,91,1,'rejected'),
      (17,91,1,'confirmed'),(17,92,1,'confirmed'),(18,91,2,'confirmed');
    CREATE TABLE projects (id INTEGER, organization_id INTEGER, unit_id INTEGER,
      restricted_to_user_id INTEGER, admin_id INTEGER, name TEXT, description TEXT, tags TEXT);
    INSERT INTO projects VALUES (1,1,29,NULL,8,'shared',NULL,NULL),(2,1,29,8,8,'restricted',NULL,NULL);
    CREATE TABLE project_timeline_sections (id INTEGER, project_id INTEGER, section_time TEXT, name TEXT);
    CREATE TABLE ai_image_embeddings (id INTEGER, photo_id INTEGER, embedding TEXT, model_name TEXT);
    CREATE TABLE photos (
      id INTEGER, uuid TEXT, organization_id INTEGER, project_id INTEGER, unit_id INTEGER, photographer_id INTEGER,
      url TEXT, thumb_url TEXT, playback_url TEXT, public_download_url TEXT, type TEXT, description TEXT, detailed_description TEXT, tags TEXT,
      capture_time TEXT, created_at TEXT, updated_at TEXT, timeline_section_id INTEGER, ai_started_at TEXT,
      ai_finished_at TEXT, title TEXT, original_filename TEXT, description_source TEXT, tags_source TEXT, adjustments TEXT,
      ocr_text TEXT, ai_status TEXT, ai_error TEXT, ai_score REAL, ai_quality TEXT,
      copy_origin_id INTEGER, source_attribution TEXT
    );
    CREATE TABLE internal_shares (
      id INTEGER, organization_id INTEGER, revoked_at TEXT, expires_at TEXT, folder_share_id INTEGER,
      source_unit_id INTEGER, target_unit_id INTEGER, target_user_id INTEGER, mode TEXT, share_type TEXT, project_id INTEGER
    );
    CREATE TABLE internal_share_items (share_id INTEGER, photo_id INTEGER);
    CREATE TABLE folder_shares (id INTEGER, organization_id INTEGER, source_unit_id INTEGER, target_unit_id INTEGER,
      target_user_id INTEGER, mode TEXT, revoked_at TEXT, expires_at TEXT);
    INSERT INTO internal_shares VALUES
      (1,1,NULL,NULL,NULL,29,23,7,'read','album',1),
      (2,1,NULL,NULL,NULL,29,23,7,'read','collection',NULL),
      (3,1,NULL,NULL,NULL,29,23,7,'read','album',2);
    INSERT INTO internal_share_items VALUES (2,1);
  `);
  const addPhoto = sqlite.prepare(`INSERT INTO photos (id, organization_id, project_id, unit_id, photographer_id, url, type)
    VALUES (?, ?, ?, 29, 8, ?, 'normal')`);
  for (let id = 1; id <= 16; id++) addPhoto.run(id, 1, 1, `/uploads/units/29/${id}.jpg`);
  addPhoto.run(17, 1, 2, '/uploads/units/29/17.jpg');
  addPhoto.run(18, null, 1, '/uploads/units/29/18.jpg');
  sqlite.exec("UPDATE photos SET description='青舟社活动' WHERE id IN (1,17,18)");

  const queries = [];
  let afterRankedPage;
  const db = {
    async query(sql, params = []) {
      assert.match(sql, /^\s*SELECT/i);
      queries.push({ sql, params });
      const arrays = params.filter(Array.isArray);
      let index = 0;
      const statement = sql.replaceAll('<=>', 'IS').replaceAll('IN (?)', () =>
        'IN (' + arrays[index++].map(() => '?').join(',') + ')');
      const result = sqlite.prepare(statement).all(...params.flat());
      if (sql.includes(' AS relevanceScore')) afterRankedPage?.();
      return [result];
    },
    async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
  };
  const uploadBase = 'https://gallery.example.test/api/image';
  stub('../db', { pool: { query: db.query, getConnection: async () => db }, UPLOAD_BASE_URL: uploadBase,
    buildUploadUrl: raw => uploadBase + raw, buildInternalMediaUrl: raw => raw });
  stub('../config/keys', { JWT_SECRET: secret, UPLOAD_BASE_URL: uploadBase });
  stub('../lib/structured_text_model', { textModelConfig: () => ({}) });
  const app = express();
  let onBatch;
  app.use((req, res, next) => {
    req.user = { id: 7, role: 'viewer', organization_id: 1 };
    const write = res.write;
    res.write = function (chunk, ...args) {
      const writable = write.call(this, chunk, ...args);
      if (typeof chunk === 'string' && chunk.includes('"type":"results"')) onBatch?.();
      return writable;
    };
    next();
  });
  app.use('/photos', require('../routes/photos'));
  app.use('/projects', require('../routes/projects'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const get = (path, unit = 23) => fetch(`http://127.0.0.1:${server.address().port}${path}`,
    { headers: { 'x-mamage-unit-id': String(unit) } });
  const stream = async query => (await (await get(`/photos/search?stream=1&pageSize=20&${query}`)).text())
    .trim().split('\n').map(line => JSON.parse(line));
  const resultIds = frames => frames.filter(frame => frame.type === 'results')
    .map(frame => frame.data.list.map(photo => photo.id));
  const { authorizeMediaKey, verifyPayload } = require('../lib/media_access');
  const mediaAccess = raw => {
    const url = new URL(raw);
    return authorizeMediaKey(url.pathname.replace('/api/image/', ''), url.searchParams.get('ma'), db);
  };

  const stable = await stream('snapshot=1');
  assert.deepEqual(resultIds(stable), [[16, 15, 14, 13, 12, 11, 10, 9], [8, 7, 6, 5, 4, 3, 2, 1]]);
  assert.equal(stable.at(-1).data.total, 16);
  assert.equal(queries.filter(({ sql }) => sql.includes(' AS relevanceScore')).length, 1);
  assert.deepEqual(queries.filter(({ sql }) => sql.includes('SELECT p.id, p.project_id AS projectId'))
    .map(({ params }) => params[0].length), [8, 8, 16]);
  const searchPhoto = stable.find(frame => frame.type === 'results').data.list[0].url;
  const albumSearch = await stream('projectId=1');
  assert.deepEqual(resultIds(albumSearch), resultIds(stable));
  const albumSearchPhoto = albumSearch.find(frame => frame.type === 'results').data.list[0].url;
  const preview = await get('/projects/1/previews');
  assert.equal(preview.status, 200);
  const previewPhoto = (await preview.json()).list[0].thumbUrl;
  const fallbackPreview = await get('/photos?projectId=1&limit=1');
  assert.equal(fallbackPreview.status, 200);
  const fallbackPhoto = (await fallbackPreview.json())[0].url;
  queries.length = 0;
  const recovery = await (await get('/photos?ids=1,18,16,17,1')).json();
  assert.deepEqual(recovery.list.map(row => row.id), [1, 16, 1]);
  assert.equal(queries.filter(({ sql }) => /FROM photos ph\b/.test(sql)).length, 2);
  assert.deepEqual((await (await get('/photos?ids=1,16', 24)).json()).list, []);
  for (const raw of [searchPhoto, albumSearchPhoto, previewPhoto, fallbackPhoto, recovery.list[1].url]) {
    const payload = verifyPayload(new URL(raw).searchParams.get('ma'));
    assert.equal(payload.workspaceId, 23);
    assert.ok(payload.e - Math.floor(payload.i / 1000) > 300);
    assert.equal(await mediaAccess(raw), true);
  }

  const namedQuery = 'mediaType=image&q=' + encodeURIComponent('林岚 青舟社活动');
  queries.length = 0;
  const named = await stream(namedQuery);
  const person = { id: '91', name: '林岚', photoCount: 2 };
  assert.deepEqual(resultIds(named), [[1]]);
  assert.equal(named.at(-1).data.total, 1);
  for (const frame of named.filter(frame => frame.search || frame.data?.search)) {
    assert.deepEqual((frame.search || frame.data.search).matchedPeople, [person]);
  }
  assert.equal(queries.filter(({ sql }) => sql.includes('FROM face_persons fp\n')).length, 1);
  const otherUnit = await (await get('/photos/search?' + namedQuery, 24)).json();
  assert.equal(otherUnit.total, 0);
  assert.deepEqual(otherUnit.search.matchedPeople, []);
  const privateOnly = await (await get('/photos/search?mediaType=image&q=' + encodeURIComponent('周晓 青舟社活动'))).json();
  assert.equal(privateOnly.total, 0);
  assert.deepEqual(privateOnly.search.matchedPeople, []);

  await t.test('an activity and an explicit media type intersect before paging and counting', async () => {
    sqlite.exec(`SAVEPOINT media_words;
      UPDATE projects SET name='春季运动会' WHERE id=1;
      UPDATE photos SET type='video' WHERE id IN (3,5,17);
      UPDATE photos SET url='/uploads/units/29/recording.mov' WHERE id=4;`);
    try {
      const q = encodeURIComponent('运动会 视频');
      const frames = await stream('smart=1&q=' + q);
      assert.deepEqual(resultIds(frames).flat().sort(), [3, 4, 5]);
      assert.equal(frames.at(-1).data.total, 3);
      assert.equal((await (await get('/photos/search?mediaType=image&q=' + q)).json()).total, 0);
      const images = await (await get('/photos/search?pageSize=2&q=' + encodeURIComponent('运动会 照片'))).json();
      assert.equal(images.total, 13);
      assert.ok(images.hasMore && images.list.every(row => row.mediaType === 'image'));
    } finally {
      sqlite.exec('ROLLBACK TO media_words; RELEASE media_words');
    }
  });

  await t.test('names require scoped per-photo evidence while activity keywords may match the album', async () => {
    sqlite.exec(`SAVEPOINT photo_names;
      INSERT INTO users(id,name) VALUES (8,'陈思远');
      UPDATE projects SET name='陈思远',description='学生组织招新，林岚、陈思远出席。撰稿：苏小雨',tags='["陈思远"]';
      INSERT INTO project_timeline_sections(id,project_id,name) VALUES (1,1,'陈思远开场');
      UPDATE photos SET timeline_section_id=1 WHERE project_id=1;
      UPDATE photos SET title='林岚、陈思远发言' WHERE id IN (3,17);
      UPDATE photos SET tags='["陈思远"]' WHERE id=4;
      UPDATE photos SET detailed_description='陈思远上台领奖' WHERE id=5;
      UPDATE photos SET description='主持人陈思远' WHERE id IN (6,18);
      UPDATE photos SET ocr_text='陈思远' WHERE id=7;
      UPDATE photos SET description='摄影：陈思远',title='陈思远摄',ocr_text='撰稿：苏小雨' WHERE id=8;
      UPDATE photos SET tags='["供图：陈思远"]',detailed_description='图文 | 苏小雨、陈思远' WHERE id=9;`);
    const find = async (q, flags = '') => (await get('/photos/search?mediaType=image&q=' + encodeURIComponent(q) + flags)).json();
    const ids = result => result.list.map(photo => photo.id).sort((a, b) => a - b);
    try {
      assert.equal((await find('招新')).total, 16);
      assert.equal((await find('摄影师陈思远')).total, 16);
      assert.equal((await find('苏小雨')).total, 0);
      assert.equal((await find('陈思远 单人照')).total, 0);
      assert.equal((await find('陈思远 春游')).total, 0);
      const registered = await find('林岚 招新', '&related=1');
      assert.deepEqual(ids(registered), [1, 2], 'rejected face plus matching caption never overrides the profile');
      assert.ok(registered.list.every(row => row.matchEvidence.source === 'person'));
      const result = await find('陈思远 招新', '&smart=1&related=1');
      assert.deepEqual(ids(result), [3, 4, 5, 6, 7]);
      assert.equal(result.total, 5);
      assert.equal(result.search.relaxed, false);
      assert.deepEqual(result.search.matchedPeople, []);
      assert.deepEqual(result.search.unknownPeople, []);
      assert.deepEqual(result.search.plan.people, []);
      assert.deepEqual(result.list.map(row => row.matchEvidence.source).sort(), ['description', 'description', 'ocr', 'tag', 'title']);
      assert.ok(result.list.every(row => row.matchEvidence.text === '陈思远' && !row.faceNames.length));
      const page = await find('陈思远', '&pageSize=2&page=2&projectId=1');
      assert.equal(page.total, 5);
      assert.equal(page.hasMore, true);
      assert.equal(page.list.length, 2);
      const streamed = await stream('snapshot=1&mediaType=image&q=' + encodeURIComponent('招新 陈思远'));
      assert.deepEqual(resultIds(streamed).flat().sort((a, b) => a - b), ids(result));
      assert.equal(streamed.at(-1).data.total, result.total);
      sqlite.exec('DELETE FROM face_search_grants WHERE user_id=7');
      queries.length = 0;
      const withoutFaces = await find('陈思远 招新', '&smart=1');
      assert.deepEqual(ids(withoutFaces), ids(result));
      assert.deepEqual(ids(await find('林岚 招新')), [3], 'only the readable caption can be used without a grant');
      assert.equal((await find('苏小雨')).total, 0);
      assert.ok(queries.every(({ sql }) => !/photo_faces|face_persons/.test(sql)));
      sqlite.exec("UPDATE internal_shares SET revoked_at='2026-01-02' WHERE id=1");
      assert.equal((await find('陈思远')).total, 0);
    } finally {
      sqlite.exec('ROLLBACK TO photo_names; RELEASE photo_names');
    }
  });

  queries.length = 0;
  onBatch = () => sqlite.exec("UPDATE internal_shares SET revoked_at='2026-01-02' WHERE id=1");
  const withdrawn = await stream('');
  onBatch = null;
  assert.deepEqual(resultIds(withdrawn), [[16, 15, 14, 13, 12, 11, 10, 9]]);
  assert.deepEqual(withdrawn.at(-1), { type: 'error', status: 403 });
  assert.equal(queries.filter(({ sql }) => sql.includes(' AS relevanceScore')).length, 1);
  assert.equal((await get('/projects/1/previews')).status, 404);
  assert.equal(await mediaAccess(searchPhoto), false);
  const noLongerShared = await (await get('/photos/search?' + namedQuery)).json();
  assert.equal(noLongerShared.total, 0);
  assert.deepEqual(noLongerShared.search.matchedPeople, []);
  assert.equal(await mediaAccess(recovery.list[1].url), false);
  assert.equal(await mediaAccess(recovery.list[0].url), true, 'the independent collection grant still applies to recovery');
  sqlite.exec('UPDATE internal_shares SET revoked_at=NULL WHERE id=1');
  let sent = 0;
  onBatch = () => {
    if (++sent === 2) sqlite.exec("DELETE FROM role_permissions WHERE permission='photos.view'");
  };
  const lostPermission = await stream('snapshot=1');
  assert.equal(resultIds(lostPermission).length, 2);
  assert.deepEqual(lostPermission.at(-1), { type: 'error', status: 403 }, 'scope is checked before completion too');
  assert.equal(await mediaAccess(recovery.list[0].url), false);

  onBatch = null;
  sqlite.exec(`
    INSERT INTO role_permissions VALUES ('viewer','photos.view');
    ALTER TABLE projects ADD COLUMN event_date TEXT;
    ALTER TABLE projects ADD COLUMN created_at TEXT;
    UPDATE projects SET name='青舟青年发展协会年度交流会', description='简称：青舟社',
      tags='["QZYA"]', event_date='2026-03-15' WHERE id IN (1,2);
    INSERT INTO projects (id,organization_id,unit_id,name,event_date,created_at)
      VALUES (3,1,29,'青舟青年发展协会年度交流会',NULL,'2025-03-15'),
        (4,1,29,'其他会议','2026-03-15',NULL),
        (5,2,29,'青舟青年发展协会年度交流会','2026-03-15',NULL);
    INSERT INTO internal_shares VALUES
      (5,1,NULL,NULL,NULL,29,23,7,'read','album',3),
      (6,1,NULL,NULL,NULL,29,23,7,'read','album',4);
    INSERT INTO face_persons VALUES (95,'P95','Alice  Chen',1,'2026-01-01'),(96,'P96','林岚',2,'2026-01-01');
    INSERT INTO photo_faces VALUES (4,95,1,'confirmed'),(30,91,1,'confirmed'),(40,91,1,'confirmed'),(50,96,2,'confirmed');
  `);
  for (const [id, org, project] of [[30, 1, 3], [40, 1, 4], [50, 2, 5]]) addPhoto.run(id, org, project, `/uploads/units/29/${id}.jpg`);
  sqlite.exec(`UPDATE photos SET created_at='2026-03-15' WHERE id IN (1,2,30,40,50);
    UPDATE photos SET description='提到青舟青年发展协会年度交流会、青舟社和QZYA' WHERE id=40`);
  const search = (q, extra = '') => stream('smart=1&mediaType=image&q=' + encodeURIComponent(q) + extra);
  const title = '青舟青年发展协会年度交流会';
  queries.length = 0;
  const exact = await search('林岚　' + title);
  assert.deepEqual(resultIds(exact).flat().sort((a,b) => a-b), [1,2,30]);
  assert.equal(queries.filter(({ sql }) => sql.includes('FROM face_persons fp\n')).length, 1);
  assert.equal(queries.filter(({ sql }) => sql.includes(' AS relevanceScore')).length, 1);
  for (const q of ['林岚 2026年 ' + title, '林岚 青舟社', '林岚 QZYA']) {
    assert.deepEqual(resultIds(await search(q)).flat().sort((a,b) => a-b), [1,2], q);
  }
  assert.deepEqual(resultIds(await search('ALICE　 CHEN ' + title)), [[4]]);
  assert.deepEqual(resultIds(await search('林岚 ' + title, '&projectId=1')).flat().sort((a,b) => a-b), [1,2]);
  sqlite.exec("UPDATE internal_shares SET revoked_at='2026-03-16' WHERE id=1");
  assert.deepEqual(resultIds(await search('林岚 2026年 ' + title)), []);

  await t.test('a named visual poll ranks and authorizes once, and sends no rows after revocation', async () => {
    sqlite.exec(`
      UPDATE internal_shares SET revoked_at=NULL WHERE id=1;
      ALTER TABLE photo_faces ADD COLUMN id INTEGER;
      ALTER TABLE photo_faces ADD COLUMN bbox_x REAL DEFAULT 0.2;
      ALTER TABLE photo_faces ADD COLUMN bbox_y REAL DEFAULT 0.2;
      ALTER TABLE photo_faces ADD COLUMN bbox_w REAL DEFAULT 0.2;
      ALTER TABLE photo_faces ADD COLUMN bbox_h REAL DEFAULT 0.2;
      ALTER TABLE photo_faces ADD COLUMN bbox_unit TEXT DEFAULT 'ratio';
      ALTER TABLE photo_faces ADD COLUMN image_width INTEGER DEFAULT 640;
      ALTER TABLE photo_faces ADD COLUMN image_height INTEGER DEFAULT 480;
      UPDATE photo_faces SET id=rowid;
    `);
    const visual = require('../lib/search_visual_index');
    const faces = await visual.loadFaces([1, 2], 91, db);
    const evidence = face => visual.writeEvidence(face, { binding: 'clear', visibility: 'clear', colors: ['red'] }, { durable: false });
    for (const face of faces.filter(face => face.photoId === 1)) await evidence(face);
    const q = '林岚 青舟社 穿红衣';
    const poll = '&snapshot=1&visualPollPersonId=91';
    queries.length = 0;
    const ordinary = await search(q, '&snapshot=1');
    const reads = queries.length;
    assert.deepEqual(resultIds(ordinary), [[1]]);
    assert.equal(ordinary.at(-1).data.search.visual.unconfirmedCount, 1);
    queries.length = 0;
    const atomic = await search(q, poll);
    assert.deepEqual(resultIds(atomic), [[1]]);
    assert.deepEqual(atomic.at(-1).data, ordinary.at(-1).data);
    const isAccountState = ({ sql }) => sql.includes('FROM iam_user_state');
    assert.equal(queries.filter(isAccountState).length, 1);
    assert.equal(queries.filter(({ sql }) => sql.includes(' AS relevanceScore')).length, 1);
    assert.ok(queries.length < reads);

    await evidence(faces.find(face => face.photoId === 2));
    assert.deepEqual(resultIds(await search(q, poll)).flat().sort(), [1, 2]);
    assert.deepEqual((await search(q, '&snapshot=1&visualPollPersonId=95')).at(-1), { type: 'error', status: 403 });

    afterRankedPage = () => sqlite.exec('DELETE FROM face_search_grants WHERE user_id=7');
    const revoked = await search(q, poll);
    afterRankedPage = null;
    assert.deepEqual(resultIds(revoked), []);
    assert.deepEqual(revoked.at(-1), { type: 'error', status: 403 });
    const next = await search(q, poll);
    assert.deepEqual(resultIds(next), []);
    assert.deepEqual(next.at(-1), { type: 'error', status: 403 });

    sqlite.exec('INSERT INTO face_search_grants VALUES (1,7,1,0)');
    afterRankedPage = () => sqlite.exec("UPDATE internal_shares SET revoked_at='2026-03-16' WHERE id=1");
    const albumRevoked = await search(q, poll + '&projectId=1');
    afterRankedPage = null;
    assert.deepEqual(resultIds(albumRevoked), []);
    assert.deepEqual(albumRevoked.at(-1), { type: 'error', status: 403 });
  });
});
