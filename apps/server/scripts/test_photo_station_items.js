const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const jwt = require('jsonwebtoken');

const secret = 'offline-station-items-fixture';
const uploadBase = 'https://gallery.example.test/api/image';
Object.assign(process.env, {
  JWT_SECRET: secret, MEDIA_URL_SECRET: secret, ORGANIZATION_UNITS_ACTIVE: '1',
  IAM_ACCOUNT_GUARD: '1', OIDC_ENABLED: '0', MAMAGE_DISTRIBUTED_RUNTIME: '0',
  IMAGE_PROXY_KEY_PREFIXES: 'uploads/',
});

function stubModule(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.function('NOW', () => '2026-12-26 00:00:00');
  sqlite.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, role TEXT, organization_id INTEGER, active_unit_id INTEGER,
      view_organization_photos INTEGER);
    INSERT INTO users VALUES (7,'拍摄人甲','viewer',1,23,1),(8,'拍摄人乙','visitor',1,23,1),(9,'旧空间用户','viewer',2,NULL,1);
    CREATE TABLE role_permissions (role TEXT, permission TEXT);
    INSERT INTO role_permissions VALUES ('viewer','photos.view');
    CREATE TABLE iam_user_state (user_id INTEGER, disabled INTEGER, session_version INTEGER, media_revoked_before INTEGER);
    INSERT INTO iam_user_state VALUES (7,0,0,0);
    CREATE TABLE organization_units (id INTEGER, organization_id INTEGER, archived_at TEXT);
    INSERT INTO organization_units VALUES (23,1,NULL),(24,1,NULL),(29,1,NULL);
    CREATE TABLE organization_unit_memberships (unit_id INTEGER, user_id INTEGER, role TEXT, removed_at TEXT);
    INSERT INTO organization_unit_memberships VALUES (23,7,'viewer',NULL),(24,7,'viewer',NULL),(23,8,'viewer',NULL);
    CREATE TABLE organization_admin_grants (organization_id INTEGER, user_id INTEGER);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, unit_id INTEGER, organization_id INTEGER, name TEXT, restricted_to_user_id INTEGER);
    INSERT INTO projects VALUES (1,23,1,'本组相册',NULL),(2,23,1,'他人私有',8),(3,23,2,'其他组织',NULL),
      (4,24,1,'整册共享',NULL),(5,24,1,'仅共享一张的相册',NULL),(6,24,1,'另一个用户的共享',NULL),(9,NULL,2,'旧相册',NULL),(10,NULL,2,'旧空间私有',8);
    ALTER TABLE projects ADD COLUMN event_date TEXT;
    UPDATE projects SET event_date='2026-12-24' WHERE id=5;
    UPDATE projects SET event_date='2026-12-25' WHERE id=4;
    CREATE TABLE photos (id INTEGER PRIMARY KEY, organization_id INTEGER, unit_id INTEGER, project_id INTEGER,
      photographer_id INTEGER, type TEXT, url TEXT, thumb_url TEXT, playback_url TEXT, original_filename TEXT,
      description TEXT, tags TEXT, description_source TEXT, tags_source TEXT, public_download_url TEXT, adjustments TEXT,
      capture_time TEXT, created_at TEXT, updated_at TEXT, timeline_section_id INTEGER);
    CREATE TABLE project_timeline_sections (id INTEGER, project_id INTEGER, section_time TEXT);
    CREATE TABLE internal_shares (organization_id INTEGER, revoked_at TEXT, expires_at TEXT, folder_share_id INTEGER,
      mode TEXT, target_unit_id INTEGER, target_user_id INTEGER, source_unit_id INTEGER, share_type TEXT, project_id INTEGER, id INTEGER);
    CREATE TABLE internal_share_items (share_id INTEGER, photo_id INTEGER);
    CREATE TABLE folder_shares (id INTEGER, organization_id INTEGER, source_unit_id INTEGER, target_unit_id INTEGER,
      target_user_id INTEGER, mode TEXT, revoked_at TEXT, expires_at TEXT);
    INSERT INTO internal_shares VALUES
      (1,NULL,NULL,NULL,'read',23,7,24,'album',4,1),
      (1,NULL,NULL,20,'read',23,7,24,'collection',NULL,2),
      (1,NULL,NULL,NULL,'read',23,8,24,'album',6,3);
    INSERT INTO internal_share_items VALUES (2,51);
    INSERT INTO folder_shares VALUES (20,1,24,23,7,'read',NULL,NULL);
  `);
  const insert = sqlite.prepare('INSERT INTO photos (id, organization_id, unit_id, project_id, photographer_id, type, url, thumb_url, playback_url, original_filename, description, tags) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  const add = (id, { orgId = 1, unitId = 23, projectId = 1, userId = 7, type = 'normal',
    url = '/uploads/units/' + unitId + '/' + id + '.jpg', thumb = '/uploads/units/' + unitId + '/thumb_' + id + '.jpg',
    playback = null, filename = '现场-' + id + '.jpg' } = {}) => {
    insert.run(id, orgId, unitId, projectId, userId, type, url, thumb, playback, filename, '内部说明', '["活动"]');
  };
  add(11);
  sqlite.exec("UPDATE photos SET description_source='editor', tags_source='ai' WHERE id=11");
  add(12, { userId: 8 });
  add(13, { type: 'video', playback: '/uploads/units/23/13.mp4', filename: '现场.mov' });
  add(14, { url: '/integrations/college-window/publication.jpg', thumb: null });
  add(21, { projectId: 2 });
  add(31, { orgId: 2, projectId: 3, userId: 9 });
  add(32, { projectId: 3 });
  add(41, { projectId: 4, unitId: 24 });
  add(42, { projectId: 4, unitId: 24, userId: 8 });
  add(51, { projectId: 5, unitId: 24 });
  add(52, { projectId: 5, unitId: 24 });
  add(61, { projectId: 6, unitId: 24 });
  add(91, { orgId: 2, unitId: null, projectId: 9, userId: 9, url: '/uploads/legacy/91.jpg', thumb: null });
  add(92, { orgId: 2, unitId: null, projectId: 10, userId: 9, url: '/uploads/legacy/92.jpg', thumb: null });
  for (let id = 100; id < 300; id++) add(id);

  const queries = [], signingTransactions = [];
  const db = {
    async query(sql, params = []) {
      queries.push(sql);
      let arrayIndex = 0;
      const arrays = params.filter(Array.isArray);
      const query = sql.replaceAll('<=>', 'IS').replaceAll('IN (?)', () =>
        'IN (' + arrays[arrayIndex++].map(() => '?').join(',') + ')');
      return [sqlite.prepare(query).all(...params.flat())];
    },
    beginTransaction: async () => sqlite.exec('BEGIN'),
    commit: async () => sqlite.exec('COMMIT'),
    rollback: async () => sqlite.exec('ROLLBACK'),
    release() {},
  };
  stubModule('../db', { pool: { query: db.query, getConnection: async () => db }, UPLOAD_BASE_URL: uploadBase,
    buildUploadUrl(value) {
      signingTransactions.push(sqlite.isTransaction);
      return uploadBase + value;
    }, buildInternalMediaUrl: value => value });
  stubModule('../config/keys', { JWT_SECRET: secret, UPLOAD_BASE_URL: uploadBase });
  const storage = require('../lib/cos_storage');
  t.mock.method(storage, 'getObject', () => assert.fail('station must not read object bytes'));
  t.mock.method(storage, 'signedGetUrl', () => assert.fail('station must only sign photo-bound proxy URLs'));

  const app = express();
  app.use(express.json());
  app.use('/api', require('../lib/iam_account_guard').bearerGuard(secret));
  app.use('/api/photos', (req, res, next) => {
    if (req.get('x-fixture-memo')) req.workspace = { unitId: 23, userId: 7, orgId: 1, enabled: true, role: 'viewer' };
    next();
  }, require('../routes/photos'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    sqlite.close();
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { queries, signingTransactions, sqlite, db,
    async gallery(query) {
      queries.length = 0;
      const response = await fetch(origin + '/api/photos?' + new URLSearchParams(query), {
        headers: { Authorization: 'Bearer ' + jwt.sign({ id: 7 }, secret), 'x-mamage-unit-id': '23' },
      });
      return { status: response.status, body: await response.json() };
    },
    async request(photoIds, { unit = 23, userId = 7, memo = false, legacyNews = false, stationProjection = false } = {}) {
      queries.length = 0;
      const endpoint = legacyNews ? '/api/photos?ids=' + encodeURIComponent(photoIds.join(',')) +
        (stationProjection ? '&projection=station' : '') : '/api/photos/station-items';
      const response = await fetch(origin + endpoint, {
        method: legacyNews ? 'GET' : 'POST', headers: {
          'Content-Type': 'application/json',
          ...(userId ? { Authorization: 'Bearer ' + jwt.sign({ id: userId }, secret) } : {}),
          ...(unit == null ? {} : { 'x-mamage-unit-id': String(unit) }),
          ...(memo ? { 'x-fixture-memo': '1' } : {}),
        },
        ...(legacyNews ? {} : { body: JSON.stringify({ photoIds }) }),
      });
      return { status: response.status, headers: response.headers, body: await response.json() };
    },
  };
}

test('station-items uses the live workspace authorization and short photo-bound URLs', async t => {
  const f = await fixture(t);
  const { authorizeMediaKey, verifyPayload } = require('../lib/media_access');
  const ids = result => result.body.items.map(item => item.id);

  await t.test('preserves order and media fields while omitting files outside the current ACL', async () => {
    const result = await f.request([51, 13, 11, 51, 41, 12, 21, 31, 32, 52, 61, 9999, 14]);
    assert.equal(result.status, 200);
    assert.deepEqual(ids(result), [51, 13, 11, 41, 12, 14]);
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.match(result.headers.get('vary'), /X-Mamage-Unit-Id/i);
    const [collection, video, photo, shared, , unsigned] = result.body.items;
    assert.equal(collection.projectTitle, null);
    assert.equal(collection.originalFilename, null);
    assert.equal(shared.projectTitle, '整册共享');
    for (const foreign of [collection, shared]) {
      assert.equal(foreign.photographerName, undefined);
      assert.equal(foreign.description, undefined);
      assert.equal(foreign.tags, undefined);
    }
    assert.equal(video.mediaType, 'video');
    assert.equal(video.mimeType, 'video/mp4');
    assert.equal(video.originalFilename, '现场.mov');
    assert.equal(video.description, undefined);
    assert.equal(photo.mediaType, 'image');
    assert.equal(photo.projectTitle, '本组相册');
    assert.equal(photo.photographerName, '拍摄人甲');
    assert.equal(photo.description, '内部说明');
    assert.equal(photo.descriptionSource, 'editor');
    assert.equal(photo.tagsSource, 'ai');
    assert.deepEqual(photo.tags, ['活动']);
    assert.equal(unsigned.url, null);
    for (const [field, key] of [[video.url, 'uploads/units/23/13.mp4'],
      [shared.thumbUrl, 'uploads/units/24/thumb_41.jpg'], [photo.url, 'uploads/units/23/11.jpg']]) {
      const url = new URL(field);
      const payload = verifyPayload(url.searchParams.get('ma'));
      assert.equal(url.origin, 'https://gallery.example.test');
      assert.equal(payload.k, key);
      assert.equal(payload.u, 7);
      assert.equal(payload.workspaceId, 23);
      assert.ok(payload.e - Math.floor(Date.now() / 1000) <= 300);
    }
    const photoQueries = f.queries.filter(sql => /FROM photos /.test(sql)).length;
    assert.equal(photoQueries, 3);
    const many = await f.request(Array.from({ length: 199 }, (_, i) => 100 + i).concat(51));
    assert.equal(many.status, 200);
    assert.equal(many.body.items.length, 200);
    assert.equal(f.queries.filter(sql => /FROM photos /.test(sql)).length, photoQueries, 'query count is independent of batch size');
  });

  await t.test('a full station batch signs each repeated source once per photo after the read transaction', async () => {
    f.sqlite.exec('UPDATE photos SET thumb_url=url WHERE id BETWEEN 100 AND 298');
    f.signingTransactions.length = 0;
    const result = await f.request([13, ...Array.from({ length: 199 }, (_, i) => 100 + i)]);
    assert.equal(result.status, 200);
    const [video, ...photos] = result.body.items;
    assert.equal(photos.length, 199);
    assert.equal(f.signingTransactions.length, 201);
    assert.ok(f.signingTransactions.every(inTransaction => inTransaction === false));
    assert.ok(photos.every(photo => photo.url && photo.thumbUrl === photo.url));
    assert.ok(video.playbackUrl && video.playbackUrl === video.url && video.thumbUrl !== video.url);
    assert.equal(f.queries.filter(sql => /FROM photos /.test(sql)).length, 2);
  });

  await t.test('revoking an album grant clears project metadata even when the photo remains shared', async () => {
    f.sqlite.exec("INSERT INTO internal_shares VALUES (1,NULL,NULL,NULL,'read',23,7,24,'album',5,4)");
    const [before] = (await f.request([51])).body.items;
    assert.equal(before.projectTitle, '仅共享一张的相册');
    assert.equal(before.originalFilename, '现场-51.jpg');

    f.sqlite.exec('UPDATE internal_shares SET source_unit_id=29 WHERE id=4');
    const [stale] = (await f.request([51])).body.items;
    assert.equal(stale.projectTitle, null);
    assert.equal(stale.originalFilename, null);

    f.sqlite.exec("UPDATE internal_shares SET revoked_at='2026-12-25' WHERE id=4");
    const [after] = (await f.request([51])).body.items;
    assert.equal(after.id, 51);
    assert.ok(after.url);
    assert.equal(after.projectTitle, null);
    assert.equal(after.originalFilename, null);
    for (const field of ['description', 'tags', 'descriptionSource', 'tagsSource', 'photographerName']) assert.equal(Object.hasOwn(after, field), false);
  });

  await t.test('a newly restricted album loses its entire receipt even with an active share', async () => {
    f.sqlite.exec('UPDATE projects SET restricted_to_user_id=8 WHERE id IN (1,4)');
    assert.deepEqual((await f.request([11, 41])).body, { items: [] });
    assert.deepEqual((await f.request([11, 41], { legacyNews: true })).body, { list: [] });
    f.sqlite.exec('UPDATE projects SET restricted_to_user_id=NULL WHERE id IN (1,4)');
  });

  await t.test('station confirmation and compatibility GET apply the same current scope and projection', async () => {
    const ids = [12, 51, 11, 52];
    f.sqlite.exec('UPDATE users SET view_organization_photos=0 WHERE id=7');
    const original = (await f.request(ids)).body.items;
    const fallback = (await f.request(ids, { legacyNews: true, stationProjection: true })).body;
    assert.equal(fallback.projection, 'station');
    const fields = items => items.map(({ url, thumbUrl, ...rest }) => rest);
    assert.deepEqual(fields(fallback.list), fields(original));
    assert.deepEqual(original.map(photo => photo.id), [51, 11]);
    assert.equal(original[0].eventDate, null);
    assert.equal(original[0].projectTitle, null);
    assert.equal(original[0].originalFilename, null);
    for (const field of ['description', 'tags', 'descriptionSource', 'tagsSource', 'photographerName']) assert.equal(Object.hasOwn(original[0], field), false);

    f.sqlite.exec('UPDATE photos SET project_id=4 WHERE id=51');
    const [moved] = (await f.request(ids)).body.items;
    assert.deepEqual([moved.id, moved.projectId, moved.projectTitle, moved.eventDate], [51, 4, '整册共享', '2026-12-25']);
    f.sqlite.exec('UPDATE photos SET project_id=5 WHERE id=51');
    f.sqlite.exec("UPDATE folder_shares SET revoked_at='2026-12-25' WHERE id=20");
    assert.deepEqual((await f.request(ids, { legacyNews: true, stationProjection: true })).body.list.map(photo => photo.id), [11]);
    assert.deepEqual((await f.request([11, 51], { unit: 24 })).body.items.map(photo => photo.id), [51]);
    f.sqlite.exec('UPDATE folder_shares SET revoked_at=NULL WHERE id=20; UPDATE users SET view_organization_photos=1 WHERE id=7');
  });

  await t.test('rechecks own-only and both album and inherited collection revocation', async () => {
    f.sqlite.exec('UPDATE users SET view_organization_photos=0 WHERE id=7');
    assert.deepEqual(ids(await f.request([11, 12, 41, 42, 51])), [11, 41, 51]);
    assert.deepEqual(ids(await f.request([11, 12, 41, 42, 51], { memo: true })), [11, 41, 51]);
    const issued = (await f.request([41, 51])).body.items.map(item => new URL(item.url).searchParams.get('ma'));
    const keys = ['uploads/units/24/41.jpg', 'uploads/units/24/51.jpg'];
    for (const [i, key] of keys.entries()) assert.equal(await authorizeMediaKey(key, issued[i], f.db), true);
    f.sqlite.exec("UPDATE internal_shares SET revoked_at='2026-12-25' WHERE id=1; UPDATE folder_shares SET revoked_at='2026-12-25' WHERE id=20");
    assert.deepEqual(ids(await f.request([11, 41, 51, 9999])), [11]);
    assert.deepEqual((await f.request([12, 41, 42, 51, 9999], { legacyNews: true })).body, { list: [] });
    for (const [i, key] of keys.entries()) assert.equal(await authorizeMediaKey(key, issued[i], f.db), false);
    assert.deepEqual(ids(await f.request([11, 41], { unit: 24 })), [41]);
    f.sqlite.exec('DELETE FROM photos WHERE id=11');
    assert.deepEqual(ids(await f.request([11, 9999])), []);
  });

  await t.test('rejects a workspace mismatch and validates the input and read permission', async () => {
    for (const options of [{ unit: 29 }, { unit: 24, memo: true }, { unit: 'legacy', memo: true }]) {
      assert.equal((await f.request([41], options)).status, 403);
      assert.ok(f.queries.every(sql => !/FROM photos /.test(sql)));
    }
    assert.equal((await f.request([91], { userId: 9 })).status, 403);
    assert.deepEqual(ids(await f.request([91, 92, 41], { userId: 9, unit: 'legacy' })), [91]);
    assert.equal((await f.request([41], { userId: 8 })).status, 403);
    assert.equal((await f.request([41], { userId: null })).status, 401);
    for (const malformed of [undefined, [], ['41'], [0], [1.5], [Number.MAX_SAFE_INTEGER + 1]]) {
      assert.equal((await f.request(malformed)).status, 400);
    }
    assert.equal((await f.request(Array(201).fill(41))).status, 413);
  });

  await t.test('gallery section pagination validates the album and filters before the cursor', async () => {
    f.sqlite.function('SUBSTRING_INDEX', (value, separator, count) => String(value ?? '').split(separator).slice(0, count).join(separator));
    f.sqlite.function('regexp', (pattern, value) => Number(new RegExp(pattern, 'i').test(value ?? '')));
    f.sqlite.exec(`
      ALTER TABLE projects ADD COLUMN admin_id INTEGER;
      ALTER TABLE project_timeline_sections ADD COLUMN name TEXT;
      ALTER TABLE project_timeline_sections ADD COLUMN sort_order INTEGER;
      ALTER TABLE photos ADD COLUMN uuid TEXT;
      ALTER TABLE photos ADD COLUMN title TEXT;
      ALTER TABLE photos ADD COLUMN ai_status TEXT;
      ALTER TABLE photos ADD COLUMN ai_error TEXT;
      ALTER TABLE photos ADD COLUMN ai_started_at TEXT;
      ALTER TABLE photos ADD COLUMN ai_finished_at TEXT;
      ALTER TABLE photos ADD COLUMN ai_score REAL;
      ALTER TABLE photos ADD COLUMN ai_quality TEXT;
      INSERT INTO project_timeline_sections VALUES (80,1,NULL,'目标环节',0),(81,4,NULL,'外组环节',0);
      UPDATE photos SET timeline_section_id=80 WHERE id IN (100,101,102,103);
      UPDATE photos SET photographer_id=8 WHERE id=103;
      UPDATE photos SET type='video' WHERE id=102;
      UPDATE photos SET timeline_section_id=81 WHERE id=104;
      UPDATE photos SET timeline_section_id=999 WHERE id=105;
    `);
    const options = { projectId: '1', cursor: '', mediaType: 'image', limit: '1' };
    const section = { ...options, timelineSectionId: '80' };
    const first = await f.gallery({ ...section, includeTimelineSections: '1' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body.list.map(row => row.id), [101]);
    assert.deepEqual(first.body.timelineSections.map(({ id, name }) => [id, name]), [[80, '目标环节']]);
    assert.equal(first.body.nextCursor, '101');
    const next = await f.gallery({ ...section, cursor: first.body.nextCursor });
    assert.deepEqual(next.body.list.map(row => row.id), [100]);
    assert.equal(next.body.hasMore, false);
    assert.equal(next.body.timelineSections, undefined);
    assert.equal((await f.gallery({ ...options, timelineSectionId: '81' })).body.list.length, 0);
    assert.equal((await f.gallery({ ...options, projectId: '2', timelineSectionId: '80' })).status, 404);
    assert.equal((await f.gallery({ ...options, timelineSectionId: 'bad' })).status, 400);
    const unassigned = await f.gallery({ ...options, timelineSectionId: 'unassigned' });
    assert.equal(unassigned.body.list[0].timelineSectionId, null);
    assert.ok(Array.isArray((await f.gallery({ projectId: '1', limit: '1' })).body));

    for (const filter of [{}, { timelineSectionId: 'unassigned' }]) {
      const stale = await f.gallery({ ...options, ...filter, cursor: '106', limit: '2' });
      assert.deepEqual(stale.body.list.map(row => [row.id, row.timelineSectionId, row.timelineSectionName]),
        [[105, null, null], [104, null, null]]);
    }
  });

  await t.test('empty image slots do not displace selectable photos or break a picker cursor', async () => {
    f.sqlite.exec(`
      UPDATE photos SET url='', thumb_url=NULL WHERE id>=260;
      UPDATE photos SET url='   ' WHERE id=259;
      UPDATE photos SET thumb_url=' ' WHERE id=258;
    `);
    const options = { projectId: '1', cursor: '', mediaType: 'image', limit: '40' };
    const first = await f.gallery(options);
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.list.map(row => row.id), Array.from({ length: 40 }, (_, i) => 259 - i));
    assert.ok(first.body.list[0].thumbUrl);
    assert.equal(first.body.list[0].url, null);
    assert.ok(first.body.list[1].url);
    assert.equal(first.body.list[1].thumbUrl, null);
    assert.equal(first.body.nextCursor, '220');
    const next = await f.gallery({ ...options, cursor: first.body.nextCursor });
    assert.equal(next.body.list[0].id, 219);
    f.sqlite.exec("UPDATE photos SET url='/uploads/units/23/299.jpg' WHERE id=299");
    assert.equal((await f.gallery(options)).body.list[0].id, 299);
  });

});
