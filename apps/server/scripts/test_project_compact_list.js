const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { DatabaseSync } = require('node:sqlite');
const { gzipSync } = require('node:zlib');
const { test } = require('node:test');
const express = require('express');

const dbFile = require.resolve('../db');
require.cache[dbFile] = { id: dbFile, filename: dbFile, loaded: true, exports: {} };
const workspaceAccess = require('../lib/workspace_access');

async function fixture(t) {
  const sql = new DatabaseSync(':memory:');
  sql.function('SUBSTRING_INDEX', (value, delimiter, count) => value.split(delimiter).slice(0, count).join(delimiter));
  sql.function('REGEXP', (pattern, value) => Number(new RegExp(pattern.replaceAll('[[:space:]]', '\\s')).test(value)));
  sql.function('JSON_TYPE', input => typeof JSON.parse(input) === 'string' ? 'STRING' : 'ARRAY');
  sql.function('JSON_UNQUOTE', input => typeof JSON.parse(input) === 'string' ? JSON.parse(input) : input);
  sql.function('JSON_CONTAINS', (input, value) => Number(JSON.parse(input)?.includes(JSON.parse(value)) || false));
  sql.exec(`CREATE TABLE projects (id INTEGER PRIMARY KEY, uuid TEXT, name TEXT, description TEXT, event_date TEXT,
    meta TEXT, photo_ids TEXT, tags TEXT, admin_id INTEGER, organization_id INTEGER, unit_id INTEGER,
    restricted_to_user_id INTEGER, created_at TEXT, updated_at TEXT);
    CREATE TABLE photos (id INTEGER PRIMARY KEY, project_id INTEGER, organization_id INTEGER, photographer_id INTEGER,
    url TEXT, thumb_url TEXT, playback_url TEXT, tags TEXT, type TEXT, created_at TEXT);
    CREATE INDEX photo_scope ON photos (organization_id, project_id, photographer_id);`);
  const album = sql.prepare(`INSERT INTO projects (id,name,photo_ids,organization_id,unit_id,restricted_to_user_id,created_at)
    VALUES (?,?,?,?,?,?,'2026-01-01')`);
  const photo = sql.prepare(`INSERT INTO photos VALUES (?,?,?,?,?,?,NULL,?,?,?)`);
  sql.exec('BEGIN');
  for (let id = 24; id > 0; id--) {
    const ids = Array.from({ length: 4000 }, (_, i) => 100000 + (id - 1) * 4000 + i);
    album.run(id, `相册 ${id}`, JSON.stringify(ids), 2, 3, null);
    for (const [i, photoId] of ids.entries()) {
      const tags = i <= 1 ? '["合影","推荐"]' : '[]';
      const media = i === 119 ? 'mp4' : 'jpg';
      photo.run(photoId, id, 2, i < 120 && i !== 1 ? 7 : i === 120 ? 7 : 8,
        `/uploads/${photoId}.${media}`, `/uploads/${photoId}-thumb.jpg`, tags, media === 'mp4' ? 'video' : 'normal', '2026-03-01');
    }
  }
  album.run(31, '受限相册', '[]', 2, 3, 8);
  album.run(32, '其他部门', '[]', 2, 4, null);
  album.run(33, '外学院', '[]', 9, 3, null);
  album.run(34, '空相册', '[12]', 2, 3, null);
  album.run(35, '演示相册', '[13]', null, null, null);
  photo.run(13, 35, null, 8, '/uploads/demo.jpg', '/uploads/demo-thumb.jpg', '[]', 'normal', '2026-03-01');
  photo.run(900000, 24, 9, 7, '/uploads/foreign.jpg', '/uploads/foreign-thumb.jpg', '["合影","推荐"]', 'normal', '2026-04-01');
  sql.exec("UPDATE projects SET created_at = '2025-01-01' WHERE id > 24");
  sql.exec('COMMIT');
  const reads = [];
  let fallback = false;
  const pool = { async query(query, params) {
    reads.push(query);
    if (fallback && query.includes('ROW_NUMBER()')) throw new Error('fixture: window functions unavailable');
    let i = 0;
    const expanded = query.replace(/'(?:''|[^'])*'|\?/g, token => {
      if (token !== '?') return token;
      const value = params[i++];
      return Array.isArray(value) ? value.map(() => '?').join(',') : '?';
    });
    return [sql.prepare(expanded).all(...params.flat()).map(row => Object.hasOwn(row, 'photoIds')
      ? { ...row, photoIds: JSON.parse(row.photoIds) } : row)];
  } };
  const target = require.resolve('../routes/projects');
  const req = createRequire(target);
  const contexts = {
    owner: { id: 7, orgId: 2, unitId: 3, ownPhotosOnly: true, role: 'reader' },
    other: { id: 8, orgId: 2, unitId: 3, ownPhotosOnly: true, role: 'reader' },
    full: { id: 7, orgId: 2, unitId: 3, ownPhotosOnly: false, role: 'reader' },
    denied: { id: 7, orgId: 2, unitId: 3, ownPhotosOnly: false, role: 'denied' },
  };
  const mocks = {
    '../db': { pool },
    '../lib/request_user': { async populateReqUserFromAuthIfPresent(request) {
      const context = contexts[request.get('authorization')?.slice(7)];
      if (context) request.user = { id: context.id, role: context.role, organization_id: context.orgId };
    } },
    '../lib/workspace_access': { ...workspaceAccess, async resolveWorkspace(request) {
      const context = contexts[request.get('authorization')?.slice(7)];
      if (request.get('x-mamage-unit-id') === '4') throw new workspaceAccess.WorkspaceAccessError('UNIT_FORBIDDEN');
      return context ? { ...context, enabled: true, userId: context.id } : { enabled: false };
    } },
    '../lib/permissions': { requirePermission: () => (_req, _res, next) => next(),
      hasPermissionForRole: async (role, key) => role === 'reader' && key === 'photos.view' },
    '../lib/media_access': { buildMediaUrl: (value, { userId }) => `${value}?user=${userId}` },
    '../lib/photo_files': {}, '../lib/external_import_worker': {}, '../lib/external_import_jobs': {},
    '../lib/project_previews': { createProjectPreviewReader: () => null },
  };
  const module = { exports: {} };
  new Function('require', 'module', fs.readFileSync(target, 'utf8'))(
    name => Object.hasOwn(mocks, name) ? mocks[name] : req(name), module);
  const server = express().use('/api/projects', module.exports).listen(0, '127.0.0.1');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); sql.close(); });
  await once(server, 'listening');
  return { sql, reads, forceFallback: () => { fallback = true; }, async list(account, { compact = true, keyword = '', unit = '3', demo = false } = {}) {
    const query = new URLSearchParams({ pageSize: '24', keyword });
    if (compact) query.set('view', 'compact');
    if (demo) query.set('demo', '1');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/list?${query}`, {
      headers: { ...(account && { Authorization: `Bearer ${account}` }), 'x-mamage-unit-id': unit },
    });
    const text = await response.text();
    return { response, body: JSON.parse(text), bytes: Buffer.byteLength(text), gzip: gzipSync(text).length };
  } };
}

test('紧凑列表读取本页可见计数、保留旧响应与封面排序，禁止权限及缓存回退', async t => {
  const f = await fixture(t);
  const whitespace = f.sql.prepare("SELECT ? REGEXP '^[[:space:]]+$' AS matched");
  assert.equal(whitespace.get(' \t\n').matched, 1);
  assert.equal(whitespace.get('ss').matched, 0);
  const legacy = await f.list('full', { compact: false });
  const readStart = f.reads.length;
  const compact = await f.list('full');
  assert.equal(compact.response.status, 200);
  assert.equal(compact.response.headers.get('cache-control'), 'private, no-store');
  assert.equal(compact.body.view, 'compact');
  assert.equal(compact.body.list.length, 24);
  assert.ok(f.reads.slice(readStart).every(sql => !sql.includes('photo_ids')));
  assert.equal(f.reads.slice(readStart).filter(sql => sql.includes('GROUP BY p.project_id')).length, 1);
  assert.equal(Object.hasOwn(legacy.body, 'view'), false);
  assert.equal(legacy.body.list[0].photoIds.length, 4000);
  assert.deepEqual(compact.body.list.map(({ photoCount, ...row }) => ({ photoCount, ...row })),
    legacy.body.list.map(({ photoIds, ...row }) => ({ photoCount: photoIds.length, ...row })));
  t.diagnostic(JSON.stringify({ legacyBytes: legacy.bytes, compactBytes: compact.bytes, legacyGzip: legacy.gzip, compactGzip: compact.gzip }));

  const own = await f.list('owner', { keyword: '相册 24' });
  const ownerAlbum = own.body.list[0];
  const oldOwn = (await f.list('owner', { keyword: '相册 24', compact: false })).body.list[0];
  assert.equal(Object.hasOwn(oldOwn, 'photoCount'), false);
  assert.equal(Object.hasOwn(oldOwn, 'photoIds'), false);
  assert.equal(oldOwn.previewImages.length, 6);
  assert.equal(ownerAlbum.photoCount, 120);
  assert.equal(ownerAlbum.previewImages.length, 6);
  assert.equal(ownerAlbum.coverThumbUrl, '/uploads/192000-thumb.jpg?user=7');
  assert.equal(ownerAlbum.previewImages.some(({ id }) => id === 192119 || id === 900000), false);
  const second = (await f.list('other', { keyword: '相册 24' })).body.list[0];
  assert.equal(second.photoCount, 3880);
  assert.equal(second.coverThumbUrl, '/uploads/192001-thumb.jpg?user=8');
  assert.equal((await f.list('owner', { keyword: '受限相册' })).body.list.length, 0);
  assert.equal((await f.list('other', { keyword: '受限相册' })).body.list[0].photoCount, 0);
  for (const keyword of ['其他部门', '外学院']) assert.deepEqual((await f.list('full', { keyword })).body.list, []);
  assert.equal((await f.list('owner', { keyword: '空相册' })).body.list[0].photoCount, 0);
  const beforeDenials = f.reads.length;
  assert.equal((await f.list('denied')).response.status, 403);
  assert.equal((await f.list('expired')).response.status, 401);
  assert.equal((await f.list(null)).response.status, 401);
  assert.equal((await f.list('owner', { unit: '4' })).response.status, 403);
  assert.equal(f.reads.length, beforeDenials);
  assert.equal((await f.list(null, { demo: true })).response.status, 200);

  f.forceFallback();
  assert.deepEqual((await f.list('owner', { keyword: '相册 24' })).body.list[0], ownerAlbum);
  f.sql.exec('DELETE FROM photos WHERE id = 192000');
  const updated = (await f.list('owner', { keyword: '相册 24' })).body.list[0];
  assert.equal(updated.photoCount, 119);
  assert.notEqual(updated.coverThumbUrl, ownerAlbum.coverThumbUrl);
});
