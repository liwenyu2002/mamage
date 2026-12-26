const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs'), vm = require('node:vm'), { createRequire } = require('node:module');
const { Readable } = require('node:stream');
const express = require('express');
process.env.MEDIA_URL_SECRET = 'isolated-share-original-test-secret';

function load(file, deps) {
  const module = { exports: {} }, actual = createRequire(file);
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { module, exports: module.exports, process, console, Buffer, URL,
    AbortController, setTimeout, clearTimeout,
    require: key => Object.hasOwn(deps, key) ? deps[key] : actual(key) }, { filename: file });
  return module.exports;
}
function fixture({ planFor = () => false, storageObjects } = {}) {
  const db = new DatabaseSync(':memory:');
  db.function('NOW', () => '2026-10-22 00:00:00');
  db.function('UUID', () => require('crypto').randomUUID());
  db.exec(`CREATE TABLE organizations(id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE organization_units(id INTEGER PRIMARY KEY, organization_id INTEGER, name TEXT, archived_at TEXT);
    CREATE TABLE users(id INTEGER PRIMARY KEY, organization_id INTEGER, name TEXT);
    CREATE TABLE organization_unit_memberships(unit_id INTEGER, user_id INTEGER, removed_at TEXT);
    CREATE TABLE projects(id INTEGER PRIMARY KEY AUTOINCREMENT, organization_id INTEGER, unit_id INTEGER,
      admin_id INTEGER, restricted_to_user_id INTEGER, name TEXT, description TEXT, meta TEXT, tags TEXT,
      type TEXT, event_date TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE photos(id INTEGER PRIMARY KEY, uuid TEXT, organization_id INTEGER, unit_id INTEGER, project_id INTEGER,
      photographer_id INTEGER, type TEXT, title TEXT, description TEXT, tags TEXT, timeline_section_id INTEGER,
      url TEXT, thumb_url TEXT, public_download_url TEXT, playback_url TEXT, adjustments TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE project_timeline_sections(id INTEGER, project_id INTEGER, name TEXT, section_time TEXT, sort_order INTEGER);
    CREATE TABLE folder_shares(id INTEGER PRIMARY KEY AUTOINCREMENT, organization_id INTEGER, source_unit_id INTEGER,
      source_folder_id TEXT, folder_name TEXT, target_unit_id INTEGER, target_user_id INTEGER, mode TEXT,
      created_by INTEGER, expires_at TEXT, revoked_at TEXT, created_at TEXT DEFAULT '2026-10-22', snapshot_json TEXT);
    CREATE TABLE internal_shares(id INTEGER PRIMARY KEY AUTOINCREMENT, organization_id INTEGER, source_unit_id INTEGER,
      target_unit_id INTEGER, target_user_id INTEGER, share_type TEXT, mode TEXT, project_id INTEGER, created_by INTEGER,
      expires_at TEXT, revoked_at TEXT, snapshot_json TEXT, folder_share_id INTEGER, created_at TEXT DEFAULT '2026-10-22');
    CREATE TABLE internal_share_items(id INTEGER PRIMARY KEY AUTOINCREMENT, share_id INTEGER, photo_id INTEGER, snapshot_json TEXT);
    CREATE TABLE share_links(id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE, share_type TEXT, project_id INTEGER,
      title TEXT, created_by INTEGER, organization_id INTEGER, unit_id INTEGER, sync_mode TEXT, expires_at TEXT,
      revoked_at TEXT, created_at TEXT, folder_share_id INTEGER);
    CREATE TABLE share_link_items(id INTEGER PRIMARY KEY AUTOINCREMENT, share_id INTEGER, photo_id INTEGER, sort_order INTEGER, UNIQUE(share_id, photo_id));
    CREATE TABLE organization_copy_jobs(id INTEGER PRIMARY KEY AUTOINCREMENT, share_id INTEGER, organization_id INTEGER,
      target_unit_id INTEGER, requested_by INTEGER, system_initiated INTEGER, status TEXT DEFAULT 'queued', result_json TEXT,
      error_code TEXT, copied_bytes INTEGER DEFAULT 0);
    CREATE TABLE album_desktop_workspaces(organization_id INTEGER, unit_key INTEGER, state TEXT, revision INTEGER DEFAULT 0, PRIMARY KEY(organization_id,unit_key));
    CREATE TABLE album_desktop_users(user_id INTEGER, organization_id INTEGER, unit_key INTEGER, state TEXT, revision INTEGER DEFAULT 0, PRIMARY KEY(user_id,organization_id,unit_key));
    CREATE TABLE organization_access_audit(id INTEGER PRIMARY KEY, organization_id INTEGER, unit_id INTEGER, user_id INTEGER, action TEXT, resource_type TEXT, resource_id INTEGER, details TEXT);
    INSERT INTO organizations VALUES(2,'College'),(3,'Other college');
    INSERT INTO organization_units VALUES(1,2,'Source',NULL),(2,2,'Recipient',NULL),(3,2,'Other',NULL),(4,3,'Foreign',NULL);
    INSERT INTO users VALUES(7,2,'Source editor'),(67,2,'Recipient'),(68,2,'Peer'),(90,3,'Foreign');
    INSERT INTO organization_unit_memberships VALUES(1,7,NULL),(2,67,NULL),(2,68,NULL),(4,90,NULL);
    INSERT INTO projects(id,organization_id,unit_id,admin_id,name) VALUES(76,2,1,7,'Original'),(77,2,1,7,'Nested'),(78,2,1,7,'Outside'),(81,2,2,67,'Borrowed'),(99,2,1,7,'Private');
    UPDATE projects SET restricted_to_user_id=7 WHERE id=99;
    INSERT INTO photos(id,organization_id,unit_id,project_id,photographer_id,type,title,url,thumb_url,public_download_url) VALUES
      (1,2,1,76,7,'normal','One','/uploads/units/1/one.jpg','/uploads/units/1/thumb.jpg','/uploads/units/1/download.jpg'),
      (2,2,1,77,7,'normal','Two','/uploads/units/1/two.jpg','/uploads/units/1/thumb2.jpg','/uploads/units/1/download2.jpg'),
      (3,2,1,78,7,'normal','Outside','outside.jpg','outside-thumb.jpg',NULL),
      (9,2,1,99,7,'normal','Private','private.jpg','private-thumb.jpg',NULL);`);
  const groups = [{ id: 'root', name: 'Root', kind: 'manual', parentId: null, projectIds: [76, 99, 81], createdBy: 7 },
    { id: 'child', name: 'Child', kind: 'manual', parentId: 'root', projectIds: [77], createdBy: 7 },
    { id: 'outside', name: 'Outside', kind: 'manual', parentId: null, projectIds: [78], createdBy: 7 }];
  db.prepare('INSERT INTO album_desktop_workspaces(organization_id,unit_key,state) VALUES (2,1,?)').run(JSON.stringify({ groups }));
  let wakes = 0, failure = null;
  const queries = [], queryPlans = [];
  const query = async (raw, params = []) => {
    queries.push(raw);
    if (/^SET TRANSACTION/.test(raw)) return [[]];
    if (failure && raw.includes(failure)) throw Error('injected failure');
    let sql = raw.replace(/\s+FOR (?:UPDATE|SHARE)\b/g, '').replace(/INSERT IGNORE/g, 'INSERT OR IGNORE').replace(/<=>/g, 'IS')
      .replace(/JSON_ARRAYAGG\(/g, 'json_group_array(');
    const bound = [];
    sql = sql.replace(/\?/g, () => {
      const param = params[bound.parameterIndex || 0]; bound.parameterIndex = (bound.parameterIndex || 0) + 1;
      if (Array.isArray(param) && Array.isArray(param[0])) return param.map(row => '(' + row.map(value => { bound.push(value); return '?'; }).join(',') + ')').join(',');
      if (Array.isArray(param)) { bound.push(...param); return param.map(() => '?').join(','); }
      bound.push(Object.prototype.toString.call(param) === '[object Date]' ? param.toISOString().slice(0,19).replace('T',' ') : param === undefined ? null : typeof param === 'boolean' ? Number(param) : param); return '?';
    });
    if (planFor(raw)) queryPlans.push(db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...bound));
    const statement = db.prepare(sql);
    if (/^\s*(SELECT|WITH)\b/i.test(sql)) return [statement.all(...bound)];
    const result = statement.run(...bound);
    return [{ insertId: Number(result.lastInsertRowid), affectedRows: Number(result.changes) }];
  };
  const conn = { query, beginTransaction: async () => db.exec('BEGIN'), commit: async () => db.exec('COMMIT'),
    rollback: async () => { if (db.isTransaction) db.exec('ROLLBACK'); }, release() {} };
  const pool = { query, getConnection: async () => conn };
  const access = load(require.resolve('../lib/workspace_access'), { '../db': { pool } });
  const policy = load(require.resolve('../lib/internal_share_policy'), { '../db': { pool }, './workspace_access': access });
  const media = { buildMediaUrl: value => value || null };
  const shared = load(require.resolve('../lib/shared_albums'), { '../db': { pool }, './media_access': media, './workspace_access': access });
  const folders = require('../lib/folder_shares');
  const mediaAcl = load(require.resolve('../lib/media_access'), { '../db': { pool, UPLOAD_BASE_URL: 'http://media.test/api/image',
    buildUploadUrl: value => value ? 'http://media.test/api/image/' + String(value).replace(/^\//, '') : null },
    './cos_storage': { keyFromUrlOrPath: value => String(value || '').replace(/^\//, ''), isSafeKey: key => !key.includes('..') },
    './workspace_access': access, './folder_shares': folders });
  media.publicPhotoMedia = mediaAcl.publicPhotoMedia;
  const common = { '../db': { pool }, '../lib/workspace_access': access, '../lib/internal_share_policy': policy,
    '../lib/media_access': media, '../lib/shared_albums': shared, '../lib/organization_copy_worker': { wake() { wakes++; } },
    '../lib/permissions': { requirePermission: () => (req, res, next) => req.workspace.userId ? next() : res.status(401).json({ error: 'UNAUTHORIZED' }) } };
  const folderRouter = load(require.resolve('../routes/folder_shares'), common);
  const internalRouter = load(require.resolve('../routes/internal_shares'), common);
  const desktopRouter = load(require.resolve('../routes/album_desktop'), common);
  const publicModule = load(require.resolve('../lib/public_folder_share'), { './media_access': media });
  const downloadedKeys = [];
  const probedKeys = [];
  const objectBytes = key => {
    if (!storageObjects) return Buffer.from(key);
    const object = storageObjects.get(key);
    if (object instanceof Error) throw object;
    if (!object) throw Object.assign(new Error('missing fixture object'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
    return object;
  };
  const publicDownloads = load(require.resolve('../lib/public_share_download'), {
    './media_access': mediaAcl, './cos_storage': { isSafeKey: key => !key.includes('..'),
      buildAttachmentDisposition: require('../lib/cos_storage').buildAttachmentDisposition,
      extFromFilenameOrMime: require('../lib/cos_storage').extFromFilenameOrMime,
      headObject: async key => {
        probedKeys.push(key);
        return { ContentLength: objectBytes(key).length, ContentType: 'image/jpeg' };
      },
      getObject: async key => {
        downloadedKeys.push(key);
        const bytes = objectBytes(key);
        return { Body: Readable.from([bytes]), ContentLength: bytes.length, ContentType: 'image/jpeg' };
      } },
  });
  const shareRouter = load(require.resolve('../routes/share'), { ...common, '../lib/public_folder_share': publicModule,
    '../lib/public_share_download': publicDownloads });
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('x-anonymous')) return next();
    const userId = Number(req.get('x-user') || 7), unitId = Number(req.get('x-unit') || (userId === 7 ? 1 : 2));
    req.workspace = { enabled: true, userId, orgId: userId === 90 ? 3 : 2, unitId, role: req.get('x-role') || 'editor', collegeAdmin: false,
      ownPhotosOnly: req.get('x-own-only') === '1' };
    req.user = { id: userId, organization_id: req.workspace.orgId }; next(); });
  app.use('/folder-shares', folderRouter); app.use('/desktop', desktopRouter); app.use('/share', shareRouter);
  app.use('/internal-shares', internalRouter);
  return { db, conn, pool, access, folders, shared, groups, app, mediaAcl, queries, queryPlans, downloadedKeys, probedKeys,
    get wakes() { return wakes; }, inject: value => { failure = value; } };
}
async function serve(f, run) {
  const server = f.app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  try { await run(async (path, { method = 'GET', body, user = 7, unit, role, ownOnly } = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method,
      headers: { 'Content-Type': 'application/json', ...(user === null ? { 'x-anonymous': '1' } : { 'x-user': String(user) }),
        ...(unit ? { 'x-unit': String(unit) } : {}), ...(role ? { 'x-role': role } : {}),
        ...(ownOnly ? { 'x-own-only': '1' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const binary = response.headers.get('content-disposition')?.startsWith('attachment');
    return { status: response.status, headers: response.headers, body: binary ? Buffer.from(await response.arrayBuffer()) : await response.json() };
  }); } finally { await new Promise(resolve => server.close(resolve)); f.db.close(); }
}
const create = (call, patch = {}) => call('/folder-shares', { method: 'POST', body: { folderId: 'root', mode: 'read', targetUnitId: 2, ...patch } });
const scope = (unitId, userId = unitId === 1 ? 7 : 67) => ({ enabled: true, orgId: 2, unitId, userId, role: 'editor', collegeAdmin: false });

test('anonymous share ZIPs use shared originals and playable videos within the approved scope', async () => {
  const f = fixture();
  f.db.exec(`INSERT INTO share_links(id,code,share_type,project_id,organization_id,unit_id,sync_mode,expires_at)
    VALUES(90,'download-test','project',76,2,1,'approval','2099-01-01');
    INSERT INTO photos(id,organization_id,unit_id,project_id,photographer_id,type,title,url,thumb_url,playback_url)
    VALUES(4,2,1,76,7,'video','One','/uploads/units/1/source.mov','/uploads/units/1/poster.jpg','/uploads/units/1/playback.mp4'),
          (5,2,1,76,7,'video','Poster only','/uploads/units/1/hidden.mov','/uploads/units/1/poster.jpg',NULL),
          (6,2,1,76,7,'normal','Not approved','/uploads/units/1/hidden.jpg',NULL,NULL);
    INSERT INTO share_link_items(share_id,photo_id,sort_order) VALUES(90,1,0),(90,4,1),(90,5,2);`);
  await serve(f, async call => {
    const issue = photoIds => call('/share/download-test/download-ticket', { method: 'POST', body: { photoIds }, user: null });
    const get = ticket => call('/share/download-test/download?ticket=' + ticket, { user: null });
    assert.equal((await issue([1, 2])).status, 404);
    assert.equal((await issue([1, 6])).status, 404);
    assert.equal((await issue([1, 5])).status, 409);
    assert.equal((await issue([1, '4oops'])).status, 400);
    assert.deepEqual(f.downloadedKeys, []);
    const prepared = await issue([4, 4, 1]);
    assert.equal(prepared.status, 200);
    const zip = await get(prepared.body.ticket);
    assert.equal(zip.status, 200);
    assert.equal(zip.body.subarray(0, 2).toString(), 'PK');
    assert.match(zip.headers.get('content-disposition'), /^attachment/);
    assert.deepEqual(f.downloadedKeys, ['uploads/units/1/playback.mp4', 'uploads/units/1/one.jpg']);
    assert.ok(zip.body.includes(Buffer.from('One_4.mp4')) && zip.body.includes(Buffer.from('One_1.jpg')));
    assert.equal((await get(prepared.body.ticket)).status, 410);
    const revoked = await issue([1, 4]);
    f.db.exec("UPDATE share_links SET revoked_at='2026-10-22' WHERE id=90");
    assert.equal((await get(revoked.body.ticket)).status, 410);
    assert.equal((await issue([1, 4])).status, 410);
  });
});

test('public share expiry agrees across the gallery, media and ZIP endpoints', async () => {
  const f = fixture();
  f.db.exec(`INSERT INTO share_links(id,code,share_type,project_id,organization_id,unit_id,sync_mode,expires_at)
    VALUES(90,'no-expiry','project',76,2,1,'approval',NULL),
          (91,'legacy-no-expiry','project',77,2,NULL,'automatic',NULL);
    INSERT INTO share_link_items(share_id,photo_id,sort_order) VALUES(90,1,0);
    UPDATE photos SET unit_id=NULL, url='/uploads/legacy-two.jpg', thumb_url=NULL WHERE id=2;`);
  await serve(f, async call => {
    const issue = (code, photoId) => call('/share/' + code + '/download-ticket', {
      method: 'POST', body: { photoIds: [photoId] }, user: null,
    });
    const expired = await call('/share/no-expiry', { user: null });
    assert.equal(expired.status, 410);
    assert.equal(expired.body.error, 'EXPIRED');
    const expiredUrl = new URL(f.mediaAcl.buildShareOriginalUrl('/uploads/units/1/one.jpg', { shareId: 90, photoId: 1 }));
    assert.equal(await f.mediaAcl.authorizeMediaKey('uploads/units/1/one.jpg', expiredUrl.searchParams.get('ma'), f.pool), false);
    assert.equal((await issue('no-expiry', 1)).status, 410);
    assert.equal((await call('/share/no-expiry/pending', { role: 'manager' })).status, 404);
    assert.deepEqual((await call('/share/mine')).body, []);
    const legacy = await call('/share/legacy-no-expiry', { user: null });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.remainingSeconds, null);
    assert.deepEqual(legacy.body.photos.map(photo => photo.id), [2]);
    const token = new URL(legacy.body.photos[0].url).searchParams.get('ma');
    assert.equal(await f.mediaAcl.authorizeMediaKey('uploads/legacy-two.jpg', token, f.pool), true);
    assert.equal((await issue('legacy-no-expiry', 2)).status, 200);
  });
});

test('public downloads authorize before probing and deliver only originals or marked high-quality files', async () => {
  const sharp = require('sharp');
  const jpeg = (width, background) => sharp({ create: { width, height: 16, channels: 3, background } }).jpeg().toBuffer();
  const [original, rendition, thumb] = await Promise.all([jpeg(2400, 'red'), jpeg(1000, 'blue'), jpeg(160, 'green')]);
  const objects = new Map([
    ['uploads/units/1/one.jpg', original],
    ['uploads/units/1/high.jpg', rendition],
    ['uploads/units/1/thumb.jpg', thumb],
  ]);
  const f = fixture({ storageObjects: objects });
  f.db.exec(`INSERT INTO share_links(id,code,share_type,project_id,title,organization_id,unit_id,sync_mode,expires_at)
    VALUES(90,'quality','project',76,'中文相册',2,1,'approval','2099-01-01');
    UPDATE photos SET title='可用原图', public_download_url='/uploads/units/1/high.jpg' WHERE id=1;
    INSERT INTO photos(id,organization_id,unit_id,project_id,photographer_id,type,title,url,thumb_url,public_download_url)
    VALUES(4,2,1,76,7,'normal','缺失原图','/uploads/units/1/missing.jpg','/uploads/units/1/thumb.jpg','/uploads/units/1/high.jpg'),
          (5,2,1,76,7,'normal','仅有缩略图',NULL,'/uploads/units/1/thumb.jpg','/uploads/units/1/thumb.jpg'),
          (6,2,1,76,7,'normal','跨部门高清','/uploads/units/1/missing.jpg',NULL,'/uploads/units/2/private.jpg'),
          (7,2,1,76,7,'normal','跨部门原图','/uploads/units/2/private.jpg',NULL,'/uploads/units/1/high.jpg');
    INSERT INTO share_link_items(share_id,photo_id,sort_order) VALUES(90,1,0),(90,4,1),(90,5,2),(90,6,3),(90,7,4);`);
  await serve(f, async call => {
    const issue = (photoIds, format = 'zip') => call('/share/quality/download-ticket', { method: 'POST', body: { photoIds, format }, user: null });
    const get = prepared => call('/share/quality/download?ticket=' + prepared.body.ticket, { user: null });
    const filename = result => decodeURIComponent(result.headers.get('content-disposition').split("filename*=UTF-8''")[1]);
    assert.equal((await issue([2], 'file')).status, 404);
    assert.equal((await issue([5], 'file')).status, 409);
    assert.equal((await issue([7], 'file')).status, 409);
    assert.deepEqual(f.probedKeys, []);
    assert.equal((await issue([6], 'file')).status, 409);
    assert.ok(!f.probedKeys.includes('uploads/units/2/private.jpg'));
    assert.deepEqual(f.downloadedKeys, []);
    const gallery = await call('/share/quality', { user: null });
    assert.equal(gallery.body.photos.find(photo => photo.id === 5).downloadAvailable, false);

    const full = await issue([1], 'file');
    assert.equal(full.body.highQualityCount, 0);
    const fullFile = await get(full);
    assert.equal(filename(fullFile), '可用原图.jpg');
    assert.deepEqual(fullFile.body, original);
    const fallback = await issue([4], 'file');
    assert.equal(fallback.body.highQualityCount, 1);
    const fallbackFile = await get(fallback);
    assert.equal(filename(fallbackFile), '缺失原图（高清版）.jpg');
    assert.deepEqual(fallbackFile.body, rendition);
    const packed = await issue([1, 4]);
    assert.equal(packed.body.highQualityCount, 1);
    const zip = await get(packed);
    assert.equal(zip.status, 200);
    assert.equal(filename(zip), '中文相册.zip');
    assert.ok(zip.body.includes(Buffer.from('中文相册/可用原图_1.jpg')));
    assert.ok(zip.body.includes(Buffer.from('中文相册/缺失原图_4（高清版）.jpg')));
    assert.ok(zip.body.includes(original) && zip.body.includes(rendition) && !zip.body.includes(thumb));

    for (const status of [403, 503]) {
      objects.set('uploads/units/1/missing.jpg', Object.assign(new Error('storage refused'),
        { $metadata: { httpStatusCode: status } }));
      const count = f.probedKeys.length;
      assert.equal((await issue([4], 'file')).status, 500);
      assert.deepEqual(f.probedKeys.slice(count), ['uploads/units/1/missing.jpg']);
    }
    objects.delete('uploads/units/1/missing.jpg');
    const stale = await issue([4], 'file');
    f.db.exec("UPDATE share_links SET revoked_at='2026-10-22' WHERE id=90");
    const reads = f.downloadedKeys.length;
    assert.equal((await get(stale)).status, 410);
    assert.equal(f.downloadedKeys.length, reads);
  });
});

test('own-only covers and counts stay scoped in the desktop, shared album, and received folder', async () => {
  const f = fixture();
  f.db.exec(`INSERT INTO photos(id,organization_id,unit_id,project_id,photographer_id,type,title,url,thumb_url)
    VALUES(10,2,1,76,67,'normal','Collaborative upload','/collab.jpg','/collab-thumb.jpg'),
          (11,2,1,76,68,'normal','Peer upload','/peer.jpg','/peer-thumb.jpg');`);
  await serve(f, async call => {
    const desktop = await call('/desktop', { ownOnly: true });
    assert.equal(desktop.status, 200);
    assert.deepEqual(desktop.body.albums.filter(album => album.id === 76).map(album => [album.count, album.image]), [[1, '/uploads/units/1/thumb.jpg']]);
    const created = await create(call, { mode: 'collaborate' });
    assert.equal(created.status, 201);
    const received = await call('/folder-shares/received', { user: 67, ownOnly: true });
    assert.equal(received.status, 200);
    assert.equal(received.body[0].photoCount, 1);
    assert.deepEqual(received.body[0].coverUrls, ['/collab-thumb.jpg']);
    const detail = await call('/folder-shares/' + created.body.id, { user: 67, ownOnly: true });
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body.albums.map(album => [album.id, album.count, album.image]).sort((a,b) => a[0]-b[0]), [[76, 1, '/collab-thumb.jpg'], [77, 0, null]]);
    const shared = await f.shared.listSharedAlbums({ ...scope(2), ownPhotosOnly: true }, f.pool);
    assert.deepEqual(shared.map(album => [album.id, album.count, album.image]).sort((a,b) => a[0]-b[0]), [[76, 1, '/collab-thumb.jpg'], [77, 0, null]]);
    assert.equal((await call('/folder-shares', { ownOnly: true, method: 'POST', body: { folderId: 'root', mode: 'read', targetUnitId: 2 } })).status, 403);
  });
});

test('sent album summaries keep sender scope, history, and public links independent', async () => {
  const f = fixture();
  f.db.exec(`
    INSERT INTO photos(id,organization_id,unit_id,project_id,photographer_id,thumb_url,created_at) VALUES
      (10,2,1,76,7,'own-cover.jpg','2026-10-23'),
      (11,2,1,76,67,'peer-cover.jpg','2026-10-23'),
      (12,2,NULL,76,7,'legacy-cover.jpg','2026-10-20'),
      (13,3,1,76,7,'wrong-college.jpg','2026-10-25');
    INSERT INTO internal_shares(id,organization_id,source_unit_id,target_unit_id,target_user_id,share_type,mode,
      project_id,created_by,created_at,expires_at,revoked_at,folder_share_id) VALUES
      (101,2,1,2,67,'album','read',76,7,'2026-10-22','2099-01-01',NULL,NULL),
      (102,2,1,2,NULL,'album','copy',76,7,'2026-10-23','2099-01-01','2026-10-23',NULL),
      (103,2,1,2,NULL,'collection','read',NULL,7,'2026-10-23','2099-01-01',NULL,NULL),
      (104,2,1,2,NULL,'album','read',76,7,'2026-10-23','2020-01-01',NULL,NULL),
      (105,2,1,2,NULL,'album','read',76,7,'2026-10-23','2099-01-01',NULL,1),
      (106,2,2,1,NULL,'album','read',81,67,'2026-10-23','2099-01-01',NULL,NULL),
      (107,2,1,2,NULL,'album','read',81,7,'2026-10-23','2099-01-01',NULL,NULL),
      (108,2,1,2,NULL,'album','read',99,7,'2026-10-23','2099-01-01',NULL,NULL);
    INSERT INTO organization_copy_jobs(share_id,system_initiated,status) VALUES
      (102,1,'pending'),(102,1,'ready'),(102,0,'failed');
    INSERT INTO share_links(id,code,share_type,project_id,organization_id,unit_id,sync_mode,expires_at)
      VALUES(90,'independent-public','project',76,2,1,'automatic','2099-01-01');`);
  await serve(f, async call => {
    const sent = async options => {
      const response = await call('/internal-shares/sent', options);
      assert.equal(response.status, 200);
      return response.body;
    };
    const coverFields = row => [row.photoCount, row.coverPhotoId, row.coverThumb, row.coverUrl];
    const byId = (rows, id) => rows.find(row => row.id === id);
    const sender = await sent();
    assert.deepEqual(sender.map(row => row.id), [108, 107, 104, 103, 102, 101]);
    for (const id of [101, 102, 104]) assert.deepEqual(coverFields(byId(sender, id)), [4, 11, 'peer-cover.jpg', 'peer-cover.jpg']);
    assert.equal(byId(sender, 101).targetUserName, 'Recipient');
    assert.equal(byId(sender, 102).copyStatus, 'ready');
    assert.ok(byId(sender, 102).revokedAt);
    for (const id of [103, 107]) {
      assert.equal(byId(sender, id).albumName, null);
      assert.deepEqual(coverFields(byId(sender, id)), [0, null, null, null]);
    }
    const own = await sent({ ownOnly: true });
    assert.deepEqual(coverFields(byId(own, 101)), [3, 10, 'own-cover.jpg', 'own-cover.jpg']);
    const peerSource = await sent({ user: 68, unit: 1, ownOnly: true });
    assert.deepEqual(coverFields(byId(peerSource, 101)), [0, null, null, null]);
    assert.equal(byId(peerSource, 108).albumName, null);
    assert.deepEqual(coverFields(byId(peerSource, 108)), [0, null, null, null]);
    assert.deepEqual((await sent({ user: 67, unit: 2 })).map(row => row.id), [106]);
    assert.deepEqual(await sent({ user: 90, unit: 1 }), []);
    assert.deepEqual((await call('/internal-shares/received', { user: 67 })).body.map(row => row.id).sort(), [101, 103, 107, 108]);
    assert.deepEqual((await call('/internal-shares/received', { user: 68 })).body.map(row => row.id).sort(), [103, 107, 108]);
    assert.equal((await call('/internal-shares/101/revoke', { method: 'POST', user: 67 })).status, 403);
    assert.equal((await call('/internal-shares/101/revoke', { method: 'POST' })).status, 200);
    assert.ok(byId(await sent(), 101).revokedAt);
    assert.equal((await call('/internal-shares/received', { user: 67 })).body.some(row => row.id === 101), false);
    assert.deepEqual((await call('/share/mine?projectId=76')).body.map(row => row.code), ['independent-public']);
    assert.deepEqual((await call('/share/mine?projectId=76', { user: 67 })).body, []);
    assert.equal((await call('/share/independent-public', { user: null })).status, 200);
  });
});

test('desktop cover fallback skips newer videos, other uploaders and foreign albums', async () => {
  const f = fixture();
  f.db.exec(`INSERT INTO photos(id,organization_id,unit_id,project_id,photographer_id,type,url,thumb_url,playback_url,created_at)
    VALUES(10,2,1,76,7,'video/mp4','/typed.jpg','/typed-thumb.jpg',NULL,'2026-01-03'),
          (11,2,1,76,7,'normal','/original.MOV?variant=1#video','/original-thumb.jpg',NULL,'2026-01-03'),
          (12,2,1,76,7,'normal','/poster.jpg','/poster-thumb.jpg','/playback', '2026-01-03'),
          (13,2,1,76,68,'normal','/peer.jpg','/peer-thumb.jpg',NULL,'2026-01-04'),
          (14,3,1,76,7,'normal','/foreign.jpg','/foreign-thumb.jpg',NULL,'2026-01-04');
    INSERT INTO projects(id,organization_id,unit_id,admin_id,restricted_to_user_id,name)
    VALUES(110,2,1,68,68,'Peer private album');`);
  f.inject('ROW_NUMBER() OVER');
  await serve(f, async call => {
    const desktop = await call('/desktop', { ownOnly: true });
    assert.equal(desktop.status, 200);
    const album = desktop.body.albums.find(album => album.id === 76);
    assert.equal(album.count, 4);
    assert.equal(album.image, '/uploads/units/1/thumb.jpg');
    assert.ok(!desktop.body.albums.some(album => album.id === 110));
    assert.ok(f.queries.some(sql => sql.includes('FROM projects album JOIN photos p')));
  });
});

test('received folder batches counts and covers for live albums and their visible photos', async () => {
  const f = fixture({ planFor: sql => sql.includes('AS coverThumb') });
  f.db.exec(`
    INSERT INTO projects(id,organization_id,unit_id,admin_id,name) VALUES
      (102,2,1,7,'Empty'),(103,2,1,7,'Video only');
    INSERT INTO photos(id,organization_id,unit_id,project_id,photographer_id,type,url,thumb_url,created_at) VALUES
      (10,2,1,76,67,'normal','/newer-date.jpg','/newer-thumb.jpg','2026-01-02'),
      (12,2,1,76,67,NULL,'/higher-id.jpg',NULL,'2026-01-01'),
      (13,2,1,76,67,'video','/video.mp4','/video-poster.jpg','2026-01-03'),
      (14,3,1,76,67,'normal','/foreign-org.jpg','/foreign-thumb.jpg','2026-01-03'),
      (15,2,1,76,68,'normal','/other-upload.jpg','/other-thumb.jpg','2026-01-03'),
      (16,2,1,103,67,'video','/only-video.mp4','/only-poster.jpg','2026-01-03');`);
  f.groups[0].projectIds.push(102, 103);
  f.db.prepare('UPDATE album_desktop_workspaces SET state=? WHERE unit_key=1').run(JSON.stringify({ groups: f.groups }));
  await serve(f, async call => {
    const created = await create(call, { mode: 'collaborate', targetUserId: 67 });
    assert.equal(created.status, 201);
    const { id } = created.body;
    f.db.prepare("UPDATE internal_shares SET expires_at='2020-01-01' WHERE folder_share_id=? AND project_id=77").run(id);
    const addGrant = f.db.prepare(`INSERT INTO internal_shares(organization_id,source_unit_id,target_unit_id,target_user_id,
      share_type,mode,project_id,folder_share_id,revoked_at) VALUES(2,1,2,?,'album','read',?,?,?)`);
    addGrant.run(67, 76, id, null);
    addGrant.run(68, 78, id, null);
    addGrant.run(67, 78, id, '2020-01-01');
    addGrant.run(67, 81, id, null);
    addGrant.run(67, 99, id, null);
    const url = '/folder-shares/' + id;
    for (const options of [{ user: 68 }, { user: 67, unit: 3 }, { user: 90 }]) {
      assert.equal((await call(url, options)).status, 404);
    }
    assert.deepEqual(f.queryPlans, []);
    const own = await call(url, { user: 67, ownOnly: true });
    assert.equal(own.status, 200);
    const summarize = result => result.body.albums.map(({ id, count, image }) => [id, count, image]).sort((a, b) => a[0] - b[0]);
    assert.deepEqual(summarize(own), [[76, 3, '/higher-id.jpg'], [102, 0, null], [103, 1, null]]);
    assert.deepEqual(own.body.groups.map(group => [group.id, group.projectIds]), [['root', [76, 102, 103]], ['child', []]]);
    const full = await call(url, { user: 67 });
    assert.equal(full.status, 200);
    assert.deepEqual(summarize(full), [[76, 5, '/other-thumb.jpg'], [102, 0, null], [103, 1, null]]);
    assert.equal(f.queryPlans.length, 2, 'one album query per authorized detail request');
    for (const plan of f.queryPlans) {
      assert.ok(plan.every(row => !row.detail.includes('CORRELATED')), 'counts and covers must not run correlated subqueries per album');
    }
  });
});

test('photo originals require a live, correctly scoped share, including approved photo selections', async () => {
  const f = fixture();
  try {
    f.db.exec(`INSERT INTO share_links(id,code,share_type,project_id,organization_id,unit_id,sync_mode,expires_at)
      VALUES(90,'original-test','project',76,2,1,'automatic','2099-01-01');`);
    const key = 'uploads/units/1/one.jpg';
    const url = new URL(f.mediaAcl.buildShareOriginalUrl('/' + key, { shareId: 90, photoId: 1 }));
    assert.equal(url.searchParams.get('original'), '1');
    assert.equal(f.mediaAcl.buildShareOriginalUrl('https://example.test/private.jpg', { shareId: 90, photoId: 1 }), null);
    assert.equal(f.mediaAcl.buildShareOriginalUrl('/uploads/../private.jpg', { shareId: 90, photoId: 1 }), null);
    const token = url.searchParams.get('ma');
    const allowed = () => f.mediaAcl.authorizeMediaKey(key, token, f.pool);
    assert.equal(await allowed(), true);
    assert.equal(await f.mediaAcl.authorizeMediaKey(key, null, f.pool), false);
    assert.equal(await f.mediaAcl.authorizeMediaKey(key, token + 'x', f.pool), false);
    assert.equal(await f.mediaAcl.authorizeMediaKey('uploads/units/1/two.jpg', token, f.pool), false);
    for (const [field, value, restore] of [['revoked_at', '2026-10-21', null], ['expires_at', '2020-01-01', '2099-01-01'],
      ['organization_id', 3, 2], ['unit_id', 2, 1], ['project_id', 77, 76]]) {
      f.db.prepare(`UPDATE share_links SET ${field}=? WHERE id=90`).run(value);
      assert.equal(await allowed(), false, field);
      f.db.prepare(`UPDATE share_links SET ${field}=? WHERE id=90`).run(restore);
    }
    f.db.exec("UPDATE share_links SET sync_mode='approval' WHERE id=90");
    assert.equal(await allowed(), false, 'unapproved originals stay private');
    f.db.exec('INSERT INTO share_link_items(share_id,photo_id,sort_order) VALUES(90,1,0)');
    assert.equal(await allowed(), true);
    f.db.exec("UPDATE share_links SET share_type='collection',project_id=NULL WHERE id=90");
    assert.equal(await allowed(), true);
    f.db.exec('DELETE FROM share_link_items WHERE share_id=90');
    assert.equal(await allowed(), false, 'removing a selected photo revokes its existing original URL');
    f.db.exec("UPDATE share_links SET share_type='project',project_id=76,sync_mode='automatic' WHERE id=90; UPDATE photos SET type='video' WHERE id=1");
    assert.equal(await allowed(), false, 'photo permission does not change video-original policy');
  } finally { f.db.close(); }
});

test('a legacy photo share with no end date can serve its media until revoked', async () => {
  const f = fixture();
  try {
    f.db.exec(`UPDATE photos SET unit_id=NULL, url='/uploads/legacy-gallery.jpg' WHERE id=1;
      INSERT INTO share_links(id,code,share_type,organization_id,unit_id,sync_mode,expires_at)
      VALUES(93,'legacy-gallery','collection',2,NULL,'approval',NULL);
      INSERT INTO share_link_items(share_id,photo_id,sort_order) VALUES(93,1,0)`);
    const url = new URL(f.mediaAcl.buildShareOriginalUrl('/uploads/legacy-gallery.jpg', {shareId: 93, photoId: 1}));
    const allowed = () => f.mediaAcl.authorizeMediaKey('uploads/legacy-gallery.jpg', url.searchParams.get('ma'), f.pool);
    assert.equal(await allowed(), true);
    f.db.exec("UPDATE share_links SET revoked_at=NOW() WHERE id=93");
    assert.equal(await allowed(), false);
  } finally { f.db.close(); }
});

test('saved photo artifacts inherit share authorization and stale artifact URLs are revoked', async () => {
  const f = fixture();
  try {
    f.db.exec(`INSERT INTO share_links(id,code,share_type,project_id,organization_id,unit_id,sync_mode,expires_at)
      VALUES(90,'edited-test','project',76,2,1,'automatic','2099-01-01');`);
    const revision = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const prefix = `uploads/photo-edits/1/${revision}/`;
    const baked = { photoId: 1, revision, url: prefix + 'image.jpg', thumbUrl: prefix + 'thumb.webp', width: 120, height: 80 };
    f.db.prepare('UPDATE photos SET adjustments=? WHERE id=1').run(JSON.stringify({ version: 3, exposure: .5, baked }));
    const token = new URL(f.mediaAcl.buildMediaUrl(baked.url, { shareId: 90, photoId: 1 })).searchParams.get('ma');
    const allowed = () => f.mediaAcl.authorizeMediaKey(baked.url, token, f.pool);
    assert.equal(await allowed(), true);
    f.db.exec("UPDATE share_links SET revoked_at='2026-10-22' WHERE id=90");
    assert.equal(await allowed(), false);
    f.db.exec('UPDATE share_links SET revoked_at=NULL WHERE id=90; UPDATE photos SET adjustments=NULL WHERE id=1');
    assert.equal(await allowed(), false, 'A reset cannot leave the old edited image accessible through its signed URL');
  } finally { f.db.close(); }
});

test('folder original access follows approval, folder membership and folder revocation', async () => {
  const f = fixture(); await serve(f, async call => {
    const created = await create(call, {mode:'public'}); assert.equal(created.status,201);
    const share = f.db.prepare('SELECT * FROM share_links WHERE code=?').get(created.body.code);
    const key = 'uploads/units/1/two.jpg';
    const token = new URL(f.mediaAcl.buildMediaUrl('/'+key,{shareId:share.id,photoId:2})).searchParams.get('ma');
    const allowed = () => f.mediaAcl.authorizeMediaKey(key, token, f.pool);
    assert.equal(await allowed(),true);
    f.db.prepare('DELETE FROM share_link_items WHERE share_id=? AND photo_id=2').run(share.id);
    assert.equal(await allowed(),false);
    f.db.prepare('INSERT INTO share_link_items(share_id,photo_id,sort_order) VALUES(?,2,0)').run(share.id);
    const outsideToken = new URL(f.mediaAcl.buildMediaUrl('/uploads/units/1/one.jpg',{shareId:share.id,photoId:1})).searchParams.get('ma');
    const next = structuredClone(f.groups); next[1].parentId = null;
    await f.conn.beginTransaction(); await f.folders.syncFolderShares(f.conn,2,1,next); await f.conn.commit();
    assert.equal(await allowed(),false, 'moving a subfolder out revokes previously signed original URLs');
    assert.equal(await f.mediaAcl.authorizeMediaKey('uploads/units/1/one.jpg',outsideToken,f.pool),true);
    await call('/folder-shares/'+share.folder_share_id+'/revoke',{method:'POST'});
    assert.equal(await f.mediaAcl.authorizeMediaKey('uploads/units/1/one.jpg',outsideToken,f.pool),false);
  });
});

test('a legacy album with no unit can open its own originals without a selection table', async () => {
  const f = fixture();
  try {
    f.db.exec(`UPDATE photos SET unit_id=NULL, url='/uploads/legacy-album.jpg' WHERE id=1;
      INSERT INTO share_links(id,code,share_type,project_id,organization_id,unit_id,sync_mode,expires_at)
      VALUES(93,'legacy-album','project',76,2,NULL,'approval',NULL);`);
    const url = new URL(f.mediaAcl.buildShareOriginalUrl('/uploads/legacy-album.jpg', {shareId: 93, photoId: 1}));
    const allowed = () => f.mediaAcl.authorizeMediaKey('uploads/legacy-album.jpg', url.searchParams.get('ma'), f.pool);
    assert.equal(await allowed(), true);
    f.db.exec('UPDATE photos SET project_id=77 WHERE id=1');
    assert.equal(await allowed(), false);
  } finally { f.db.close(); }
});

test('share pagination keeps its place through inserts and deletes and counts a full last page correctly', async () => {
  const f = fixture(); await serve(f, async call => {
    f.db.exec(`UPDATE photos SET created_at='2026-01-01 00:00:00';
      INSERT INTO photos(id,organization_id,unit_id,project_id,type,created_at) VALUES
      (11,2,1,76,'normal','2026-01-01 00:00:00'),(12,2,1,76,'normal','2026-01-02 00:00:00'),
      (13,2,1,76,'normal','2026-01-03 00:00:00');
      INSERT INTO share_links(id,code,share_type,project_id,organization_id,unit_id,sync_mode,expires_at)
      VALUES(90,'paged','project',76,2,1,'automatic','2099-01-01');`);
    const page = async path => {
      const response = await call(path);
      assert.equal(response.status, 200); return response.body;
    };
    const first = await page('/share/paged?limit=2');
    assert.deepEqual(first.photos.map(photo => photo.id), [13, 12]);
    assert.equal(first.hasMore, true); assert.ok(first.nextCursor);
    f.db.exec(`DELETE FROM photos WHERE id=12; INSERT INTO photos(id,organization_id,unit_id,project_id,type,created_at)
      VALUES(14,2,1,76,'normal','2026-01-04 00:00:00'),(15,2,1,76,'normal','2026-01-05 00:00:00');`);
    const next = await page('/share/paged?limit=2&cursor=' + first.nextCursor);
    assert.deepEqual(next.photos.map(photo => photo.id), [11, 1]);
    assert.equal(next.hasMore, false); assert.equal(next.nextCursor, null);
    assert.equal((await call('/share/paged?cursor=oops')).status, 400);
    f.db.exec(`UPDATE share_links SET share_type='collection', project_id=NULL WHERE id=90;
      INSERT INTO share_link_items(share_id,photo_id,sort_order) VALUES(90,13,0),(90,1,0),(90,11,0),(90,15,8);`);
    const collection = await page('/share/paged?limit=2');
    assert.deepEqual(collection.photos.map(photo => photo.id), [13, 1]);
    f.db.exec('DELETE FROM share_link_items WHERE share_id=90 AND photo_id=1');
    const rest = await page('/share/paged?limit=2&cursor=' + collection.nextCursor);
    assert.deepEqual(rest.photos.map(photo => photo.id), [11, 15]);
    assert.equal(rest.hasMore, false);
    const created = await create(call, {mode:'public'});
    const folder = '/share/' + created.body.code;
    const child = await page(folder + '?projectId=76&limit=2');
    assert.deepEqual(child.photos.map(photo => photo.id), [1, 11]);
    assert.equal((await call(folder + '?projectId=77&cursor=' + child.nextCursor)).status, 400);
    assert.deepEqual((await page(folder + '?projectId=76&limit=2&cursor=' + child.nextCursor)).photos.map(photo => photo.id), [13, 14]);
  });
});

test('public share photo-only pages skip the timeline query and keep cursor and access checks', async () => {
  const f = fixture();
  f.db.exec(`INSERT INTO share_links(id,code,share_type,project_id,organization_id,unit_id,sync_mode,expires_at)
    VALUES(90,'timeline-page','project',76,2,1,'approval','2099-01-01');
    INSERT INTO project_timeline_sections VALUES(10,76,'Opening','2026-01-01',0);
    UPDATE photos SET created_at='2026-01-01 00:00:00', timeline_section_id=10 WHERE id=1;
    INSERT INTO photos(id,organization_id,unit_id,project_id,type,timeline_section_id,created_at) VALUES
      (11,2,1,76,'normal',10,'2026-01-02 00:00:00'),(12,2,1,76,'normal',10,'2026-01-03 00:00:00');
    INSERT INTO share_link_items(share_id,photo_id,sort_order) VALUES(90,1,0),(90,11,1);`);
  await serve(f, async call => {
    const first = await call('/share/timeline-page?limit=1', { user: null });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.photos.map(photo => photo.id), [11]);
    assert.deepEqual(first.body.timelineSections.map(section => section.id), [10]);
    assert.ok(first.body.nextCursor);
    const next = '/share/timeline-page?limit=1&cursor=' + first.body.nextCursor;
    const legacy = await call(next, { user: null });
    assert.deepEqual(legacy.body.timelineSections, first.body.timelineSections);

    for (const path of [next, '/share/timeline-page?limit=1&offset=1']) {
      f.queries.length = 0;
      const photoOnly = await call(path + '&includeTimeline=0', { user: null });
      assert.equal(photoOnly.status, 200);
      assert.deepEqual(photoOnly.body.timelineSections, []);
      assert.deepEqual(photoOnly.body.photos.map(photo => [photo.id, photo.timelineSectionId, photo.timelineSectionName]), [[1, 10, 'Opening']]);
      assert.equal(photoOnly.body.hasMore, false);
      assert.equal(f.queries.length, 2);
      assert.ok(f.queries.every(sql => !/FROM project_timeline_sections WHERE/.test(sql)));
    }
    assert.equal((await call('/share/timeline-page?cursor=oops&includeTimeline=0', { user: null })).status, 400);
    f.db.exec("UPDATE share_links SET revoked_at=NOW() WHERE id=90");
    assert.equal((await call(next + '&includeTimeline=0', { user: null })).status, 410);
  });
});

test('public previews keep the album, approval, collection and selected folder album scopes', async () => {
  const f = fixture(); await serve(f, async call => {
    f.db.exec(`INSERT INTO share_links(id,code,share_type,project_id,organization_id,unit_id,sync_mode,expires_at)
      VALUES(90,'preview','project',76,2,1,'approval','2099-01-01');
      INSERT INTO photos(id,organization_id,unit_id,project_id,type,title) VALUES(12,2,1,76,'normal','New photo');
      INSERT INTO share_link_items(share_id,photo_id,sort_order) VALUES(90,1,0),(90,2,1);`);
    const ids = async path => {
      const response = await call(path);
      assert.equal(response.status, 200);
      return response.body.photos.map(p => p.id);
    };
    assert.deepEqual(await ids('/share/preview?photoId=12'), []);
    assert.deepEqual(await ids('/share/preview?photoId=2'), []);
    assert.deepEqual(await ids('/share/preview?photoId=1&offset=100'), [1]);
    assert.equal((await call('/share/preview?photoId=no')).status, 400);
    f.db.exec("UPDATE share_links SET share_type='collection',project_id=NULL WHERE id=90");
    assert.deepEqual(await ids('/share/preview?photoId=2'), [2]);
    assert.deepEqual(await ids('/share/preview?photoId=3'), []);
    const created = await create(call, {mode:'public'});
    const path = '/share/' + created.body.code;
    assert.deepEqual(await ids(path + '?projectId=76&photoId=12'), [12]);
    assert.deepEqual(await ids(path + '?projectId=77&photoId=12'), []);
    assert.equal((await call(path + '?projectId=78&photoId=3')).status, 404);
    f.db.exec("UPDATE share_links SET revoked_at=NOW() WHERE id=90");
    assert.equal((await call('/share/preview?photoId=1')).status, 410);
  });
});

test('album and selected-photo share responses use originals even without a public rendition', async () => {
  const f = fixture(); await serve(f, async call => {
    f.db.exec(`INSERT INTO share_links(id,code,share_type,project_id,organization_id,unit_id,sync_mode,expires_at)
      VALUES(90,'original-test','project',76,2,1,'automatic','2099-01-01');
      UPDATE photos SET public_download_url=NULL WHERE id=1;`);
    let response = await call('/share/original-test'); assert.equal(response.status,200);
    assert.equal(new URL(response.body.photos[0].url).pathname, '/api/image/uploads/units/1/one.jpg');
    assert.equal(new URL(response.body.photos[0].thumbUrl).pathname, '/api/image/uploads/units/1/thumb.jpg');
    f.db.exec("UPDATE share_links SET share_type='collection',project_id=NULL,sync_mode='approval' WHERE id=90; INSERT INTO share_link_items(share_id,photo_id,sort_order) VALUES(90,1,0)");
    response = await call('/share/original-test'); assert.equal(response.status,200);
    assert.equal(new URL(response.body.photos[0].url).pathname, '/api/image/uploads/units/1/one.jpg');
    f.db.exec("UPDATE photos SET url='https://example.test/private.jpg' WHERE id=1");
    response = await call('/share/original-test'); assert.equal(new URL(response.body.photos[0].url).pathname, '/api/image/uploads/units/1/thumb.jpg');
    f.db.exec("UPDATE photos SET url='/uploads/units/1/one.jpg' WHERE id=1");
    f.db.exec("UPDATE photos SET type='video',playback_url='/uploads/units/1/playback.mp4' WHERE id=1");
    response = await call('/share/original-test'); assert.equal(new URL(response.body.photos[0].url).pathname, '/api/image/uploads/units/1/playback.mp4');
    f.db.exec('UPDATE photos SET playback_url=NULL WHERE id=1');
    response = await call('/share/original-test');
    assert.equal(response.body.photos[0].url, null);
    assert.equal(response.body.photos[0].playbackUrl, null);
    assert.equal(new URL(response.body.photos[0].thumbUrl).pathname, '/api/image/uploads/units/1/thumb.jpg');
    f.db.exec("UPDATE photos SET type='normal',url='/uploads/units/1/interview.MOV',playback_url='/uploads/units/1/clip.mp4' WHERE id=1");
    response = await call('/share/original-test');
    assert.equal(response.body.photos[0].type, 'video');
    assert.equal(new URL(response.body.photos[0].url).pathname, '/api/image/uploads/units/1/clip.mp4');
    f.db.exec("UPDATE photos SET playback_url='/uploads/units/1/preview.jpg' WHERE id=1");
    response = await call('/share/original-test');
    assert.equal(response.body.photos[0].url, null);
    assert.equal(response.body.photos[0].publicDownloadUrl, null);
  });
});

test('real folder share routes grant only owned nonprivate descendants, preserve named recipients and enforce roles', async () => {
  const f = fixture(); await serve(f, async call => {
    assert.equal((await create(call, { targetUserId: 67 })).status, 201);
    assert.deepEqual(f.db.prepare('SELECT project_id FROM internal_shares ORDER BY project_id').all().map(row => row.project_id), [76,77]);
    const received = await call('/folder-shares/received', { user: 67 }); assert.equal(received.body.length, 1);
    assert.equal((await call('/folder-shares/received', { user: 68 })).body.length, 0);
    const view = await call('/folder-shares/1', { user: 67 }); assert.equal(view.status, 200);
    assert.deepEqual(view.body.albums.map(album => album.id).sort(), [76,77]);
    assert.equal(view.body.groups.length, 2); assert.equal(view.body.share.originLabel, 'College / Source');
    assert.equal((await call('/folder-shares/1', { user: 68 })).status, 404);
    assert.equal((await create(call, { targetUnitId: 4 })).status, 400);
    assert.equal((await create(call, { targetUserId: 90 })).status, 400);
    assert.equal((await call('/folder-shares', { method: 'POST', role: 'member', body: { folderId:'root',mode:'read',targetUnitId:2 } })).status, 403);
    assert.equal((await call('/folder-shares', { method: 'POST', user:67, body: { folderId:'root',mode:'read',targetUnitId:3 } })).status, 404);
    assert.equal(await f.access.canAccessProject(scope(2), { id:76,organization_id:2,unit_id:1 }, 'read', f.pool), true);
    assert.equal(await f.access.canAccessProject(scope(2), { id:76,organization_id:2,unit_id:1 }, 'metadata', f.pool), false);
  });
});

test('live folder membership changes revoke moved-out albums atomically without changing direct grants or copies', async () => {
  const f = fixture(); await serve(f, async call => {
    await create(call, { mode:'collaborate' });
    assert.equal(await f.access.canAccessProject(scope(2), { id:76,organization_id:2,unit_id:1 }, 'metadata', f.pool), true);
    assert.equal(await f.access.canAccessProject(scope(2), { id:76,organization_id:2,unit_id:1 }, 'manage', f.pool), false);
    const next = structuredClone(f.groups); next[1].parentId = null; next[0].projectIds = [76,78];
    await f.conn.beginTransaction(); await f.folders.syncFolderShares(f.conn,2,1,next); await f.conn.commit();
    assert.equal(await f.access.canAccessProject(scope(2), { id:77,organization_id:2,unit_id:1 }, 'read', f.pool), false);
    assert.equal(await f.access.canAccessProject(scope(2), { id:78,organization_id:2,unit_id:1 }, 'read', f.pool), true);
    const before = f.db.prepare('SELECT * FROM internal_shares ORDER BY id').all();
    f.inject('INSERT INTO internal_shares'); await f.conn.beginTransaction();
    await assert.rejects(() => f.folders.syncFolderShares(f.conn,2,1,f.groups)); await f.conn.rollback(); f.inject(null);
    assert.deepEqual(f.db.prepare('SELECT * FROM internal_shares ORDER BY id').all(), before);
    assert.equal((await call('/folder-shares/1/revoke', { method:'POST',user:67 })).status,404);
    assert.equal((await call('/folder-shares/1/revoke', { method:'POST' })).status,200);
    assert.equal(await f.access.canAccessProject(scope(2), { id:76,organization_id:2,unit_id:1 }, 'read', f.pool), false);
  });
});

test('public folder links preserve approval, bounded browsing, safe metadata and revocation', async () => {
  const f = fixture(); await serve(f, async call => {
    assert.equal((await create(call,{mode:'public',syncMode:'automatic'})).status,403);
    const created = await create(call,{mode:'public'}); assert.equal(created.status,201); const code=created.body.code;
    const root=await call('/share/'+code); assert.equal(root.status,200); assert.equal(root.body.shareType,'folder');
    assert.equal(root.body.folder.groups.length,2); assert.equal(root.body.folder.albums.length,2);
    const album=await call('/share/'+code+'?projectId=76'); assert.equal(album.status,200); assert.equal(album.body.photos.length,1);
    assert.equal(new URL(album.body.photos[0].url).pathname, '/api/image/uploads/units/1/one.jpg', 'folder photo original is not its compressed download variant');
    assert.ok(!JSON.stringify(root.body).includes('createdBy')); assert.ok(!JSON.stringify(root.body).includes('Private'));
    assert.equal((await call('/share/'+code+'?projectId=78')).status,404);
    const prepareDownload = (photoIds, projectId) => call('/share/' + code + '/download-ticket', {
      method: 'POST', user: null, body: { photoIds, projectId },
    });
    assert.equal((await prepareDownload([1])).status, 400);
    assert.equal((await prepareDownload([1, 2], 76)).status, 404);
    assert.equal((await prepareDownload([3], 78)).status, 404);
    const download = await prepareDownload([1], 76);
    assert.equal(download.status, 200);
    assert.equal((await call('/share/' + code + '/download?ticket=' + download.body.ticket, { user: null })).status, 200);
    assert.deepEqual(f.downloadedKeys, ['uploads/units/1/one.jpg']);
    f.db.exec("INSERT INTO photos(id,organization_id,unit_id,project_id,type,title,thumb_url) VALUES(4,2,1,76,'normal','New','new-thumb.jpg')");
    assert.equal((await call('/share/'+code+'?projectId=76')).body.photos.length,1,'new media is not silently public in approval mode');
    assert.equal((await call('/share/'+code+'/pending',{role:'manager'})).body.photos.length,1);
    assert.equal((await call('/share/'+code+'/approve',{method:'POST',role:'manager',body:{photoIds:[4]}})).status,200);
    assert.equal((await call('/share/'+code+'?projectId=76')).body.photos.length,2);
    assert.equal((await call('/share/'+code+'/approve',{method:'POST',role:'manager',body:{photoIds:[3]}})).status,404);
    await call('/folder-shares/1/revoke',{method:'POST'});
    assert.equal((await call('/share/'+code)).status,410);
  });
});

test('project share approval and public reads use the same project, organization and unit', async () => {
  const f = fixture();
  f.db.exec(`INSERT INTO share_links(id,code,share_type,project_id,organization_id,unit_id,sync_mode,expires_at)
    VALUES(90,'project-approval-test','project',76,2,1,'approval','2099-01-01');
    INSERT INTO photos(id,organization_id,unit_id,project_id,type,title) VALUES
      (4,2,1,76,'normal','Pending'), (5,2,2,76,'normal','Wrong unit'), (6,3,1,76,'normal','Wrong college');
    INSERT INTO share_link_items(share_id,photo_id,sort_order) VALUES(90,1,0);`);
  await serve(f, async call => {
    const root = '/share/project-approval-test';
    const pending = () => call(root + '/pending', { role: 'manager' });
    const approve = photoIds => call(root + '/approve', { method: 'POST', role: 'manager', body: { photoIds } });
    const publicIds = async () => (await call(root, { user: null })).body.photos.map(photo => photo.id).sort();

    assert.deepEqual((await pending()).body.photos.map(photo => photo.id), [4]);
    assert.equal((await call(root + '/pending', { role: 'manager', unit: 2 })).status, 404);
    for (const outside of [2, 5, 6]) assert.equal((await approve([4, outside])).status, 404);
    assert.deepEqual(await publicIds(), [1]);
    assert.equal((await approve([4])).status, 200);
    assert.equal((await approve([4])).status, 200, 'approving an eligible photo twice stays idempotent');
    assert.deepEqual((await pending()).body.photos, []);
    assert.deepEqual(await publicIds(), [1, 4]);
  });
});

test('pending counts only include photos from folder albums that still have a live grant', async () => {
  const f = fixture();
  await serve(f, async call => {
    const created = await create(call, { mode: 'public' });
    assert.equal(created.status, 201);
    const { code } = created.body;
    f.db.exec(`INSERT INTO photos(id,organization_id,unit_id,project_id,type,title)
      VALUES(4,2,1,76,'normal','Active album'),(5,2,1,77,'normal','Expired album');
      UPDATE internal_shares SET expires_at='2020-01-01' WHERE project_id=77;
      INSERT INTO internal_shares(folder_share_id, project_id)
        SELECT folder_share_id, project_id FROM internal_shares WHERE project_id=76;`);
    const pending = await call('/share/' + code + '/pending', { role: 'manager' });
    assert.equal(pending.status, 200);
    assert.deepEqual(pending.body.photos.map(photo => photo.id), [4]);
    const mine = await call('/share/mine?folderId=root');
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.map(link => [link.code, link.pendingCount]), [[code, 1]]);
    const approve = await call('/share/' + code + '/approve', { role: 'manager', method: 'POST', body: { photoIds: [4, 5] } });
    assert.equal(approve.status, 404);
    assert.deepEqual((await call('/share/' + code + '/pending', { role: 'manager' })).body.photos.map(photo => photo.id), [4]);
    f.db.exec("UPDATE folder_shares SET expires_at='2020-01-01'");
    assert.equal((await call('/share/' + code, { user: null })).status, 404);
    assert.deepEqual((await call('/share/mine?folderId=root')).body, []);
  });
});

test('an older album or folder link remains visible among newer links from the unit', async () => {
  const f = fixture();
  await serve(f, async call => {
    const folder = await create(call, {mode:'public'});
    assert.equal(folder.status, 201);
    const add = f.db.prepare(`INSERT INTO share_links
      (code, share_type, project_id, organization_id, unit_id, sync_mode, created_at, expires_at)
      VALUES (?, 'project', ?, 2, 1, 'automatic', ?, '2099-01-01')`);
    add.run('old-album-link', 76, '2025-01-01');
    for (let i = 0; i < 105; i++) add.run('recent-' + i, 77, '2026-10-23');
    const codes = async path => {
      const result = await call(path);
      assert.equal(result.status, 200);
      return result.body.map(link => link.code);
    };
    assert.equal((await codes('/share/mine')).length, 100);
    assert.deepEqual(await codes('/share/mine?projectId=76'), ['old-album-link']);
    assert.deepEqual(await codes('/share/mine?folderId=root'), [folder.body.code]);
    assert.deepEqual((await call('/share/mine?projectId=76', {user:67})).body, []);
    assert.equal((await call('/share/mine?projectId=76&folderId=root')).status, 400);
    assert.equal((await call('/share/mine?projectId=old')).status, 400);
  });
});

test('folder copies snapshot the tree and original media, reuse durable jobs, and do not follow later edits', async () => {
  const f=fixture(); await serve(f,async call=>{
    const created=await create(call,{mode:'copy'});assert.equal(created.status,201);assert.equal(f.wakes,1);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM organization_copy_jobs').get().n,2);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM internal_share_items').get().n,2);
    const copied=JSON.parse(f.db.prepare('SELECT state FROM album_desktop_workspaces WHERE unit_key=2').get().state).groups;
    assert.equal(copied.length,2);assert.equal(copied[1].parentId,copied[0].id);assert.deepEqual(copied[0].projectIds,[]);
    const stored=JSON.parse(f.db.prepare('SELECT snapshot_json FROM folder_shares').get().snapshot_json);
    assert.deepEqual(stored.groups.flatMap(group=>group.projectIds).sort(),[76,77]);
    await f.folders.syncFolderShares(f.conn,2,1,[]);
    assert.equal(f.db.prepare('SELECT revoked_at FROM folder_shares').get().revoked_at,null,'a copied snapshot is not a live grant');
    const parent=f.db.prepare('SELECT * FROM folder_shares').get();
    await require('../lib/folder_share_copy').attachFolderCopy(f.conn,parent,76,200);
    const ready=JSON.parse(f.db.prepare('SELECT state FROM album_desktop_workspaces WHERE unit_key=2').get().state).groups;
    assert.deepEqual(ready[0].projectIds,[200]);
    const inbox = await call('/folder-shares/received', {user:67});
    assert.equal(inbox.body[0].copyFolderId, copied[0].id, 'recipient can open the snapshot directly from its receipt');
    assert.equal((await call('/folder-shares/1',{user:67})).body.copyFolderId,copied[0].id);
    assert.equal(await f.access.canAccessProject(scope(2),{id:76,organization_id:2,unit_id:1},'read',f.pool),false);
  });
});

