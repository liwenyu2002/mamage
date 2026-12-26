const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const vm = require('node:vm');
const express = require('express');

const pool = {};
const dbModule = require.resolve('../db');
require.cache[dbModule] = { id: dbModule, filename: dbModule, loaded: true, exports: { pool } };
const access = require('../lib/workspace_access');
const photosDao = require('../lib/queries/photos');
const { parseRecordId } = require('../lib/record_id');
const { photoMediaFields, photoMetadata } = require('../lib/photo_response_fields');
const { attachVideoProcessingState } = require('../lib/video_processing_state');

const source = fs.readFileSync(require.resolve('../routes/photos'), 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

async function fixture(t) {
  const savedSetting = process.env.ORGANIZATION_UNITS_ACTIVE;
  process.env.ORGANIZATION_UNITS_ACTIVE = '1';
  t.after(() => {
    if (savedSetting === undefined) delete process.env.ORGANIZATION_UNITS_ACTIVE;
    else process.env.ORGANIZATION_UNITS_ACTIVE = savedSetting;
  });
  const db = new DatabaseSync(':memory:');
  db.function('NOW', () => '2026-12-27 00:00:00');
  db.exec(`
    CREATE TABLE organization_units (id INTEGER PRIMARY KEY, organization_id INTEGER, archived_at TEXT);
    CREATE TABLE organization_unit_memberships (unit_id INTEGER, user_id INTEGER, role TEXT, removed_at TEXT);
    CREATE TABLE organization_admin_grants (organization_id INTEGER, user_id INTEGER);
    CREATE TABLE users (id INTEGER PRIMARY KEY, organization_id INTEGER, active_unit_id INTEGER,
      view_organization_photos INTEGER, name TEXT);
    INSERT INTO organization_units VALUES (10,1,NULL), (20,1,NULL), (30,1,NULL), (11,3,NULL);
    INSERT INTO users VALUES (7,1,10,1,'reader'), (8,1,20,1,'photographer'),
      (9,2,NULL,1,'legacy'), (11,3,11,1,'other organization');
    INSERT INTO organization_unit_memberships VALUES (10,7,'viewer',NULL), (20,8,'manager',NULL), (11,11,'viewer',NULL);

    CREATE TABLE projects (id INTEGER PRIMARY KEY, organization_id INTEGER, unit_id INTEGER,
      restricted_to_user_id INTEGER, admin_id INTEGER);
    INSERT INTO projects VALUES (101,1,10,NULL,7), (102,1,20,NULL,8), (103,1,20,NULL,8), (104,1,10,8,8),
      (105,2,NULL,NULL,9), (106,3,11,NULL,11), (107,1,20,NULL,8);
    CREATE TABLE project_timeline_sections (id INTEGER, project_id INTEGER, name TEXT, section_time TEXT);
    CREATE TABLE photos (
      id INTEGER PRIMARY KEY, uuid TEXT, project_id INTEGER, timeline_section_id INTEGER, organization_id INTEGER, unit_id INTEGER,
      photographer_id INTEGER, url TEXT, thumb_url TEXT, playback_url TEXT, title TEXT,
      original_filename TEXT, description TEXT, description_source TEXT, tags_source TEXT, adjustments TEXT, tags TEXT,
      ai_status TEXT, ai_error TEXT, ai_started_at TEXT, ai_finished_at TEXT, type TEXT, created_at TEXT, updated_at TEXT,
      ai_score REAL, ai_quality TEXT, public_download_url TEXT, detailed_description TEXT, ocr_text TEXT, source_attribution TEXT
    );
    INSERT INTO photos (id, project_id, organization_id, unit_id, photographer_id, url, title, detailed_description, ocr_text, type)
      VALUES (1,101,1,10,7,'local.jpg','native','native detail','native OCR','normal'),
             (2,101,1,10,8,'local2.jpg','other owner','other detail','other OCR','normal'),
             (3,102,1,20,8,'shared.mp4','shared','shared detail','shared OCR','video'),
             (4,103,1,20,8,'collection.mp4','collection only','collection detail','collection OCR','video'),
             (5,104,1,10,8,'restricted.jpg','restricted','restricted detail','restricted OCR','normal'),
             (6,105,2,NULL,9,'legacy.jpg','legacy','legacy detail','legacy OCR','normal'),
             (7,106,3,11,11,'other.jpg','out of org','out-of-org detail','out-of-org OCR','normal'),
             (8,102,1,30,8,'moved.mp4','mismatched unit','moved detail','moved OCR','video'),
             (9,NULL,2,NULL,9,'orphan.jpg','legacy standalone','standalone detail','standalone OCR','normal'),
             (10,107,1,20,8,'recipient.jpg','recipient only','recipient detail','recipient OCR','normal'),
             (11,102,1,20,7,'shared-own.jpg','shared own','shared own detail','shared own OCR','normal');
    CREATE TABLE photo_video_semantics (photo_id INTEGER, analysis_json TEXT);
    INSERT INTO photo_video_semantics VALUES (3,'{"summary":"synthetic video semantics"}');
    CREATE TABLE runtime_tasks (dedupe_key TEXT, kind TEXT, status TEXT);
    INSERT INTO runtime_tasks VALUES ('3','video-playback','queued'), ('4','video-playback','queued'), ('8','video-playback','failed');
    CREATE TABLE internal_shares (id INTEGER PRIMARY KEY, project_id INTEGER, organization_id INTEGER, source_unit_id INTEGER,
      target_unit_id INTEGER, target_user_id INTEGER, share_type TEXT, mode TEXT, expires_at TEXT, revoked_at TEXT, folder_share_id INTEGER);
    CREATE TABLE internal_share_items (share_id INTEGER, photo_id INTEGER);
    CREATE TABLE folder_shares (id INTEGER, organization_id INTEGER, source_unit_id INTEGER, target_unit_id INTEGER,
      target_user_id INTEGER, mode TEXT, expires_at TEXT, revoked_at TEXT);
    INSERT INTO internal_shares VALUES
      (1,102,1,20,10,NULL,'album','read',NULL,NULL,NULL),
      (2,NULL,1,20,10,7,'collection','read',NULL,NULL,NULL),
      (3,107,1,20,10,8,'album','read',NULL,NULL,NULL);
    INSERT INTO internal_share_items VALUES (2,4);
  `);
  const calls = [];
  pool.query = async (sql, params) => {
    calls.push(sql);
    const arrays = params.filter(Array.isArray).values();
    const expanded = sql.replaceAll('<=>', 'IS')
      .replaceAll('IN (?)', () => `IN (${arrays.next().value.map(() => '?').join(',')})`);
    return [db.prepare(expanded).all(...params.flat())];
  };

  const router = express.Router();
  const listMediaUrl = (url, _userId, _photoId, workspaceId) => url && `/fixture/${workspaceId ?? 'legacy'}/${url}`;
  vm.runInNewContext([
    section("router.param('id'", 'const AI_SEARCH_RATE_WINDOW_MS'),
    section('function readAnalysisJson(', 'async function cleanupDeletedPhotoRows('),
    section('// GET /api/photos -', '// Browse the current workspace'),
    section("router.get('/:id',", '// 更新单张照片'),
  ].join('\n'), {
    router, pool, ...access, photosDao, parseRecordId, photoMediaFields, photoMetadata, console, process,
    requirePermission: permission => (_req, _res, next) => {
      assert.equal(permission, 'photos.view');
      next();
    },
    populateReqUserFromAuthIfPresent: async () => {}, hasPermissionForUserId: async () => false,
    listMediaUrl, buildMediaUrl: (url, { userId, photoId, workspaceId }) => listMediaUrl(url, userId, photoId, workspaceId),
    attachVideoProcessingState: (photos, options) => attachVideoProcessingState(photos, { ...options, enabled: true }),
  });
  const app = express();
  app.use((req, _res, next) => {
    const id = Number(req.get('x-test-user') || 7);
    const organization_id = { 7: 1, 8: 1, 9: 2, 11: 3 }[id];
    req.user = { id, organization_id, role: 'editor' };
    next();
  });
  app.use('/api/photos', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
  });
  async function get(path, { user = 7, unit = user === 9 ? 'legacy' : user === 11 ? '11' : '10' } = {}) {
    calls.length = 0;
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/photos${path}`, {
      headers: { 'x-test-user': String(user), 'x-mamage-unit-id': String(unit) },
    });
    return { status: response.status, headers: response.headers, data: await response.json(), sql: [...calls] };
  }
  return { db, get };
}

test('photo detail requires both photo and album access before returning private fields or processing state', async t => {
  const { db, get } = await fixture(t);
  const deny = async (id, options, { scopedLookup = false } = {}) => {
    const response = await get(`/${id}`, options);
    assert.equal(response.status, 404, JSON.stringify(response.data));
    assert.deepEqual(response.data, { error: 'PHOTO_NOT_FOUND' });
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.sql.filter(sql => sql.includes('AS ocrText')).length, scopedLookup ? 1 : 0, String(id));
    assert.ok(response.sql.every(sql => !sql.includes('FROM runtime_tasks')));
  };

  const native = await get('/1');
  assert.equal(native.status, 200);
  assert.equal(native.data.ocrText, 'native OCR');
  assert.equal(native.data.canEdit, false);
  assert.equal(native.headers.get('cache-control'), 'private, no-store');
  assert.match(native.headers.get('vary'), /Authorization, x-mamage-unit-id/i);

  const list = await get('?projectId=102&includeVideoAnalysis=1');
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.map(photo => photo.id).sort((a,b) => a - b), [3, 11]);
  const listedVideo = list.data.find(photo => photo.id === 3);
  const shared = await get('/3');
  assert.equal(shared.status, 200);
  assert.equal(shared.data.ocrText, 'shared OCR');
  assert.equal(shared.data.canEdit, false);
  assert.deepEqual(shared.data.videoAnalysis, listedVideo.videoAnalysis);
  assert.equal(shared.data.processingStatus, 'transcoding');
  assert.equal(shared.data.processingStatus, listedVideo.processingStatus);
  assert.equal(shared.data.url, listedVideo.url);
  assert.equal((await get('/3', { user: 8, unit: 20 })).data.canEdit, true);

  for (const id of [4, 5, 7, 10, 999, '7?demo=1']) await deny(id);
  await deny(8, undefined, { scopedLookup: true });
  assert.equal((await get('?projectId=103')).status, 404, 'collection delivery does not grant access to the album');
  const wrongWorkspace = await get('/3', { unit: 20 });
  assert.equal(wrongWorkspace.status, 403);
  assert.deepEqual(wrongWorkspace.data, { error: 'UNIT_FORBIDDEN' });
  assert.ok(wrongWorkspace.sql.every(sql => !/AS ocrText|FROM runtime_tasks/.test(sql)));

  db.exec('UPDATE users SET view_organization_photos=0 WHERE id=7');
  await deny(2);
  await deny(3);
  assert.deepEqual((await get('?projectId=102')).data.map(photo => photo.id), [11]);
  assert.equal((await get('/11')).status, 200);
  db.exec("UPDATE users SET view_organization_photos=1 WHERE id=7; UPDATE internal_shares SET revoked_at='2026-12-26' WHERE id=1");
  await deny(3);
  assert.equal((await get('?projectId=102')).status, 404);

  for (const id of [6, 9]) assert.equal((await get(`/${id}`, { user: 9 })).status, 200);
  assert.deepEqual((await get('?projectId=105', { user: 9 })).data.map(photo => photo.id), [6]);
  await deny(3, { user: 9 });
});
