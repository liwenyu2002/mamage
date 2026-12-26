const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { Readable } = require('node:stream');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const jwt = require('jsonwebtoken');
const { downloadImagePack, downloadMediaDelivery } = require('../../web/src/utils/mediaDelivery.js');
const { setToken, TOKEN_KEY } = require('../../web/src/services/sessionToken.js');
const JSZip = createRequire(require.resolve('../../web/package.json'))('jszip');

const secret = 'offline-photo-delivery-fixture';
Object.assign(process.env, {
  JWT_SECRET: secret, MEDIA_URL_SECRET: secret, MEDIA_URL_SIGNING: '0',
  ORGANIZATION_UNITS_ACTIVE: '1', IAM_ACCOUNT_GUARD: '1', OIDC_ENABLED: '0',
  MAMAGE_DISTRIBUTED_RUNTIME: '0', IMAGE_PROXY_KEY_PREFIXES: 'uploads/',
});

function stubModule(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

const originalKey = id => `uploads/units/23/original/${id}.jpg`;
const jpeg = id => Buffer.from([0xff, 0xd8, 0xff, id]);
const token = jwt.sign({ id: 7 }, secret);
const otherToken = jwt.sign({ id: 8 }, secret);
const requestFetch = globalThis.fetch;
const endpoint = '/api/photos/delivery-sources';
const draft = { title: '头图', body: '交付正文', platform: 'weibo', workspaceId: 23 };
const zipInput = (ids, options) => ({ ...draft, photos: ids.map(id => ({ id })), ...options });

async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.function('NOW', () => '2027-01-01');
  sqlite.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, role TEXT, organization_id INTEGER, active_unit_id INTEGER,
      view_organization_photos INTEGER);
    INSERT INTO users VALUES (7,'viewer',1,24,1), (8,'visitor',1,23,1);
    CREATE TABLE role_permissions (role TEXT, permission TEXT);
    INSERT INTO role_permissions VALUES ('viewer','photos.view');
    CREATE TABLE iam_user_state (user_id INTEGER, disabled INTEGER, session_version INTEGER, media_revoked_before INTEGER);
    INSERT INTO iam_user_state VALUES (7,0,0,0);
    CREATE TABLE organization_units (id INTEGER, organization_id INTEGER, archived_at TEXT);
    INSERT INTO organization_units VALUES (23,1,NULL), (24,1,NULL), (29,1,NULL);
    CREATE TABLE organization_unit_memberships (unit_id INTEGER, user_id INTEGER, role TEXT, removed_at TEXT);
    INSERT INTO organization_unit_memberships VALUES (23,7,'viewer',NULL), (24,7,'viewer',NULL), (23,8,'viewer',NULL);
    CREATE TABLE organization_admin_grants (organization_id INTEGER, user_id INTEGER);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, organization_id INTEGER, unit_id INTEGER, name TEXT, restricted_to_user_id INTEGER);
    INSERT INTO projects VALUES (1,1,23,'普通相册',NULL), (2,1,23,'他人的受限相册',8), (3,1,23,'本人的受限相册',7);
    CREATE TABLE photos (id INTEGER PRIMARY KEY, organization_id INTEGER, unit_id INTEGER, project_id INTEGER,
      photographer_id INTEGER, type TEXT, url TEXT, thumb_url TEXT, public_download_url TEXT, playback_url TEXT,
      adjustments TEXT, title TEXT, timeline_section_id INTEGER);
    CREATE TABLE project_timeline_sections (id INTEGER, project_id INTEGER, name TEXT);
    CREATE TABLE internal_shares (organization_id INTEGER, revoked_at TEXT, expires_at TEXT, folder_share_id INTEGER,
      mode TEXT, target_unit_id INTEGER, target_user_id INTEGER, source_unit_id INTEGER, share_type TEXT,
      project_id INTEGER, id INTEGER);
    CREATE TABLE internal_share_items (share_id INTEGER, photo_id INTEGER);
    CREATE TABLE folder_shares (id INTEGER, organization_id INTEGER, source_unit_id INTEGER, target_unit_id INTEGER,
      target_user_id INTEGER, mode TEXT, revoked_at TEXT, expires_at TEXT);
  `);
  t.after(() => sqlite.close());
  const insert = sqlite.prepare('INSERT INTO photos VALUES (?,1,23,?,7,?,?,?,NULL,?,?,NULL,NULL)');
  const add = (id, { projectId = 1, type = 'normal', url = originalKey(id), playback = null, baked = null } = {}) => {
    insert.run(id, projectId, type, url, `uploads/units/23/thumb/${id}.jpg`, playback, baked ? JSON.stringify({ baked }) : null);
  };
  const revision = '11111111-1111-1111-1111-111111111111';
  const edited = `uploads/photo-edits/100/${revision}/`;
  add(100, { baked: { photoId: 100, revision, url: edited + 'image.jpg', thumbUrl: edited + 'thumb.webp', width: 10, height: 10 } });
  for (let id = 101; id <= 129; ++id) add(id);
  add(201, { projectId: 2 });
  add(202, { projectId: 3 });
  add(203, { type: 'video', url: 'uploads/units/23/movie.mp4', playback: 'uploads/units/23/movie.mp4' });
  add(204, { url: null });

  const queries = [], storageReads = [], requests = [], archives = [];
  const db = {
    async query(sql, params = []) {
      queries.push({ sql, params });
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
  const uploadBase = 'https://gallery.example.test/api/image';
  stubModule('../db', { pool: { query: db.query, getConnection: async () => db }, UPLOAD_BASE_URL: uploadBase,
    buildUploadUrl: value => uploadBase + value, buildInternalMediaUrl: value => value });
  stubModule('../config/keys', { JWT_SECRET: secret, UPLOAD_BASE_URL: uploadBase });
  const storage = require('../lib/cos_storage');
  t.mock.method(storage, 'isConfigured', () => true);
  t.mock.method(storage, 'getObject', async key => {
    storageReads.push(key);
    const id = Number(/^uploads\/units\/23\/original\/(\d+)\.jpg$/.exec(key)?.[1] || 0);
    return { Body: Readable.from([jpeg(id)]), ContentType: 'image/jpeg', ContentLength: 4 };
  });
  t.mock.method(storage, 'signedGetUrl', () => { throw Error('Delivery should only mint proxy URLs'); });

  const app = express();
  app.use(express.json());
  app.use('/api', require('../lib/iam_account_guard').bearerGuard(secret));
  app.use('/api/photos', require('../routes/photos'));
  app.use('/api/image', require('../routes/image_proxy'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolve => server.close(resolve)));

  const loggedIn = new Map([[TOKEN_KEY, token]]);
  const localStorage = {
    getItem: key => loggedIn.get(key) ?? null,
    setItem: (key, value) => loggedIn.set(key, value),
    removeItem: key => loggedIn.delete(key),
  };
  const browser = {
    localStorage,
    window: { localStorage, location: new URL(origin), addEventListener() {}, removeEventListener() {},
      setTimeout: task => task() },
    document: { body: { appendChild() {} }, createElement: () => ({ click() {}, remove() {} }) },
  };
  for (const [name, value] of Object.entries(browser)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  t.mock.method(URL, 'createObjectURL', blob => { archives.push(blob); return 'blob:test'; });
  t.mock.method(URL, 'revokeObjectURL', () => {});
  const fixtureState = {
    queries, requests, sqlite, storageReads, archives, afterManifest: null,
    async post(path, body, unit = 23) {
      return requestFetch(origin + path, { method: 'POST', headers: {
        Authorization: 'Bearer ' + token, 'x-mamage-unit-id': String(unit), 'Content-Type': 'application/json',
      }, body: JSON.stringify(body) });
    },
    get: path => requestFetch(origin + path),
  };
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    const target = new URL(path, origin);
    assert.equal(target.origin, origin);
    requests.push({ path, options });
    if (path.startsWith('/api/image/')) {
      assert.equal(options.credentials, 'omit');
      assert.equal(options.headers, undefined);
    }
    const res = await requestFetch(target, options);
    if (path === endpoint && fixtureState.afterManifest) await fixtureState.afterManifest(res);
    return res;
  });
  return fixtureState;
}

test('the registered photo handler, signed proxy and browser ZIP honor photo and session scope', async t => {
  const f = await fixture(t);
  await t.test('thirty originals use one source request and preserve ordered ZIP entries', async () => {
    const ids = Array.from({ length: 30 }, (_, index) => 129 - index);
    f.afterManifest = async res => {
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const { items } = await res.clone().json();
      assert.deepEqual(items.map(item => item.id), ids);
      assert.ok(items.every(item => item.url.startsWith('/api/image/') && item.url.endsWith('&original=1')));
      assert.equal(f.queries.filter(({ sql }) => sql.includes('SELECT p.id, p.url, p.type, p.playback_url')).length, 1);
      assert.equal(f.queries.filter(({ sql }) => sql.includes('SELECT ph.id, ph.project_id')).length, 1);
    };
    assert.equal(await downloadMediaDelivery(zipInput(ids)), 30);
    f.afterManifest = null;
    assert.equal(f.requests.filter(({ path }) => path === endpoint).length, 1);
    assert.deepEqual([...f.storageReads].sort(), ids.map(originalKey).sort());
    const zip = await JSZip.loadAsync(await f.archives.at(-1).arrayBuffer(), { checkCRC32: true });
    assert.deepEqual(await zip.file('图片/01_封面.jpg').async('nodebuffer'), jpeg(129));
    assert.deepEqual(await zip.file('图片/30.jpg').async('nodebuffer'), jpeg(100));
  });

  await t.test('a displayed crop and its explicit original share one authorization but retain different pixels', async () => {
    const first = f.storageReads.length;
    const manifestCount = () => f.requests.filter(({ path }) => path === endpoint).length;
    const before = manifestCount();
    const display = '/api/image/' + originalKey(100) + '?ma=expired';
    const photos = [display, display + '&original=1', display + '#mamage-photo=100'].map(url => ({ photoId: 100, url }));
    assert.equal(await downloadImagePack({ baseName: '图文', photos, workspaceId: 23 }), 3);
    assert.equal(manifestCount(), before + 1);
    assert.deepEqual(f.storageReads.slice(first).sort(), [
      'uploads/photo-edits/100/11111111-1111-1111-1111-111111111111/image.jpg', originalKey(100),
    ].sort());
    const zip = await JSZip.loadAsync(await f.archives.at(-1).arrayBuffer(), { checkCRC32: true });
    for (const [position, variant] of [0, 100, 0].entries()) {
      assert.deepEqual(await zip.file('图0' + (position + 1) + '.jpg').async('nodebuffer'), jpeg(variant));
    }
  });

  await t.test('private photos, wrong workspaces, videos and missing originals fail closed', async () => {
    const reads = f.storageReads.length;
    await assert.rejects(downloadMediaDelivery(zipInput([100, 201])), /404/);
    await assert.rejects(downloadMediaDelivery(zipInput([100], { workspaceId: 24 })), /404/);
    await assert.rejects(downloadMediaDelivery(zipInput([100], { workspaceId: 29 })), /403/);
    await assert.rejects(downloadMediaDelivery(zipInput([203])), /422/);
    await assert.rejects(downloadMediaDelivery(zipInput([204])), /409/);
    assert.equal(f.storageReads.length, reads);
    const tooMany = await f.post(endpoint, { photoIds: Array(31).fill(100) });
    assert.equal(tooMany.status, 413);
    const videoEndpoint = await f.post('/api/photos/video-downloads/source', { photoId: 100 });
    assert.equal(videoEndpoint.status, 422);
    assert.equal((await videoEndpoint.json()).error, 'VIDEOS_ONLY');

    setToken(otherToken);
    await assert.rejects(downloadMediaDelivery(zipInput([100])), /403/);
    setToken(token);
    assert.equal(await downloadMediaDelivery(zipInput([202])), 1);
    assert.equal(f.storageReads.at(-1), originalKey(202));
  });

  await t.test('issued links recheck the signed workspace, and account changes stop the export', async () => {
    const manifest = await f.post(endpoint, { photoIds: [100] });
    const source = (await manifest.json()).items[0].url;
    f.sqlite.exec(`
      INSERT INTO internal_shares VALUES (1,NULL,NULL,NULL,'read',24,7,23,'collection',1,1);
      INSERT INTO internal_share_items VALUES (1,100);
    `);
    const shared = await f.post(endpoint, { photoIds: [100] }, 24);
    assert.equal(shared.status, 200);
    const alternateSource = (await shared.json()).items[0].url;
    f.sqlite.exec('UPDATE photos SET unit_id=29 WHERE id=100');
    const misplaced = await f.post(endpoint, { photoIds: [100] }, 24);
    assert.equal(misplaced.status, 404);
    assert.deepEqual(await misplaced.json(), { error: 'PHOTO_NOT_FOUND' });
    f.sqlite.exec('UPDATE photos SET unit_id=23 WHERE id=100');
    f.sqlite.exec('UPDATE organization_unit_memberships SET removed_at=\'now\' WHERE unit_id=23 AND user_id=7');
    assert.equal((await f.get(source)).status, 403);
    const alternate = await f.get(alternateSource);
    assert.equal(alternate.status, 200);
    await alternate.arrayBuffer();
    f.sqlite.exec('UPDATE organization_unit_memberships SET removed_at=NULL WHERE unit_id=23 AND user_id=7');

    const reads = f.storageReads.length, downloads = f.archives.length;
    f.afterManifest = () => { setToken(otherToken); };
    await assert.rejects(downloadMediaDelivery(zipInput([100])), { code: 'AUTH_SESSION_CHANGED' });
    f.afterManifest = null;
    assert.equal(f.storageReads.length, reads);
    assert.equal(f.archives.length, downloads);
    setToken(token);

    f.sqlite.exec("DELETE FROM role_permissions WHERE role='viewer' AND permission='photos.view'");
    assert.equal((await f.get(source)).status, 403);
    f.sqlite.exec("INSERT INTO role_permissions VALUES ('viewer','photos.view')");

    f.sqlite.exec(`UPDATE iam_user_state SET media_revoked_before=${Date.now()} WHERE user_id=7`);
    assert.equal((await f.get(source)).status, 403);
  });
});