test('album sharing status is absent without valid grants and differentiates received, sent and public sharing', async () => {
  const f=fixture(); await serve(f,async call=>{
    const project={id:76,organization_id:2,unit_id:1};
    assert.equal(await f.shared.getAlbumSharingStatus(scope(1),project,f.pool),null);
    await create(call,{mode:'collaborate',targetUserId:67});
    const received=await f.shared.getAlbumSharingStatus(scope(2),project,f.pool);
    assert.equal(received.originLabel,'College / Source');assert.equal(received.mode,'collaborate');
    assert.equal(await f.shared.getAlbumSharingStatus(scope(2,68),project,f.pool),null);
    const sent=await f.shared.getAlbumSharingStatus(scope(1),project,f.pool);assert.deepEqual(Array.from(sent.targetUnitNames),['Recipient']);
    f.db.exec("UPDATE internal_shares SET expires_at='2026-10-21'");
    assert.equal(await f.shared.getAlbumSharingStatus(scope(2),project,f.pool),null);
    await create(call,{mode:'public'});
    assert.equal((await f.shared.getAlbumSharingStatus(scope(1),project,f.pool)).public,true);
    assert.equal(await f.shared.getAlbumSharingStatus(scope(1),{...project,organization_id:3},f.pool),null);
  });
});

