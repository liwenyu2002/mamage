const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const mysql = require('mysql2/promise');

function stub(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

// Keep the real permissions export, project router, workspace policies and SQL.
const pool = { async query(sql, params) {
  if (sql.includes('FROM role_permissions')) {
    assert.equal(params[1], 'photos.view');
    return [params[0] === 'reader' ? [{ allowed: 1 }] : []];
  }
  if (sql.startsWith('SELECT COUNT(*) AS total FROM projects')) return [[{ total: 0 }]];
  throw Error('Unexpected database read');
} };
stub('../db', { pool });
stub('../lib/request_user', { populateReqUserFromAuthIfPresent() {} });
stub('../lib/media_access', { buildMediaUrl: (file, { photoId, userId, workspaceId }) =>
  `/signed/${userId}/${workspaceId}/${photoId}${file}` });
for (const name of ['photo_files', 'external_import_worker', 'external_import_jobs', 'shared_albums']) {
  stub('../lib/' + name, {});
}
const projects = require('../routes/projects');

async function api(t) {
  const app = express();
  app.use('/api/projects', (req, _res, next) => {
    const account = req.get('authorization')?.slice(7);
    if (account && account !== 'invalid') {
      req.user = { id: 7, role: account === 'denied' ? 'denied' : 'reader', organization_id: 10 };
      req.workspace = { enabled: true, orgId: 10, userId: 7, role: 'viewer',
        unitId: req.get('x-mamage-unit-id') === 'legacy' ? null : 20,
        ownPhotosOnly: account === 'own', collegeAdmin: account === 'admin' };
    }
    next();
  }, projects);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  return async (suffix, { account = 'reader', status = 200, unit = '20' } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${suffix}`, {
      headers: { ...(account && { Authorization: 'Bearer ' + account }), 'X-Mamage-Unit-Id': unit },
    });
    const body = await res.json();
    assert.equal(res.status, status, JSON.stringify(body));
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    return body;
  };
}

const empty = { albums: [], hasMore: false };
test('search and compact list enforce the exported photos.view check before any card reads', async t => {
  const get = await api(t);
  for (const url of ['list?view=compact', 'search?q=校园']) {
    await get(url, { account: null, status: 401 });
    await get(url + '&demo=1', { account: 'invalid', status: 401 });
    await get(url, { account: 'denied', status: 403 });
  }
  assert.deepEqual((await get('list?view=compact')).list, []);
  assert.deepEqual(await get('search?q=%20'), empty);
  assert.deepEqual(await get('search?demo=1', { account: null }), empty);
  for (const invalid of ['limit=0', 'limit=21', 'limit=2.5', 'limit=1&limit=2', 'q=two', 'offset=',
    'offset=-1', 'offset=2.5', 'offset=3e2', 'offset=0&offset=1', 'offset=9007199254740992']) {
    assert.deepEqual(await get('search?q=one&' + invalid, { status: 400 }), { error: 'INVALID_PROJECT_SEARCH' });
  }
  await get('search?q=' + '字'.repeat(161), { status: 400 });
});

const socketPath = process.env.MAMAGE_ACTIVITY_TEST_SOCKET;

async function isolatedDatabase(t) {
  assert.ok(path.isAbsolute(socketPath) && fs.statSync(socketPath).isSocket());
  const db = await mysql.createConnection({ socketPath, user: 'root', charset: 'utf8mb4', multipleStatements: true });
  const schema = 'mamage_project_search_test_' + randomBytes(8).toString('hex');
  let created = false;
  t.after(async () => {
    try {
      if (created) await db.query('DROP DATABASE ??', [schema]);
    } finally { await db.end(); }
  });
  await db.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [schema]);
  created = true;
  await db.query('USE ??', [schema]);
  await db.query(`CREATE TABLE projects (id INT PRIMARY KEY, organization_id INT, unit_id INT,
      restricted_to_user_id INT, name VARCHAR(200), description TEXT, tags TEXT, event_date DATE,
      created_at DATETIME DEFAULT '2026-01-01');
    CREATE TABLE photos (id INT PRIMARY KEY, project_id INT, organization_id INT, unit_id INT,
      photographer_id INT, url VARCHAR(255), thumb_url VARCHAR(255), created_at DATETIME DEFAULT '2026-01-01',
      KEY (created_at), KEY (project_id,created_at,id), KEY (organization_id,unit_id,project_id));
    CREATE TABLE internal_shares (id INT PRIMARY KEY, project_id INT, organization_id INT, source_unit_id INT,
      target_unit_id INT, target_user_id INT, share_type VARCHAR(20), mode VARCHAR(20), folder_share_id INT,
      revoked_at DATETIME, expires_at DATETIME);
    CREATE TABLE folder_shares (id INT PRIMARY KEY, organization_id INT, source_unit_id INT, target_unit_id INT,
      target_user_id INT, mode VARCHAR(20), revoked_at DATETIME, expires_at DATETIME);`);
  return db;
}

test('project search on isolated MySQL', { skip: !socketPath && 'Requires MAMAGE_ACTIVITY_TEST_SOCKET' }, async t => {
  const db = await isolatedDatabase(t);
  const reads = [];
  const fallback = pool.query;
  t.mock.method(pool, 'query', (sql, params) => {
    if (sql.includes('FROM role_permissions')) return fallback(sql, params);
    reads.push({ sql, params });
    return db.query(sql, params);
  });
  const get = await api(t);
  const search = (q, extra = '', account = 'reader') => get('search?q=' + encodeURIComponent(q) + extra, { account });
  const ids = result => result.albums.map(album => album.id);
  await db.query(`INSERT INTO projects (id,organization_id,unit_id,restricted_to_user_id,name,description,tags,event_date)
    VALUES (1,10,20,NULL,'社团',NULL,NULL,'2020-01-01'),
      (2,10,20,NULL,'校园社团','开幕','["论坛","摄影"]','2021-01-01'),
      (3,10,20,NULL,'活动记录',CONCAT(REPEAT('🙂',60),'王婧琦  参加社团开幕',REPEAT('尾',60)),NULL,NULL),
      (4,10,20,NULL,'论坛',NULL,'["社团","摄影"]',NULL),
      (5,10,20,7,'个人活动',NULL,'社团；毕业生',NULL),
      (6,10,20,8,'社团私密',NULL,NULL,NULL),
      (7,11,20,NULL,'社团外部',NULL,NULL,NULL),
      (8,10,30,NULL,'社团其他组',NULL,NULL,NULL),
      (9,10,NULL,NULL,'社团旧图库',NULL,NULL,NULL),
      (10,10,NULL,8,'社团旧图库私密',NULL,NULL,NULL),
      (11,10,20,NULL,'100%_Literal',NULL,NULL,NULL);
    INSERT INTO photos (id,project_id,organization_id,unit_id,photographer_id,url,thumb_url) VALUES
      (201,1,10,20,7,'/clip.mp4',NULL),(202,2,10,20,7,'/clip.mov','/poster.JPG?size=1'),
      (203,3,10,20,8,'/other.jpg','/other-thumb.webp'),(204,3,11,20,7,'/outside.jpg',NULL),
      (205,3,10,30,7,'/other-unit.jpg',NULL),(206,4,10,20,8,'/other.jpg',NULL),
      (207,5,10,20,7,'/original.png',NULL)`);
  await db.query('INSERT INTO photos (id,project_id,organization_id,unit_id,photographer_id,url,thumb_url) VALUES ?',
    [Array.from({ length: 119 }, (_, i) => [i + 1, 3, 10, 20, 7, '/own.jpg', '/own-thumb.jpg'])]);

  await t.test('metadata-only hits, literal punctuation, cross-field AND and concise evidence', async () => {
    const result = await search('王婧琦');
    assert.equal(reads.length, 1);
    assert.deepEqual(ids(result), [3]);
    const [album] = result.albums;
    assert.match(album.snippet, /^….*王婧琦 参加社团开幕.*…$/u);
    assert.ok(Array.from(album.snippet).length <= 58);
    assert.deepEqual(album, { id: 3, name: '活动记录', eventDate: null, photoCount: 120, matchLabel: '相册描述',
      snippet: album.snippet, coverUrl: '/signed/7/20/203/other-thumb.webp' });
    assert.deepEqual(await search('李文宇 社团'), empty);
    assert.deepEqual(await search('own.jpg'), empty);
    assert.deepEqual(ids(await search('%_literal')), [11]);
    assert.deepEqual(await search('["'), empty);
    assert.deepEqual(await search('校园  摄影，开幕 摄影'), { albums: [{
      id: 2, name: '校园社团', eventDate: '2021-01-01', photoCount: 1, matchLabel: '相册名称、标签、描述',
      snippet: '开幕', coverUrl: '/signed/7/20/202/poster.JPG?size=1',
    }], hasMore: false });
    assert.match((await search('毕业生')).albums[0].snippet, /毕业生/);
  });

  await t.test('same scope for counts and covers, no unscoped fallback on empty albums', async () => {
    const before = reads.length;
    const own = await search('社团', '', 'own');
    assert.equal(reads.length - before, 1);
    assert.deepEqual(ids(own), [1, 2, 5, 4, 3]);
    assert.equal(own.albums[0].coverUrl, null);
    assert.equal(own.albums[2].coverUrl, '/signed/7/20/207/original.png');
    assert.equal(own.albums[3].photoCount, 0);
    assert.equal(own.albums[3].coverUrl, null);
    assert.equal(own.albums[4].photoCount, 119);
    assert.equal(own.albums[4].coverUrl, '/signed/7/20/119/own-thumb.jpg');
    assert.deepEqual(ids(await get('search?q=社团', { unit: 'legacy' })), [9]);
    assert.deepEqual(ids(await search('私密', '', 'admin')), [6]);
  });

  await t.test('offset pages follow title ranking, equal-date ties, visibility and all search terms', async () => {
    await db.query('INSERT INTO projects (id,organization_id,unit_id,restricted_to_user_id,name,description) VALUES ?',
      [Array.from({ length: 24 }, (_, i) => [100 + i, 10, 20, i >= 14 ? 8 : null,
        i === 0 ? '社团' : '活动', i === 13 ? '其他' : '社团'])]);
    const first = await search('社团');
    assert.deepEqual(first, await search('社团', '&limit=6&offset=0'));
    assert.deepEqual(ids(first), [100, 1, 2, 112, 111, 110]);
    assert.equal(first.hasMore, true);
    const second = await search('社团', '&limit=6&offset=6');
    assert.deepEqual(ids(second), [109, 108, 107, 106, 105, 104]);
    assert.equal(second.hasMore, true);
    const third = await search('社团', '&limit=6&offset=12');
    assert.deepEqual(ids(third), [103, 102, 101, 5, 4, 3]);
    assert.equal(third.hasMore, false);
    assert.deepEqual(await search('社团', '&offset=18'), empty);
    assert.deepEqual(await search('社团', '&offset=100'), empty);
    const last = await search('社团', '&offset=16');
    assert.deepEqual(ids(last), [4, 3]);
    assert.equal(last.hasMore, false);
    assert.deepEqual(ids(await search('社团 开幕', '&offset=1&limit=1')), [3]);
  });

  await t.test('only live recipient album grants can cross groups, including valid folder grants', async () => {
    await db.query('INSERT INTO projects (id,organization_id,unit_id,restricted_to_user_id,name) VALUES ?',
      [Array.from({ length: 10 }, (_, i) => [20 + i, 10, 30, i === 8 ? 8 : null, '共享'])]);
    await db.query(`INSERT INTO folder_shares VALUES (1,10,30,20,NULL,'read',NULL,NULL);
      INSERT INTO internal_shares VALUES
        (1,20,10,30,20,NULL,'album','read',NULL,NULL,NULL),
        (2,20,10,30,20,7,'album','collaborate',NULL,NULL,NULL),
        (3,21,10,30,20,7,'album','read',1,NULL,NULL),
        (4,22,10,30,20,8,'album','read',NULL,NULL,NULL),
        (5,23,10,30,20,NULL,'collection','read',NULL,NULL,NULL),
        (6,24,10,30,20,NULL,'album','copy',NULL,NULL,NULL),
        (7,25,10,31,20,NULL,'album','read',NULL,NULL,NULL),
        (8,26,10,30,20,NULL,'album','read',NULL,NULL,NOW()),
        (9,27,10,30,20,NULL,'album','read',NULL,NOW(),NULL),
        (10,28,10,30,20,NULL,'album','read',NULL,NULL,NULL),
        (11,29,10,30,22,NULL,'album','read',NULL,NULL,NULL);
      INSERT INTO photos (id,project_id,organization_id,unit_id,photographer_id,url) VALUES
        (300,21,10,30,8,'/shared.jpg')`);
    const shared = await search('共享', '&limit=2');
    assert.deepEqual(ids(shared), [21, 20]);
    assert.equal(shared.hasMore, false);
    assert.equal(shared.albums[0].coverUrl, '/signed/7/20/300/shared.jpg');
    assert.equal((await search('共享', '', 'own')).albums[0].photoCount, 0);
    await db.query('UPDATE folder_shares SET revoked_at = NOW() WHERE id = 1');
    assert.deepEqual(ids(await search('共享')), [20]);
    await db.query('UPDATE internal_shares SET revoked_at = NOW() WHERE project_id = 20');
    assert.deepEqual(await search('共享'), empty);
  });

  await t.test('cover lookup for an empty album skips unrelated newer photos', async () => {
    await db.query(`INSERT INTO photos (id,project_id,organization_id,unit_id,photographer_id,url,created_at)
      WITH digits(n) AS (SELECT 0 UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4
        UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)
      SELECT 1000 + a.n + 10*b.n + 100*c.n + 1000*d.n, 8, 10, 30, 7, '/irrelevant.jpg', '2026-12-31'
      FROM digits a CROSS JOIN digits b CROSS JOIN digits c CROSS JOIN digits d WHERE d.n < 3`);
    await db.query('ANALYZE TABLE photos');
    const result = await search('100%_Literal', '&limit=1', 'own');
    assert.deepEqual(ids(result), [11]);
    assert.equal(result.albums[0].coverUrl, null);
    const { sql, params } = reads.at(-1);
    const [[plan]] = await db.query('EXPLAIN ANALYZE ' + sql, params);
    assert.doesNotMatch(plan.EXPLAIN, /(?:table|index) scan on p\b/i);
    assert.match(plan.EXPLAIN, /index lookup on p .*project_id/i);
  });
});
