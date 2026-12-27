const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { Readable } = require('node:stream');
const { mkdir, mkdtemp, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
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
const ticketEndpoint = '/api/photos/zip-ticket';
const ticketDownload = ticket => '/api/photos/zip?ticket=' + encodeURIComponent(ticket);
const draft = { title: '头图', body: '交付正文', platform: 'weibo', workspaceId: 23 };
const zipInput = (ids, options) => ({ ...draft, photos: ids.map(id => ({ id })), ...options });
const placement = (id, variant = 'original') => ({ id, variant });
const packInput = (platform, placements, texts) => ({
  photoIds: [...new Set(placements.map(({ id }) => id))],
  articlePack: { platform, placements, ...(texts !== undefined && { texts }) },
});

async function issuePack(f, body, unit) {
  const response = await f.post(ticketEndpoint, body, unit);
  const receipt = await response.json();
  assert.equal(response.status, 200, JSON.stringify(receipt).slice(0, 300));
  assert.equal(receipt.articlePack, true, 'the server must acknowledge article-pack support');
  assert.equal(typeof receipt.ticket, 'string');
  assert.ok(receipt.ticket && receipt.expiresInSeconds > 0);
  return receipt;
}

async function readTicketZip(f, ticket) {
  const response = await f.get(ticketDownload(ticket));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/zip\b/);
  assert.match(response.headers.get('content-disposition'), /^attachment\b/i);
  const bytes = await response.arrayBuffer();
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  return { zip, names: Object.values(zip.files).filter(entry => !entry.dir).map(entry => entry.name) };
}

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
  const pngKey = 'uploads/units/23/original/205.png';
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYfQAAAAASUVORK5CYII=', 'base64');
  add(205, { url: pngKey });

  const temp = await mkdtemp(join(tmpdir(), 'mamage-delivery-fixture-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const uploadRoot = join(temp, 'uploads');
  const queries = [], storageReads = [], requests = [], archives = [], heads = [];
  let inTransaction = false, checkedOut = 0;
  const runTransaction = sql => {
    sqlite.exec(sql);
    inTransaction = sql === 'BEGIN';
  };
  const metadata = { configured: true, head: async key => ({ ContentLength: key === pngKey ? pngBytes.length : 4 }) };
  const db = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      let arrayIndex = 0;
      const arrays = params.filter(Array.isArray);
      const query = sql.replaceAll('<=>', 'IS').replaceAll('IN (?)', () =>
        'IN (' + arrays[arrayIndex++].map(() => '?').join(',') + ')');
      return [sqlite.prepare(query).all(...params.flat())];
    },
    beginTransaction: async () => runTransaction('BEGIN'),
    commit: async () => runTransaction('COMMIT'),
    rollback: async () => runTransaction('ROLLBACK'),
    release() { checkedOut--; },
  };
  const uploadBase = 'https://gallery.example.test/api/image';
  stubModule('../db', { pool: { query: db.query, getConnection: async () => { checkedOut++; return db; } }, UPLOAD_BASE_URL: uploadBase,
    buildUploadUrl: value => uploadBase + value, buildInternalMediaUrl: value => value });
  stubModule('../config/keys', { JWT_SECRET: secret, UPLOAD_BASE_URL: uploadBase, UPLOAD_ABS_DIR: uploadRoot });
  const storage = require('../lib/cos_storage');
  t.mock.method(storage, 'isConfigured', () => metadata.configured);
  t.mock.method(storage, 'headObject', async (key, options) => {
    heads.push({ key, inTransaction, checkedOut, signal: options?.signal });
    return metadata.head(key, options);
  });
  t.mock.method(storage, 'getObject', async key => {
    storageReads.push(key);
    if (key === pngKey) return { Body: Readable.from([pngBytes]), ContentType: 'image/png', ContentLength: pngBytes.length };
    const id = Number(/^uploads\/units\/23\/original\/(\d+)\.jpg$/.exec(key)?.[1] || 0);
    return { Body: Readable.from([jpeg(id)]), ContentType: 'image/jpeg', ContentLength: 4 };
  });
  t.mock.method(storage, 'signedGetUrl', () => { throw Error('Delivery should only mint proxy URLs'); });

  const app = express();
  app.use(express.json({ limit: '9mb' }));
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
    queries, requests, sqlite, storageReads, archives, pngBytes, temp, heads, metadata, afterManifest: null,
    async post(path, body, unit = 23, signal) {
      return requestFetch(origin + path, { method: 'POST', signal, headers: {
        Authorization: 'Bearer ' + token, 'x-mamage-unit-id': String(unit), 'Content-Type': 'application/json',
      }, body: JSON.stringify(body) });
    },
    get: path => requestFetch(origin + path, { signal: AbortSignal.timeout(15000) }),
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
    f.sqlite.exec('UPDATE iam_user_state SET media_revoked_before=0 WHERE user_id=7');
  });

  await t.test('size hints are opt-in and use the verified original and saved display in input order', async () => {
    const offset = f.heads.length, reads = f.storageReads.length;
    for (const options of [{}, { includeSizes: false }, { includeSizes: 'true' }]) {
      const response = await f.post(endpoint, { photoIds: [100], ...options });
      assert.equal(response.status, 200);
      assert.deepEqual(Object.keys((await response.json()).items[0]).sort(), ['id', 'url']);
    }
    assert.equal(f.heads.length, offset);
    const displayKey = 'uploads/photo-edits/100/11111111-1111-1111-1111-111111111111/image.jpg';
    const local = join(f.temp, originalKey(101));
    await mkdir(dirname(local), { recursive: true });
    await writeFile(local, Buffer.alloc(123));
    const originalHead = f.metadata.head;
    f.metadata.head = async key => ({ ContentLength: key === displayKey ? 321 : key === originalKey(101) ? 4 : 456 });
    try {
      const response = await f.post(endpoint, { photoIds: [101, 100, 101, 102], includeSizes: true });
      assert.equal(response.status, 200);
      const { items } = await response.json();
      assert.deepEqual(items.map(({ id, originalBytes, displayBytes }) => [id, originalBytes, displayBytes]), [
        [101, 4, 4], [100, 456, 321], [101, 4, 4], [102, 456, 456],
      ]);
      assert.ok(items.every(item => item.url.startsWith('/api/image/uploads/') && item.url.endsWith('&original=1')));
      const heads = f.heads.slice(offset);
      assert.deepEqual(heads.map(item => item.key).sort(), [displayKey, originalKey(100), originalKey(101), originalKey(102)].sort());
      assert.ok(heads.every(item => !item.inTransaction && item.checkedOut === 0 && item.signal instanceof AbortSignal));
      assert.equal(f.storageReads.length, reads);
      const signed = await f.get(items[0].url);
      assert.equal((await signed.arrayBuffer()).byteLength, items[0].originalBytes);

      f.metadata.head = async () => { throw new Error('COS metadata unavailable'); };
      const missing = await f.post(endpoint, { photoIds: [101], includeSizes: true });
      assert.equal(missing.status, 200);
      assert.equal(Object.hasOwn((await missing.json()).items[0], 'originalBytes'), false);

      f.metadata.configured = false;
      const localOnly = await f.post(endpoint, { photoIds: [101], includeSizes: true });
      assert.equal(localOnly.status, 200);
      const [item] = (await localOnly.json()).items;
      assert.deepEqual([item.originalBytes, item.displayBytes], [123, 123]);
    } finally {
      f.metadata.configured = true;
      f.metadata.head = originalHead;
      await rm(local);
    }
  });

  await t.test('only authorized safe sources are probed and unknown sizes leave signed items usable', async () => {
    const offset = f.heads.length;
    const requested = photoIds => f.post(endpoint, { photoIds, includeSizes: true });
    assert.equal((await requested([100, 201])).status, 404);
    assert.equal((await requested([100, 203])).status, 422);
    assert.equal((await f.post(endpoint, { photoIds: [100], includeSizes: true }, 29)).status, 403);
    assert.equal(f.heads.length, offset);

    const outside = join(f.temp, 'outside.jpg');
    const alias = join(f.temp, originalKey(103));
    await writeFile(outside, Buffer.alloc(37));
    await symlink(outside, alias);
    const sources = new Map([
      [104, 'https://outside.invalid/uploads/units/23/original/104.jpg'],
      [105, 'uploads/units/24/original/105.jpg'],
      [106, 'uploads/units/23/thumbs/thumb_106.jpg'],
    ]);
    const setUrl = f.sqlite.prepare('UPDATE photos SET url = ? WHERE id = ?');
    for (const [id, url] of sources) setUrl.run(url, id);
    const originalHead = f.metadata.head;
    f.metadata.head = async key => {
      if (key === originalKey(100)) return { ContentLength: 12 };
      if (key === originalKey(102)) return { ContentLength: Number.MAX_SAFE_INTEGER + 1 };
      if (key === originalKey(103)) return { ContentLength: 0 };
      if (key === originalKey(107)) return { ContentLength: 38, ContentType: 'video/mp4' };
      throw new Error('Object metadata unavailable');
    };
    try {
      const response = await requested([100, 102, 103, 104, 105, 106, 107]);
      assert.equal(response.status, 200);
      const { items } = await response.json();
      assert.equal(items[0].originalBytes, 12);
      assert.equal(Object.hasOwn(items[0], 'displayBytes'), false);
      assert.ok(items.slice(1).every(item => Object.keys(item).length === 2));
      assert.deepEqual(f.heads.slice(offset).map(item => item.key).sort(), [
        originalKey(100), originalKey(102), originalKey(103), originalKey(107),
        'uploads/photo-edits/100/11111111-1111-1111-1111-111111111111/image.jpg',
      ].sort());
      const image = await f.get(items[0].url.replace('&original=1', ''));
      assert.equal(image.status, 200);
      assert.deepEqual(Buffer.from(await image.arrayBuffer()), jpeg(0));

      f.metadata.configured = false;
      const unsafeLocal = await requested([103]);
      assert.equal(unsafeLocal.status, 200);
      assert.equal(Object.hasOwn((await unsafeLocal.json()).items[0], 'originalBytes'), false);
    } finally {
      f.metadata.configured = true;
      f.metadata.head = originalHead;
      for (const id of sources.keys()) setUrl.run(originalKey(id), id);
      await rm(alias);
    }
  });

  await t.test('slow metadata obeys the shared concurrency budget and does not delay signing indefinitely', { timeout: 4000 }, async () => {
    const originalHead = f.metadata.head;
    const start = f.heads.length;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.metadata.head = () => {
      if (f.heads.length === start + 4) entered.resolve();
      return release.promise;
    };
    const first = f.post(endpoint, { photoIds: [110, 111, 112, 113], includeSizes: true });
    try {
      await entered.promise;
      const concurrent = await f.post(endpoint, { photoIds: [114], includeSizes: true });
      assert.equal(concurrent.status, 200);
      assert.deepEqual(Object.keys((await concurrent.json()).items[0]).sort(), ['id', 'url']);
      const response = await first;
      assert.equal(response.status, 200);
      assert.ok((await response.json()).items.every(item => Object.keys(item).length === 2));
      const afterTimeout = await f.post(endpoint, { photoIds: [115], includeSizes: true });
      assert.equal(afterTimeout.status, 200);
      assert.equal(Object.hasOwn((await afterTimeout.json()).items[0], 'originalBytes'), false);
      assert.equal(f.heads.length, start + 4);
      assert.ok(f.heads.slice(start).every(({ signal }) => signal.aborted));
    } finally {
      release.resolve({ ContentLength: 10 });
      f.metadata.head = originalHead;
    }
  });

  await t.test('cancelling a manifest aborts its outstanding COS reads and frees capacity', { timeout: 4000 }, async () => {
    const originalHead = f.metadata.head;
    const start = f.heads.length;
    const entered = Promise.withResolvers();
    const aborted = Promise.withResolvers();
    let cancelled = 0, deadline;
    const controller = new AbortController();
    f.metadata.head = (key, { signal }) => {
      if (key === originalKey(114)) return originalHead(key);
      if (f.heads.length === start + 4) entered.resolve();
      return new Promise(resolve => signal.addEventListener('abort', () => {
        if (++cancelled === 4) aborted.resolve();
        resolve();
      }, { once: true }));
    };
    const first = f.post(endpoint, { photoIds: [110, 111, 112, 113, 115], includeSizes: true }, 23, controller.signal);
    const rejected = assert.rejects(first, { name: 'AbortError' });
    try {
      await entered.promise;
      const prompt = new Promise((_, reject) => {
        deadline = setTimeout(() => reject(Error('COS probes outlived the cancelled request')), 350);
      });
      controller.abort();
      await Promise.all([rejected, Promise.race([aborted.promise, prompt])]);
      const next = await f.post(endpoint, { photoIds: [114], includeSizes: true });
      assert.equal(next.status, 200);
      assert.equal((await next.json()).items[0].originalBytes, 4);
      assert.deepEqual(f.heads.slice(start).map(({ key }) => key).sort(), [110, 111, 112, 113, 114].map(originalKey).sort());
    } finally {
      clearTimeout(deadline);
      controller.abort();
      f.metadata.head = originalHead;
    }
  });

  await t.test('revocation during COS metadata lookup prevents a signed response', { timeout: 4000 }, async () => {
    const removal = "UPDATE organization_unit_memberships SET removed_at='now' WHERE unit_id=23 AND user_id=7";
    const restore = 'UPDATE organization_unit_memberships SET removed_at=NULL WHERE unit_id=23 AND user_id=7';
    const role = "DELETE FROM role_permissions WHERE role='viewer' AND permission='photos.view'";
    const grant = "INSERT INTO role_permissions VALUES ('viewer','photos.view')";
    const account = 'UPDATE iam_user_state SET disabled=1 WHERE user_id=7';
    const enable = 'UPDATE iam_user_state SET disabled=0 WHERE user_id=7';
    const originalHead = f.metadata.head;
    for (const [revoke, reset] of [[removal, restore], [role, grant], [account, enable]]) {
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      f.metadata.head = () => { entered.resolve(); return release.promise; };
      const pending = f.post(endpoint, { photoIds: [101], includeSizes: true });
      try {
        await entered.promise;
        f.sqlite.exec(revoke);
        release.resolve({ ContentLength: 19 });
        const response = await pending;
        assert.equal(response.status, 403);
        assert.equal(Object.hasOwn(await response.json(), 'items'), false);
      } finally {
        release.resolve();
        f.sqlite.exec(reset);
        f.metadata.head = originalHead;
      }
    }
  });

  await t.test('a saved display changed during probing does not inherit an old size', { timeout: 4000 }, async () => {
    const originalHead = f.metadata.head;
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const adjustment = f.sqlite.prepare('SELECT adjustments FROM photos WHERE id=100').get().adjustments;
    const update = f.sqlite.prepare('UPDATE photos SET adjustments=? WHERE id=100');
    f.metadata.head = async key => {
      if (key === originalKey(100)) return { ContentLength: 4 };
      entered.resolve();
      return release.promise;
    };
    const pending = f.post(endpoint, { photoIds: [100], includeSizes: true });
    try {
      await entered.promise;
      update.run(adjustment.replaceAll('11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'));
      release.resolve({ ContentLength: 19 });
      const response = await pending;
      assert.equal(response.status, 200);
      const [item] = (await response.json()).items;
      assert.equal(item.originalBytes, 4);
      assert.equal(Object.hasOwn(item, 'displayBytes'), false);
    } finally {
      release.resolve();
      update.run(adjustment);
      f.metadata.head = originalHead;
    }
  });

  await t.test('legacy zip tickets still download deduplicated photos in selection order', async () => {
    const response = await f.post(ticketEndpoint, { photoIds: [102, 101, 102], zipName: 'legacy-fixture' });
    assert.equal(response.status, 200);
    const receipt = await response.json();
    assert.notEqual(receipt.articlePack, true);
    const { zip, names } = await readTicketZip(f, receipt.ticket);
    assert.equal(names.length, 2);
    const images = await Promise.all(names.map(name => zip.file(name).async('nodebuffer')));
    assert.deepEqual(images, [jpeg(102), jpeg(101)]);
  });

  await t.test('native social packs preserve UTF-8 bytes, cover order and repeated display/original positions', async () => {
    const texts = { title: ' 开场标题 \r\n', body: '中文正文 🎬\r\n\n保留尾空格  \n', captions: '封面\r\n第二张\n' };
    const positions = [placement(205), placement(100, 'display'), placement(100), placement(100, 'display'), placement(101)];
    for (const platform of ['xiaohongshu', 'weibo']) {
      const copies = platform === 'xiaohongshu' ? texts : { ...texts, captions: '' };
      const body = packInput(platform, positions, copies);
      assert.deepEqual(body.photoIds, [205, 100, 101]);
      const reads = f.storageReads.length;
      const { ticket } = await issuePack(f, body);
      assert.equal(f.storageReads.length, reads, 'minting a ticket does not read image bytes');
      const { zip, names } = await readTicketZip(f, ticket);
      const images = ['图片/01_封面.png', '图片/02.jpg', '图片/03.jpg', '图片/04.jpg', '图片/05.jpg'];
      assert.deepEqual(names.filter(name => name.startsWith('图片/')), images);
      assert.deepEqual(new Set(f.storageReads.slice(reads)), new Set([
        'uploads/units/23/original/205.png',
        'uploads/photo-edits/100/11111111-1111-1111-1111-111111111111/image.jpg',
        originalKey(100), originalKey(101),
      ]));
      const textNames = ['标题.txt', '正文.txt', ...(copies.captions ? ['图题.txt'] : [])];
      assert.deepEqual(names.filter(name => !name.startsWith('图片/')).sort(), textNames.sort());
      for (const [index, bytes] of [f.pngBytes, jpeg(0), jpeg(100), jpeg(0), jpeg(101)].entries()) {
        assert.deepEqual(await zip.file(images[index]).async('nodebuffer'), bytes);
      }
      for (const [filename, key] of [['标题.txt', 'title'], ['正文.txt', 'body'], ['图题.txt', 'captions']]) {
        if (copies[key]) assert.deepEqual(await zip.file(filename).async('nodebuffer'), Buffer.from(copies[key], 'utf8'));
      }
      assert.equal((await f.get(ticketDownload(ticket))).status, 401, 'native tickets are single-use');
    }
  });

  await t.test('native WeChat pack uses the position count for numbering and contains only images', async () => {
    for (const count of [3, 1000]) {
      const positions = Array.from({ length: count }, (_, index) => index === count - 1 ? placement(205) : placement(101));
      const { ticket } = await issuePack(f, packInput('wechat_article', positions));
      const { zip, names } = await readTicketZip(f, ticket);
      const width = count === 3 ? 2 : 4;
      assert.deepEqual(names, Array.from({ length: count }, (_, index) =>
        '图' + String(index + 1).padStart(width, '0') + (index === count - 1 ? '.png' : '.jpg')));
      assert.deepEqual(await zip.file(names[0]).async('nodebuffer'), jpeg(101));
      assert.deepEqual(await zip.file(names.at(-1)).async('nodebuffer'), f.pngBytes);
    }
  });

  await t.test('article tickets enforce shape, selection and per-platform position and text limits', async () => {
    const texts = { title: '中', body: '字'.repeat(174761) + 'aa' };
    assert.equal(Buffer.byteLength(texts.title + texts.body), 512 * 1024);
    const social = packInput('weibo', Array.from({ length: 30 }, () => placement(100)), texts);
    const cases = [
      ['null article pack', { photoIds: [100], articlePack: null }, 400],
      ['unknown platform', packInput('other', [placement(100)], texts), 400],
      ['invalid variant', packInput('wechat_article', [placement(100, 'thumb')]), 400],
      ['invalid ID', { ...social, articlePack: { ...social.articlePack, placements: [placement('100')] } }, 400],
      ['empty placements', { ...social, articlePack: { ...social.articlePack, placements: [] } }, 400],
      ['missing authorized ID', { ...social, articlePack: { ...social.articlePack, placements: [placement(201)] } }, 400],
      ['extra ID outside positions', { ...social, photoIds: [100, 101] }, 400],
      ['missing text', packInput('xiaohongshu', [placement(100)]), 400],
      ['invalid title', packInput('weibo', [placement(100)], { title: [], body: '正文' }), 400],
      ['invalid captions', packInput('weibo', [placement(100)], { title: '标题', body: '正文', captions: 1 }), 400],
      ['WeChat has no text', packInput('wechat_article', [placement(100)], { title: '标题', body: '正文' }), 400],
      ['31 social positions', packInput('xiaohongshu', Array.from({ length: 31 }, () => placement(100)), texts), 413],
      ['1001 WeChat positions', packInput('wechat_article', Array.from({ length: 1001 }, () => placement(100))), 413],
      ['one UTF-8 byte over the combined limit', packInput('weibo', [placement(100)], { ...texts, captions: 'x' }), 413],
    ];
    const reads = f.storageReads.length;
    for (const [label, body, status] of cases) {
      const response = await f.post(ticketEndpoint, body);
      assert.equal(response.status, status, label);
      assert.equal((await response.json()).ticket, undefined, label);
    }
    assert.equal(f.storageReads.length, reads);
    const { ticket } = await issuePack(f, social);
    const { zip, names } = await readTicketZip(f, ticket);
    const pictures = names.filter(name => name.startsWith('图片/'));
    assert.equal(pictures.length, 30);
    assert.equal(pictures.at(-1), '图片/30.jpg');
    assert.deepEqual(await zip.file('正文.txt').async('nodebuffer'), Buffer.from(texts.body, 'utf8'));
  });

  await t.test('native article tickets fail closed before storage on expiry or permission changes', async t => {
    const body = packInput('wechat_article', [placement(100, 'display'), placement(100)]);
    const blocked = await f.post(ticketEndpoint, packInput('wechat_article', [placement(201)]));
    assert.equal(blocked.status, 404);
    assert.equal((await blocked.json()).ticket, undefined);
    const wrongUnit = await f.post(ticketEndpoint, packInput('wechat_article', [placement(101)]), 24);
    assert.equal(wrongUnit.status, 404);

    const expired = await issuePack(f, body);
    const afterExpiry = Date.now() + (expired.expiresInSeconds + 2) * 1000;
    const reads = f.storageReads.length;
    const clock = t.mock.method(Date, 'now', () => afterExpiry);
    try {
      const response = await f.get(ticketDownload(expired.ticket));
      assert.equal(response.status, 410);
    } finally { clock.mock.restore(); }

    const revokedRole = await issuePack(f, body);
    f.sqlite.exec("DELETE FROM role_permissions WHERE role='viewer' AND permission='photos.view'");
    try {
      assert.equal((await f.get(ticketDownload(revokedRole.ticket))).status, 403);
    } finally { f.sqlite.exec("INSERT INTO role_permissions VALUES ('viewer','photos.view')"); }

    const revokedUnit = await issuePack(f, body);
    f.sqlite.exec("UPDATE organization_unit_memberships SET removed_at='now' WHERE unit_id=23 AND user_id=7");
    try {
      assert.equal((await f.get(ticketDownload(revokedUnit.ticket))).status, 403);
    } finally { f.sqlite.exec('UPDATE organization_unit_memberships SET removed_at=NULL WHERE unit_id=23 AND user_id=7'); }

    const reassigned = await issuePack(f, body);
    f.sqlite.exec('UPDATE photos SET project_id=2 WHERE id=100');
    try {
      assert.equal((await f.get(ticketDownload(reassigned.ticket))).status, 404);
    } finally { f.sqlite.exec('UPDATE photos SET project_id=1 WHERE id=100'); }

    const revokedSession = await issuePack(f, body);
    f.sqlite.exec('UPDATE iam_user_state SET disabled=1 WHERE user_id=7');
    try {
      assert.equal((await f.get(ticketDownload(revokedSession.ticket))).status, 401);
    } finally { f.sqlite.exec('UPDATE iam_user_state SET disabled=0 WHERE user_id=7'); }
    assert.equal(f.storageReads.length, reads);
  });
});