test('card statuses batch active sent and public grants, inherit folders and never persist display metadata', async () => {
  const f=fixture();await serve(f,async call=>{
    let desktop=await call('/desktop');assert.equal(desktop.status,200);
    assert.deepEqual(desktop.body.sharingStatuses,{albums:{},folders:{}});
    await create(call,{mode:'collaborate',targetUserId:67});
    await create(call,{mode:'read'});
    await create(call,{mode:'copy'});
    await create(call,{mode:'public'});
    const stateBefore=f.db.prepare('SELECT state,revision FROM album_desktop_workspaces WHERE unit_key=1').get();
    desktop=await call('/desktop');assert.equal(desktop.status,200);
    const statuses=desktop.body.sharingStatuses;
    assert.deepEqual(statuses.albums[76],{direction:'sent',targetUnitNames:['Recipient'],public:true});
    assert.deepEqual(statuses.albums[77],statuses.albums[76]);
    assert.deepEqual(statuses.folders.root,statuses.albums[76]);assert.deepEqual(statuses.folders.child,statuses.albums[76]);
    assert.equal(statuses.folders.outside,undefined);assert.equal(statuses.albums[81],undefined);assert.equal(statuses.albums[99],undefined);
    assert.deepEqual((await call('/folder-shares/status/child')).body.sharing,statuses.folders.child);
    assert.deepEqual(await f.shared.getAlbumSharingStatus(scope(1),{id:76,unit_id:1,organization_id:2},f.pool),statuses.albums[76]);
    assert.deepEqual(f.db.prepare('SELECT state,revision FROM album_desktop_workspaces WHERE unit_key=1').get(),stateBefore);
    const recipient=(await call('/desktop',{user:67})).body;
    assert.deepEqual(recipient.sharingStatuses.albums[76],{direction:'received',originLabel:'College / Source',mode:'collaborate'});
    const peer=(await call('/desktop',{user:68})).body;
    assert.equal(peer.sharingStatuses.albums[76].mode,'read');
    assert.equal(peer.sharingStatuses.folders.root,undefined,'source folder metadata is not leaked into the receiving workspace');
    f.db.exec("UPDATE folder_shares SET revoked_at='2026-10-22' WHERE mode='public'; UPDATE internal_shares SET revoked_at='2026-10-22' WHERE mode IN ('read','collaborate') AND target_unit_id IS NOT NULL");
    const cleared=(await call('/desktop')).body.sharingStatuses;
    assert.deepEqual(cleared.albums,{});assert.equal(cleared.folders.root.public,false);
    f.db.exec("UPDATE folder_shares SET expires_at='2026-10-21' WHERE mode IN ('read','collaborate')");
    assert.deepEqual((await call('/desktop')).body.sharingStatuses,{albums:{},folders:{}});
  });
});

