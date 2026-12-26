const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const express = require('express');

const pool = {};
const dbModule = require.resolve('../db');
require.cache[dbModule] = { id: dbModule, filename: dbModule, loaded: true, exports: { pool } };
const workspaceAccess = require('../lib/workspace_access');
const photoDao = require('../lib/queries/photos');
const { createVideoDownloads } = require('../lib/video_download');

const current = { enabled: true, userId: 7, orgId: 1, unitId: 10, role: 'viewer' };
const legacy = { enabled: false, userId: 8, orgId: 2, unitId: null, userRole: 'editor' };
function scopedRequest(workspace) {
  return { workspace, user: { id: workspace.userId, organization_id: workspace.orgId } };
}

function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.function('NOW', () => '2026-12-27 00:00:00');
  db.exec(`
    CREATE TABLE projects (id INTEGER PRIMARY KEY, name TEXT, organization_id INTEGER, unit_id INTEGER,
      restricted_to_user_id INTEGER, admin_id INTEGER);
    CREATE TABLE photos (id INTEGER PRIMARY KEY, project_id INTEGER, organization_id INTEGER, unit_id INTEGER,
      photographer_id INTEGER, timeline_section_id INTEGER, url TEXT, thumb_url TEXT, public_download_url TEXT,
      playback_url TEXT, title TEXT, type TEXT, adjustments TEXT);
    CREATE TABLE project_timeline_sections (id INTEGER, project_id INTEGER, name TEXT);
    CREATE TABLE internal_shares (id INTEGER, project_id INTEGER, organization_id INTEGER, source_unit_id INTEGER,
      target_unit_id INTEGER, target_user_id INTEGER, share_type TEXT, mode TEXT, expires_at TEXT, revoked_at TEXT,
      folder_share_id INTEGER);
    CREATE TABLE internal_share_items (share_id INTEGER, photo_id INTEGER);
    CREATE TABLE folder_shares (id INTEGER, organization_id INTEGER, source_unit_id INTEGER, target_unit_id INTEGER,
      target_user_id INTEGER, mode TEXT, expires_at TEXT, revoked_at TEXT);
    INSERT INTO projects VALUES (100,'Shared album',1,20,NULL,7), (101,'Collection only',1,20,NULL,7),
      (102,'Legacy',2,NULL,NULL,8), (103,'Different organization',2,20,NULL,8);
    INSERT INTO photos (id,project_id,organization_id,unit_id,photographer_id,timeline_section_id,url,thumb_url,title,type)
      VALUES (1,100,1,20,7,17,'uploads/units/20/base.jpg','uploads/units/20/base-thumb.jpg','base','normal'),
             (2,100,1,30,7,NULL,'uploads/units/30/drift.jpg',NULL,'drift','normal'),
             (3,101,1,20,7,NULL,'uploads/units/20/collection.jpg',NULL,'collection','normal'),
             (4,102,2,NULL,8,NULL,'uploads/legacy.jpg',NULL,'legacy','normal'),
             (5,NULL,2,NULL,8,NULL,'uploads/standalone.jpg',NULL,'standalone','normal'),
             (6,103,1,20,7,NULL,'uploads/units/20/wrong-org.jpg',NULL,'wrong org','normal');
    INSERT INTO project_timeline_sections VALUES (17,101,'Unrelated section');
    INSERT INTO internal_shares VALUES (1,100,1,20,10,7,'album','read',NULL,NULL,NULL),
      (2,NULL,1,20,10,7,'collection','read',NULL,NULL,NULL);
    INSERT INTO internal_share_items VALUES (2,3),(2,6);
  `);
  pool.query = async (sql, params) => {
    const arrays = params.filter(Array.isArray).values();
    const expanded = sql.replaceAll('<=>', 'IS')
      .replaceAll('IN (?)', () => `IN (${arrays.next().value.map(() => '?').join(',')})`);
    return [db.prepare(expanded).all(...params.flat())];
  };
  return db;
}

test('download and preview admit live shares and legacy photos while rejecting invalid album ownership', async t => {
  const db = database(t);
  const download = createVideoDownloads({ pool, requirePhotosAccess: workspaceAccess.requirePhotosAccess,
    storage: { keyFromUrlOrPath: url => url, isSafeKey: () => true } });
  const shared = await download.rowsFor(scopedRequest(current), [1, 3], false);
  assert.deepEqual(shared.map(row => row.key), ['uploads/units/20/base.jpg', 'uploads/units/20/collection.jpg']);
  assert.equal(shared[0].sectionName, null);
  assert.deepEqual((await download.rowsFor(scopedRequest(legacy), [4, 5], false)).map(row => row.id), [4, 5]);

  for (const id of [2, 6]) {
    assert.equal((await workspaceAccess.requirePhotoAccess(scopedRequest(current), id, 'read')).id, id);
    await assert.rejects(download.rowsFor(scopedRequest(current), [1, id], false), { message: 'PHOTO_NOT_FOUND', status: 404 });
    assert.equal(await photoDao.findScopedPhotoSource(pool, id, 1), null);
    assert.equal(await photoDao.readPhotoMediaInOrganization(pool, id, 1), undefined);
  }
  assert.equal((await photoDao.findScopedPhotoSource(pool, 3, 1)).id, 3);
  db.exec("UPDATE internal_shares SET revoked_at='2026-12-26' WHERE id=1");
  await assert.rejects(download.rowsFor(scopedRequest(current), [1], false), { code: 'PHOTO_NOT_FOUND', status: 404 });
});

