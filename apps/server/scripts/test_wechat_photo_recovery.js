const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');

const stub = (name, exports) => {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

test('batch photo details independently enforce the existing read ACL', async t => {
  process.env.ORGANIZATION_UNITS_ACTIVE = '1';
  process.env.MAMAGE_DISTRIBUTED_RUNTIME = '0';
  process.env.MEDIA_URL_SECRET = 'synthetic-recovery-fixture';
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('NOW', () => '2026-09-10 12:00:00');
  db.exec(`
    CREATE TABLE users (id INTEGER, role TEXT, name TEXT, organization_id INTEGER, active_unit_id INTEGER, view_organization_photos INTEGER);
    INSERT INTO users VALUES (7,'viewer','甲',1,21,1),(8,'viewer','乙',1,21,0),(9,'no-photos','丙',1,21,1);
    CREATE TABLE role_permissions (role TEXT, permission TEXT);
    INSERT INTO role_permissions VALUES ('viewer','photos.view');
    CREATE TABLE organization_units (id INTEGER, organization_id INTEGER, archived_at TEXT);
    INSERT INTO organization_units VALUES (21,1,NULL),(22,1,NULL);
    CREATE TABLE organization_admin_grants (organization_id INTEGER, user_id INTEGER);
    CREATE TABLE organization_unit_memberships (user_id INTEGER, unit_id INTEGER, role TEXT, removed_at TEXT);
    INSERT INTO organization_unit_memberships VALUES (7,21,'viewer',NULL),(8,21,'viewer',NULL);
    CREATE TABLE projects (id INTEGER, unit_id INTEGER, restricted_to_user_id INTEGER, organization_id INTEGER);
    INSERT INTO projects VALUES (1,21,NULL,1),(2,22,NULL,1),(3,21,8,1);
    CREATE TABLE project_timeline_sections (id INTEGER, project_id INTEGER, section_time TEXT);
    INSERT INTO project_timeline_sections VALUES (11,1,'2026-09-09 09:00:00');
    CREATE TABLE photos (
      id INTEGER, organization_id INTEGER, project_id INTEGER, unit_id INTEGER, photographer_id INTEGER,
      url TEXT, thumb_url TEXT, playback_url TEXT, type TEXT, description TEXT, tags TEXT, capture_time TEXT,
      created_at TEXT, updated_at TEXT, timeline_section_id INTEGER
    );
    CREATE TABLE internal_shares (
      id INTEGER, organization_id INTEGER, revoked_at TEXT, expires_at TEXT, folder_share_id INTEGER,
      source_unit_id INTEGER, target_unit_id INTEGER, target_user_id INTEGER, mode TEXT, share_type TEXT, project_id INTEGER
    );
    CREATE TABLE internal_share_items (share_id INTEGER, photo_id INTEGER);
    CREATE TABLE folder_shares (id INTEGER, organization_id INTEGER, source_unit_id INTEGER, target_unit_id INTEGER,
      target_user_id INTEGER, mode TEXT, revoked_at TEXT, expires_at TEXT);
    INSERT INTO internal_shares VALUES
      (1,1,NULL,NULL,NULL,22,21,7,'read','collection',NULL),
      (2,1,'2026-09-09',NULL,NULL,22,21,7,'read','collection',NULL);
    INSERT INTO internal_share_items VALUES (1,51),(2,52);
  `);
  const insert = db.prepare(`INSERT INTO photos VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, '现场描述', '["活动"]',
    '2026-09-09 10:11:12', '2026-09-09 11:00:00', '2026-09-09 12:00:00', 11)`);
  const photo = (id, project = 1, unit = 21, user = 7, org = 1, type = 'normal') =>
    insert.run(id, org, project, unit, user, `/uploads/units/${unit}/${id}.${type === 'video' ? 'mp4' : 'jpg'}`, type);
  for (let id = 1; id <= 30; id++) photo(id);
  photo(51, 2, 22); photo(52, 2, 22); photo(53, 3); photo(54, 1, 21, 7, 2); photo(55, 1, 21, 8); photo(56, 1, 21, 7, 1, 'video');

  const queries = [];
  const conn = {
    async query(sql, params = []) {
      queries.push(sql);
      assert.match(sql, /^\s*SELECT/i);
      const arrays = params.filter(Array.isArray);
      let index = 0;
      const query = sql.replaceAll('<=>', 'IS').replaceAll('IN (?)', () => 'IN (' + arrays[index++].map(() => '?').join(',') + ')');
      return [db.prepare(query).all(...params.flat())];
    },
    async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
  };
  const uploadBase = 'https://gallery.example.test/api/image';
  stub('../db', { pool: { query: conn.query, getConnection: async () => conn }, UPLOAD_BASE_URL: uploadBase,
    buildUploadUrl: raw => uploadBase + raw, buildInternalMediaUrl: raw => raw });
  stub('../config/keys', { JWT_SECRET: 'synthetic-recovery-fixture', UPLOAD_BASE_URL: uploadBase });
  const app = express();
  app.use((req, res, next) => {
    const user = Number(req.get('x-fixture-user'));
    if (user) req.user = { id: user, organization_id: 1 };
    next();
  });
  app.use('/api/photos', require('../routes/photos'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const get = (ids, user = 7, unit = 21) => fetch(
    `http://127.0.0.1:${server.address().port}/api/photos?ids=${encodeURIComponent(ids)}`,
    { headers: { 'x-fixture-user': String(user), 'x-mamage-unit-id': String(unit) } },
  );
  assert.equal((await get('1', 0)).status, 401);
  assert.equal((await get('1', 9)).status, 403);
  assert.equal((await get('1', 7, 22)).status, 403);
  assert.equal((await get('1,,2')).status, 400);
  assert.equal((await get(Array.from({ length: 31 }, () => 1).join(','))).status, 413);

  const ids = Array.from({ length: 30 }, (_, i) => 30 - i);
  queries.length = 0;
  const complete = await get(ids.join(','));
  assert.equal(complete.status, 200);
  assert.equal(complete.headers.get('cache-control'), 'private, no-store');
  const { list } = await complete.json();
  assert.deepEqual(list.map(row => row.id), ids);
  assert.equal(queries.filter(sql => /FROM photos p\b/.test(sql)).length, 1);
  assert.equal(queries.filter(sql => /FROM photos ph\b/.test(sql)).length, 1);
  assert.equal(list.at(-1).captureTime, '2026-09-09 10:11:12');
  assert.equal(list.at(-1).createdAt, '2026-09-09 11:00:00');
  assert.equal(list.at(-1).timelineSectionTime, '2026-09-09 09:00:00');
  assert.match(list.at(-1).url, /\/1\.jpg\?ma=/);

  const mixed = await (await get('55,51,52,53,54,56,1,999,51')).json();
  assert.deepEqual(mixed.list.map(row => row.id), [55, 51, 1, 51]);
  assert.match(mixed.list[1].url, /\/51\.jpg\?ma=/);
  assert.equal(mixed.list[1].projectId, 2);
  for (const field of ['description', 'tags', 'photographerId', 'photographerName', 'captureTime', 'timelineSectionId', 'timelineSectionTime', 'createdAt', 'updatedAt']) {
    assert.equal(Object.hasOwn(mixed.list[1], field), false, field);
  }
  assert.equal(mixed.list[2].description, '现场描述');
  assert.deepEqual(mixed.list[2].tags, ['活动']);
  // An own-uploads viewer only sees their photo, even if a different user's photo is shared.
  const own = await (await get('1,51,55', 8)).json();
  assert.deepEqual(own.list.map(row => row.id), [55]);
});