test('card statuses exclude invalid scope and hidden descendants with a bounded read-only query count', async () => {
  const f=fixture();await serve(f,async call=>{
    await create(call,{mode:'read',targetUserId:67});
    assert.equal((await call('/desktop',{user:68})).body.sharingStatuses.albums[76],undefined);
    f.db.exec("UPDATE internal_shares SET expires_at='2026-10-21'");
    assert.equal((await call('/desktop',{user:67})).body.sharingStatuses.albums[76],undefined);
    const {desktopSharingStatuses}=require('../lib/card_sharing_status');
    const privateGroup={id:'private-child',name:'Private',parentId:'root',kind:'manual',restrictedToUserId:7,projectIds:[99]};
    const groups=[...f.groups,privateGroup];let queries=0;
    const db={query:async(sql,params)=>{queries++;assert.match(sql,/^\s*SELECT/);return f.pool.query(sql,params)}};
    const own=Array.from({length:2000},(_,index)=>({id:index+1}));
    const batch=await desktopSharingStatuses(scope(1),own,[],groups,db);
    assert.equal(queries,3);assert.equal(batch.folders['private-child'],undefined);assert.equal(batch.folders.outside,undefined);
    for(const workspace of [{...scope(1),orgId:3},{...scope(1),unitId:3},{...scope(1),enabled:false}]){
      assert.deepEqual(await desktopSharingStatuses(workspace,own,[],groups,f.pool),{albums:{},folders:{}});
    }
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM internal_shares').get().n,2);
  });
});