test('group rescue result and permitted sources all sign for the selected workspace', async t => {
  database(t);
  const path = require.resolve('../routes/group_rescue');
  const load = createRequire(path);
  const signed = [];
  const mocks = {
    '../db': { pool },
    '../lib/permissions': { requirePermission: () => (_req, _res, next) => next() },
    '../lib/media_access': { buildMediaUrl(url, context) {
      if (url) signed.push(context);
      return url ? 'https://media.invalid/' + url : null;
    } },
    '../lib/group_rescue': { mediaIdentity: url => url, getResultReceipt: photo => photo.id === 1 ? {
      base: { photoId: 1, mediaKey: 'uploads/units/20/base.jpg' },
      references: [
        { photoId: 2, mediaKey: 'uploads/units/30/drift.jpg', replacedCount: 1 },
        { photoId: 3, mediaKey: 'uploads/units/20/collection.jpg', replacedCount: 1 },
      ],
    } : {
      base: { photoId: 4, mediaKey: 'uploads/legacy.jpg' }, references: [],
    } },
  };
  const mod = { exports: {} };
  new Function('require', 'module', fs.readFileSync(path, 'utf8'))(id => mocks[id] || load(id), mod);
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, scopedRequest(req.get('x-mamage-unit-id') === 'legacy' ? legacy : current));
    next();
  });
  app.use('/rescue', mod.exports);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const get = (id, unit) => fetch(`http://127.0.0.1:${server.address().port}/rescue/results/${id}`, {
    headers: { 'x-mamage-unit-id': unit },
  });
  const shared = await get(1, '10');
  assert.equal(shared.status, 200);
  const result = await shared.json();
  assert.deepEqual(result.references.map(photo => photo.photoId), [3]);
  assert.equal(result.sourcesUnavailable, true);
  assert.deepEqual(signed.map(context => [context.photoId, context.userId, context.workspaceId]), [
    [1,7,10], [3,7,10], [1,7,10], [1,7,10],
  ]);
  signed.length = 0;
  const unscoped = await get(4, 'legacy');
  assert.equal(unscoped.status, 200);
  await unscoped.json();
  assert.deepEqual(signed.map(context => [context.photoId, context.userId, context.workspaceId]), [[4,8,null], [4,8,null]]);
});


test('all three similarity readers exclude misplaced legacy photos and require a readable album', async t => {
  const db = database(t);
  db.exec(`
    CREATE TABLE ai_image_embeddings (id INTEGER PRIMARY KEY, photo_id INTEGER, model_name TEXT, embedding TEXT);
    INSERT INTO photos (id, project_id, organization_id, unit_id, photographer_id) VALUES
      (7,102,2,NULL,8), (8,102,2,30,8), (9,999,2,NULL,8), (10,999,2,NULL,8);
    INSERT INTO ai_image_embeddings
      SELECT id,id,'resnet50','[1,0]' FROM photos WHERE id IN (4,7,8,9,10);
  `);
  const path = require.resolve('../routes/similarity_groups');
  const load = createRequire(path);
  const mocks = {
    '../db': { pool },
    '../lib/permissions': {
      hasPermissionForUserId: async () => true,
      requirePermission: () => (_req, _res, next) => next(),
    },
  };
  const mod = { exports: {} };
  new Function('require', 'module', fs.readFileSync(path, 'utf8'))(id => mocks[id] || load(id), mod);

  async function read(path, projectId) {
    const req = { ...scopedRequest(legacy), query: { projectId: String(projectId) } };
    const res = { statusCode: 200, set() {}, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; } };
    const { stack } = mod.exports.stack.find(layer => layer.route?.path === path).route;
    const next = index => stack[index].handle(req, res, () => next(index + 1));
    await next(0);
    return res;
  }

  for (const path of ['/groups', '/groups/simple', '/pairs']) {
    const response = await read(path, 102);
    assert.equal(response.statusCode, 200);
    if (path === '/pairs') {
      const [pair, ...remaining] = response.data.pairs;
      assert.deepEqual([pair.a, pair.b].sort((a, b) => a - b), [4, 7]);
      assert.deepEqual(remaining, []);
    } else {
      assert.deepEqual(response.data.groups.map(group => group.slice().sort((a, b) => a - b)), [[4, 7]]);
    }
    assert.equal((await read(path, 999)).statusCode, 404);
  }
});
