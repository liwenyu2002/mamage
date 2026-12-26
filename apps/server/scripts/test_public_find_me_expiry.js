const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const express = require('express');
const sharp = require('sharp');

function load(file, dependencies) {
  const module = { exports: {} };
  const loadDependency = createRequire(file);
  runInNewContext(readFileSync(file, 'utf8'), {
    module, exports: module.exports, Buffer, console,
    process: { env: { FACE_DETECTOR_SERVICE_URL: 'http://detector.invalid', ORGANIZATION_UNITS_ACTIVE: '1' } },
    require: key => Object.hasOwn(dependencies, key) ? dependencies[key] : loadDependency(key),
  }, { filename: file });
  return module.exports;
}

async function withFindMeFixture(run) {
  const db = new DatabaseSync(':memory:');
  db.function('NOW', () => new Date().toISOString());
  db.exec(`
    CREATE TABLE share_links(id INTEGER PRIMARY KEY, code TEXT, share_type TEXT, project_id INTEGER,
      organization_id INTEGER, unit_id INTEGER, sync_mode TEXT, folder_share_id INTEGER, expires_at TEXT, revoked_at TEXT);
    CREATE TABLE photos(id INTEGER PRIMARY KEY, project_id INTEGER, organization_id INTEGER, unit_id INTEGER,
      url TEXT, thumb_url TEXT, public_download_url TEXT, playback_url TEXT, type TEXT, title TEXT);
    CREATE TABLE photo_faces(id INTEGER PRIMARY KEY, photo_id INTEGER, person_id INTEGER, organization_id INTEGER,
      normalized_embedding TEXT, embedding TEXT, model_name TEXT, model_version TEXT, status TEXT, updated_at TEXT);
    CREATE TABLE projects(id INTEGER PRIMARY KEY, organization_id INTEGER, unit_id INTEGER,
      restricted_to_user_id INTEGER, admin_id INTEGER);
    CREATE TABLE folder_shares(id INTEGER PRIMARY KEY, organization_id INTEGER, source_unit_id INTEGER,
      target_unit_id INTEGER, target_user_id INTEGER, mode TEXT, expires_at TEXT, revoked_at TEXT);
    CREATE TABLE internal_shares(id INTEGER PRIMARY KEY, organization_id INTEGER, source_unit_id INTEGER,
      target_unit_id INTEGER, target_user_id INTEGER, project_id INTEGER, share_type TEXT, mode TEXT,
      folder_share_id INTEGER, expires_at TEXT, revoked_at TEXT);
    CREATE TABLE internal_share_items(share_id INTEGER, photo_id INTEGER);
    CREATE TABLE share_link_items(share_id INTEGER, photo_id INTEGER);
    CREATE TABLE users(id INTEGER, organization_id INTEGER, active_unit_id INTEGER, view_organization_photos INTEGER);
    CREATE TABLE organization_units(id INTEGER, organization_id INTEGER, archived_at TEXT);
    CREATE TABLE organization_unit_memberships(unit_id INTEGER, user_id INTEGER, role TEXT, removed_at TEXT);
    CREATE TABLE organization_admin_grants(organization_id INTEGER, user_id INTEGER);
    INSERT INTO users VALUES (7,2,8,1);
    INSERT INTO organization_units VALUES (8,2,NULL),(9,2,NULL);
    INSERT INTO organization_unit_memberships VALUES (8,7,'viewer',NULL);
    INSERT INTO projects VALUES (10,2,9,NULL,99),(20,2,8,NULL,7);
    INSERT INTO folder_shares VALUES (55,2,9,NULL,NULL,'public','2999-01-01',NULL);
    INSERT INTO internal_shares VALUES
      (1,2,9,8,7,10,'album','read',NULL,'2999-01-01',NULL),
      (2,2,9,NULL,NULL,10,'album','read',55,'2999-01-01',NULL);
    INSERT INTO share_links VALUES
      (1,'no-expiry','project',10,2,9,'automatic',NULL,NULL,NULL),
      (2,'past','project',10,2,9,'automatic',NULL,'2000-01-01',NULL),
      (3,'revoked','project',10,2,9,'automatic',NULL,NULL,'2000-01-01'),
      (4,'current','project',10,2,9,'automatic',NULL,'2999-01-01',NULL),
      (5,'legacy','project',10,2,NULL,'automatic',NULL,NULL,NULL),
      (6,'folder','folder',NULL,2,9,'approval',55,'2999-01-01',NULL);
    INSERT INTO share_link_items VALUES (6,11),(6,13),(6,14);
    INSERT INTO photos VALUES
      (11,10,2,9,'unit.jpg','unit-thumb.jpg',NULL,NULL,'normal','Unit photo'),
      (12,10,2,NULL,'/uploads/original-only.jpg',NULL,NULL,NULL,'normal','Legacy photo'),
      (13,20,2,8,'outside.jpg','outside-thumb.jpg',NULL,NULL,'normal','Outside photo'),
      (14,10,2,9,'private.mov','video-poster.jpg',NULL,NULL,'video','Legacy video'),
      (15,10,2,9,'unapproved.jpg','unapproved-thumb.jpg',NULL,NULL,'normal','Unapproved photo');
    INSERT INTO photo_faces VALUES
      (1,11,NULL,2,'[1,0]',NULL,'buffalo_l',NULL,'confirmed',NULL),
      (2,12,NULL,2,'[1,0]',NULL,'buffalo_l',NULL,'confirmed',NULL),
      (3,13,NULL,2,'[1,0]',NULL,'buffalo_l',NULL,'confirmed',NULL),
      (4,14,NULL,2,'[1,0]',NULL,'buffalo_l',NULL,'confirmed',NULL),
      (5,15,NULL,2,'[1,0]',NULL,'buffalo_l',NULL,'confirmed',NULL);
  `);
  const pool = { query: async (sql, params) => {
    let index = 0;
    const statement = sql.replaceAll('<=>', 'IS').replace(/\?/g, () => {
      const value = params[index++];
      return Array.isArray(value) ? value.map(() => '?').join(',') : '?';
    });
    return [db.prepare(statement).all(...params.flat())];
  } };
  const media = {
    buildMediaUrl: value => value,
    buildShareOriginalUrl: (value, { shareId, photoId }) => value?.startsWith('/uploads/')
      ? `/fixture/original/${shareId}/${photoId}` : null,
  };
  let detectorCalls = 0;
  let duringInference = () => {};
  let duringFeedback = () => {};
  const findMe = load(require.resolve('../lib/find_me'), {
    '../db': { pool }, './media_access': media,
    './shared_runtime_state': { distributed: () => false },
    './face_feedback': {
      ...require('../lib/face_feedback'),
      loadFeedbackMemory: async () => {
        duringFeedback();
        return { references: new Map(), separations: new Set() };
      },
    },
    axios: { post: async () => {
      detectorCalls++;
      duringInference();
      return { data: { modelName: 'buffalo_l', faces: [{ normalizedEmbedding: [1, 0] }] } };
    } },
  });
  const app = express();
  app.use('/api', load(require.resolve('../routes/faces'), {
    '../db': { pool },
    '../lib/find_me': { ...findMe, checkRateLimit: async () => true },
    '../lib/media_access': media,
    '../lib/permissions': { requirePermission: () => (req, _res, next) => {
      req.user = { id: 7, organization_id: 2, role: 'user' };
      next();
    } },
    '../lib/workspace_access': load(require.resolve('../lib/workspace_access'), { '../db': { pool } }),
    '../lib/face_access': {},
    '../lib/face_detector': {},
    '../lib/face_avatar': {},
    '../lib/face_cluster_config': {},
  }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const photo = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } }).jpeg().toBuffer();
    const lookup = async (code, projectId) => {
      const body = new FormData();
      if (code) body.set('shareCode', code);
      if (projectId != null) body.set('projectId', projectId);
      body.set('photo', new Blob([photo], { type: 'image/jpeg' }), 'fixture.jpg');
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/faces/find-me${code ? '/share' : ''}`, { method: 'POST', body });
      return { status: response.status, body: await response.json() };
    };
    await run({ db, lookup, countDetections: () => detectorCalls,
      onInference: handler => { duringInference = handler; }, onFeedback: handler => { duringFeedback = handler; } });
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
}

test('public find-me distinguishes live, legacy, revoked and expired links', () => withFindMeFixture(
  async ({ db, lookup, countDetections, onInference, onFeedback }) => {
    assert.deepEqual(await lookup('no-expiry'), { status: 410, body: { error: 'EXPIRED' } });
    assert.deepEqual(await lookup('past'), { status: 410, body: { error: 'EXPIRED' } });
    assert.deepEqual(await lookup('revoked'), { status: 410, body: { error: 'REVOKED' } });
    assert.equal(countDetections(), 0);

    const current = await lookup('current');
    assert.equal(current.status, 200);
    assert.deepEqual(current.body.matches.map(match => match.photoId).sort((a, b) => a - b), [11, 14, 15]);
    const legacy = await lookup('legacy');
    assert.equal(legacy.status, 200);
    assert.deepEqual(legacy.body.matches.map(({ photoId, url }) => [photoId, url]), [[12, '/fixture/original/5/12']]);

    onInference(() => db.exec("UPDATE share_links SET expires_at=NULL WHERE code='current'"));
    assert.deepEqual(await lookup('current'), { status: 410, body: { error: 'EXPIRED' } });
    db.exec("UPDATE share_links SET expires_at='2999-01-01' WHERE code='current'");
    onInference(() => {
      db.exec("UPDATE share_links SET revoked_at=NOW() WHERE code='current'");
      throw new Error('fixture detector failed after revocation');
    });
    assert.deepEqual(await lookup('current'), { status: 410, body: { error: 'REVOKED' } });

    db.exec("UPDATE share_links SET revoked_at=NULL WHERE code='current'");
    onInference(() => {});
    onFeedback(() => db.exec("DELETE FROM share_links WHERE code='current'"));
    assert.deepEqual(await lookup('current'), { status: 404, body: { error: 'NOT_FOUND' } });
  }));

test('public folder find-me checks the parent, album membership and approved photo scope', () => withFindMeFixture(
  async ({ db, lookup, countDetections, onInference }) => {
    assert.deepEqual(await lookup('folder', 20), { status: 404, body: { error: 'NOT_FOUND' } });
    assert.equal(countDetections(), 0);
    const live = await lookup('folder', 10);
    assert.equal(live.status, 200);
    assert.deepEqual(live.body.matches.map(({ photoId, url }) => [photoId, url]).sort((a, b) => a[0] - b[0]),
      [[11, 'unit-thumb.jpg'], [14, 'video-poster.jpg']]);

    onInference(() => db.exec("UPDATE internal_shares SET revoked_at=NOW() WHERE id=2"));
    assert.deepEqual(await lookup('folder', 10), { status: 404, body: { error: 'NOT_FOUND' } });
    db.exec("UPDATE internal_shares SET revoked_at=NULL WHERE id=2");
    onInference(() => db.exec("UPDATE folder_shares SET expires_at='2000-01-01' WHERE id=55"));
    assert.deepEqual(await lookup('folder', 10), { status: 410, body: { error: 'EXPIRED' } });
    const before = countDetections();
    assert.deepEqual(await lookup('folder', 10), { status: 410, body: { error: 'EXPIRED' } });
    assert.equal(countDetections(), before);
  }));

test('logged-in find-me rechecks a named cross-unit album grant after inference', () => withFindMeFixture(
  async ({ db, lookup, countDetections, onInference }) => {
    const live = await lookup(null, 10);
    assert.equal(live.status, 200);
    assert.deepEqual(live.body.matches.map(match => match.photoId).sort((a, b) => a - b), [11, 14, 15]);

    onInference(() => db.exec("UPDATE internal_shares SET revoked_at=NOW() WHERE id=1"));
    assert.deepEqual(await lookup(null, 10), { status: 404, body: { error: 'PROJECT_NOT_FOUND' } });
    const before = countDetections();
    assert.deepEqual(await lookup(null, 10), { status: 404, body: { error: 'PROJECT_NOT_FOUND' } });
    assert.equal(countDetections(), before);
    db.exec('UPDATE internal_shares SET revoked_at=NULL WHERE id=1');
    onInference(() => db.exec("UPDATE internal_shares SET expires_at='2000-01-01' WHERE id=1"));
    assert.deepEqual(await lookup(null, 10), { status: 404, body: { error: 'PROJECT_NOT_FOUND' } });
  }));