test('named folder copies keep folder names private, survive peer saves, and cannot be forwarded by guessing IDs', async () => {
  const f=fixture(); await serve(f,async call=>{
    const created=await create(call,{mode:'copy',targetUserId:67});assert.equal(created.status,201);
    const target=await call('/desktop',{user:67});assert.equal(target.body.groups.length,2);
    assert.ok(target.body.groups.every(group=>group.restrictedToUserId===67));
    const before=f.db.prepare('SELECT state FROM album_desktop_workspaces WHERE unit_key=2').get().state;
    let peer=await call('/desktop',{user:68});assert.equal(peer.body.groups.length,0);
    const save=await call('/desktop/state',{method:'PUT',user:68,body:{groups:[],workspaceRevision:peer.body.workspaceRevision,sharedReferencesVersion:1}});
    assert.equal(save.status,200);
    assert.deepEqual(JSON.parse(f.db.prepare('SELECT state FROM album_desktop_workspaces WHERE unit_key=2').get().state),JSON.parse(before));
    const copiedId=target.body.groups[0].id;
    const owner=await call('/desktop',{user:67});
    const changed=await call('/desktop/state',{method:'PUT',user:67,body:{workspaceRevision:owner.body.workspaceRevision,sharedReferencesVersion:1,
      groups:[...owner.body.groups.map(group=>({...group,restrictedToUserId:null})),{id:'named-child',name:'Only recipient sees this',kind:'manual',parentId:copiedId,projectIds:[]}]}});
    assert.equal(changed.status,200);
    assert.equal((await call('/desktop',{user:68})).body.groups.length,0,'new children inherit recipient privacy, which cannot be unset by the client');
    const search=load(require.resolve('../lib/photo_search_scope'),{'../db':{pool:f.pool},'./workspace_access':f.access,'./shared_albums':f.shared});
    await assert.rejects(()=>search.resolveFolderSearchScope(scope(2,68),'named-child',f.pool),error=>error.status===404);
    assert.equal((await call('/folder-shares',{method:'POST',user:68,body:{folderId:copiedId,mode:'read',targetUnitId:3}})).status,403);
    peer=await call('/desktop',{user:68});
    assert.equal((await call('/desktop/state',{method:'PUT',user:68,body:{groups:[{...target.body.groups[0],name:'Forged'}],workspaceRevision:peer.body.workspaceRevision}})).status,403);
    const parent=f.db.prepare('SELECT * FROM folder_shares WHERE id=?').get(created.body.id);
    f.db.prepare('UPDATE album_desktop_workspaces SET state=? WHERE unit_key=2').run('{"groups":[]}');
    await assert.rejects(()=>require('../lib/folder_share_copy').attachFolderCopy(f.conn,parent,76,200),/TARGET_MISSING/);
  });
});

test('overlapping folder grants never revoke an independent album share', async()=>{
  const f=fixture();await serve(f,async call=>{
    await create(call,{mode:'collaborate'});
    f.db.exec("INSERT INTO internal_shares(organization_id,source_unit_id,target_unit_id,share_type,mode,project_id,created_by)VALUES(2,1,2,'album','read',77,7)");
    const next=structuredClone(f.groups);next[1].parentId=null;
    await f.folders.syncFolderShares(f.conn,2,1,next);
    const active=f.db.prepare('SELECT mode,folder_share_id FROM internal_shares WHERE project_id=77 AND revoked_at IS NULL').all();
    assert.equal(active.length,1);assert.equal(active[0].folder_share_id,null);
    assert.equal(await f.access.canAccessProject(scope(2),{id:77,organization_id:2,unit_id:1},'read',f.pool),true);
    assert.equal(await f.access.canAccessProject(scope(2),{id:77,organization_id:2,unit_id:1},'metadata',f.pool),false);
  });
});

test('album header location reads the current workspace paths without a catalog or private parents', async t => {
  const f = fixture();
  const photos = f.db.prepare('INSERT INTO photos(id,organization_id,unit_id,project_id,photographer_id,type,title) VALUES(?,2,1,?,7,?,?)');
  const insert = f.db.prepare('INSERT INTO projects(id,organization_id,unit_id,admin_id,name,description) VALUES(?,2,1,7,?,?)');
  for (let i = 100; i < 220; i++) {
    insert.run(i, `校园影像档案第 ${i - 99} 辑`, '用于校园活动报道的合成样例资料。'.repeat(6));
    photos.run(i, i, 'normal', '校园影像');
  }
  f.db.prepare('UPDATE album_desktop_workspaces SET state=? WHERE unit_key=1').run(JSON.stringify({ groups: [
    ...f.groups,
    { id: 'private', name: '个人归档', parentId: null, restrictedToUserId: 68, projectIds: [77] },
    { id: 'visible', name: '可见分册', parentId: 'private', projectIds: [77] },
    { id: 'smart', name: '相关影像', kind: 'smart', parentId: null, projectIds: [77] },
  ] }));
  await serve(f, async call => {
    const desktop = await call('/desktop');
    assert.equal(desktop.status, 200);
    assert.equal(desktop.body.albums.length, 124);
    f.queries.length = 0;
    const position = await call('/desktop/location/77', { role: 'viewer' });
    assert.equal(position.status, 200);
    assert.equal(position.headers.get('cache-control'), 'no-store');
    const byId = Object.fromEntries(position.body.groups.map(group => [group.id, group]));
    assert.deepEqual(byId, {
      child: { id: 'child', name: 'Child', parentId: 'root', projectIds: [77] },
      root: { id: 'root', name: 'Root', parentId: null, projectIds: [] },
      visible: { id: 'visible', name: '可见分册', parentId: null, projectIds: [77] },
    });
    assert.equal(position.body.rootView, 'all');
    assert.ok(f.queries.every(sql => !/\bphotos\b|SELECT p\.id|\b(?:INSERT|UPDATE|DELETE)\b/i.test(sql)));
    const fullBytes = Number(desktop.headers.get('content-length'));
    const positionBytes = Number(position.headers.get('content-length'));
    assert.ok(fullBytes > positionBytes * 50);
    t.diagnostic(`Synthetic workspace HTTP JSON bytes: catalog ${fullBytes}, album location ${positionBytes}`);
    assert.deepEqual((await call('/desktop/location/100')).body, { groups: [], rootView: 'all' });
    assert.equal((await call('/desktop/location/77', { user: 67 })).status, 404);
    assert.equal((await call('/desktop/location/99', { user: 68, unit: 1 })).status, 404);
    assert.equal((await call('/desktop/location/77', { user: 90 })).status, 404);
  });
});

test('album header location requires the exact live folder grant and stops at the shared root', async t => {
  const f = fixture();
  f.db.prepare('UPDATE album_desktop_workspaces SET state=? WHERE unit_key=1').run(JSON.stringify({ groups: [
    ...f.groups.map(group => group.id === 'root' ? { ...group, parentId: 'outer' } : group),
    { id: 'outer', name: '外层归档', parentId: null, projectIds: [77] },
    { id: 'private', name: '私人归档', parentId: 'root', restrictedToUserId: 7, projectIds: [77] },
  ] }));
  await serve(f, async call => {
    const share = await create(call, { targetUserId: 67 });
    assert.equal(share.status, 201);
    const id = share.body.id;
    const branch = await call('/folder-shares/' + id, { user: 67 });
    assert.equal(branch.status, 200);
    f.queries.length = 0;
    const request = '/desktop/location/77?shareId=' + id;
    const position = await call(request, { user: 67, role: 'viewer' });
    assert.equal(position.status, 200);
    assert.deepEqual(position.body, {
      groups: [
        { id: 'child', name: 'Child', parentId: 'root', projectIds: [77] },
        { id: 'root', name: 'Root', parentId: null, projectIds: [] },
      ],
      share: { id, folderId: 'root', originLabel: 'College / Source' },
    });
    assert.ok(f.queries.every(sql => !/\bphotos\b|\b(?:INSERT|UPDATE|DELETE)\b/i.test(sql)));
    t.diagnostic(`Synthetic share HTTP JSON bytes: branch ${branch.headers.get('content-length')}, album location ${position.headers.get('content-length')}`);
    assert.deepEqual((await call('/desktop/location/77', { user: 67 })).body,
      { groups: [], rootView: null, sharedLocations: [position.body] });

    // A stand-alone grant permits album access but does not authorize the named folder.
    f.db.exec(`INSERT INTO internal_shares(organization_id,source_unit_id,target_unit_id,share_type,mode,project_id)
      VALUES (2,1,2,'album','read',77)`);
    assert.deepEqual((await call('/desktop/location/77', { user: 68 })).body, { groups: [], rootView: 'shared' });
    assert.equal((await call(request, { user: 68 })).status, 404);
    assert.equal((await call(request, { user: 67, unit: 3 })).status, 404);
    assert.equal((await call('/desktop/location/78?shareId=' + id, { user: 67 })).status, 404);
    f.db.prepare("UPDATE folder_shares SET expires_at='2026-10-21' WHERE id=?").run(id);
    assert.equal((await call(request, { user: 67 })).status, 404);
    f.db.prepare("UPDATE folder_shares SET expires_at=NULL, revoked_at='2026-10-21' WHERE id=?").run(id);
    assert.equal((await call(request, { user: 67 })).status, 404);
    assert.equal((await call('/desktop/location/77?shareId=invalid', { user: 67 })).status, 400);
  });
});
