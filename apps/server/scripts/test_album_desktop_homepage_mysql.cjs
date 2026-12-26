const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const vm = require('node:vm');
const express = require('express');
const mysql = require('mysql2/promise');
const { mysqlFixtureOptions } = require('../../../scripts/verify-workspace-db.cjs');

const dbFile = require.resolve('../db');
require.cache[dbFile] = { id: dbFile, filename: dbFile, loaded: true, exports: {} };
const { listWorkspaceAlbumCards } = require('../lib/queries/album_desktop');
const { listProjectPreviewPhotos } = require('../lib/queries/projects');
const { projectListScope } = require('../lib/workspace_access');

const workspace = { enabled: true, userId: 7, orgId: 2, unitId: 1, role: 'editor', collegeAdmin: false };
const photo = (id, projectId, day, tags = [], { userId = 7, orgId = 2, url, thumb, type = 'normal' } = {}) => [
  id, projectId, orgId, userId, '2026-01-' + String(day).padStart(2, '0'), JSON.stringify(tags), type,
  url === undefined ? `/uploads/${id}.jpg` : url, thumb === undefined ? `/uploads/${id}-thumb.jpg` : thumb,
];

async function withMysql(run) {
  const db = await mysql.createConnection(mysqlFixtureOptions());
  try {
    await db.query(`CREATE TABLE projects (id INT PRIMARY KEY, organization_id INT, unit_id INT, restricted_to_user_id INT,
        name VARCHAR(60), description TEXT, meta JSON, admin_id INT, created_at DATETIME, updated_at DATETIME,
        event_date DATE, KEY idx_projects_org_unit_created (organization_id, unit_id, created_at));
      CREATE TABLE photos (id INT PRIMARY KEY, project_id INT, organization_id INT, photographer_id INT,
        created_at DATETIME, tags JSON, type VARCHAR(30), url VARCHAR(200), thumb_url VARCHAR(200), playback_url VARCHAR(200),
        KEY idx_photos_org_project_created_id (organization_id, project_id, created_at, id));`);
    await run(db);
  } finally {
    await db.end();
  }
}

async function seed(db) {
  await db.query(`INSERT INTO projects VALUES
    (101,2,1,NULL,'首页相册',NULL,NULL,7,'2026-01-03',NULL,NULL),
    (102,2,1,8,'部门私有',NULL,NULL,8,'2026-01-05',NULL,NULL),
    (103,2,2,NULL,'其他部门',NULL,NULL,7,'2026-01-05',NULL,NULL),
    (104,3,1,NULL,'其他学院',NULL,NULL,7,'2026-01-05',NULL,NULL),
    (105,2,1,NULL,'空相册',NULL,NULL,7,'2026-01-01',NULL,NULL),
    (106,2,1,NULL,'合影优先',NULL,NULL,7,'2026-01-02',NULL,NULL),
    (107,2,NULL,NULL,'旧图库',NULL,NULL,7,'2026-01-02',NULL,NULL);`);
  await db.query(`INSERT INTO photos (id,project_id,organization_id,photographer_id,created_at,tags,type,url,thumb_url)
    VALUES ?`, [[
    photo(1001, 101, 1, ' 合影；推荐 '), photo(1002, 101, 2, ['合影']), photo(1003, 101, 3, ['推荐']),
    photo(1004, 101, 4), photo(1005, 101, 5), photo(1006, 101, 6), photo(1007, 101, 7),
    photo(1008, 101, 8), photo(1009, 101, 9), photo(1010, 101, 10, [], { url: null, thumb: null }),
    photo(1011, 101, 11), photo(1012, 101, 12, ['合影', '推荐'], { url: '/uploads/1012.mp4' }),
    photo(1013, 101, 12, ['合影', '推荐'], { userId: 8 }),
    photo(1014, 101, 12, ['合影', '推荐'], { orgId: 3 }),
    photo(1020, 102, 12), photo(1030, 103, 12), photo(1040, 104, 12, [], { orgId: 3 }),
    photo(1060, 106, 1, ['合影']), photo(1061, 106, 2, ['推荐']),
    photo(1070, 107, 12),
  ]]);
}

async function fetchDesktop(db, context, { fail = () => false, trace = [] } = {}) {
  const source = require.resolve('../routes/album_desktop');
  const actual = createRequire(source);
  const module = { exports: {} };
  const conn = {
    query: (sql, params) => {
      trace.push({ sql, params });
      if (fail(sql)) throw new Error('injected preview compatibility error');
      if (sql.includes('album_desktop_workspaces') || sql.includes('album_desktop_users')) return [[], []];
      return db.query(sql, params);
    },
    beginTransaction: () => db.beginTransaction(),
    commit: () => db.commit(),
    rollback: () => db.rollback(),
    release() {},
  };
  const dependencies = {
    '../db': { pool: { getConnection: async () => conn } },
    '../lib/permissions': { requirePermission: () => (_req, _res, next) => next() },
    '../lib/workspace_access': { ...actual('../lib/workspace_access'), resolveWorkspace: async () => context },
    '../lib/shared_albums': { listSharedAlbums: async () => [{ id: 501, isShared: true, image: '/shared-thumb.jpg' }] },
    '../lib/folder_shares': { listFolderShares: async () => [] },
    '../lib/card_sharing_status': { desktopSharingStatuses: async () => ({}) },
    '../lib/album_header_location': {},
    '../lib/media_access': { buildMediaUrl: (value, { userId, photoId }) => value + `?user=${userId}&photo=${photoId}` },
  };
  vm.runInNewContext(fs.readFileSync(source, 'utf8'), {
    module, exports: module.exports, console,
    require: key => Object.hasOwn(dependencies, key) ? dependencies[key] : actual(key),
  }, { filename: source });
  const app = express();
  app.use('/api/album-desktop', module.exports);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/album-desktop`);
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  } finally { await new Promise(resolve => server.close(resolve)); }
}

async function benchmark(db, t) {
  const outsideAlbums = Array.from({ length: 240 }, (_, index) => [
    1000 + index, 2, 2 + index % 20, '其他部门册 ' + index, '2026-01-01',
  ]);
  await db.query('INSERT INTO projects (id,organization_id,unit_id,name,created_at) VALUES ?', [outsideAlbums]);
  for (let start = 0; start < outsideAlbums.length; start += 8) {
    await db.query(`INSERT INTO photos (id,project_id,organization_id,photographer_id,created_at,tags,type,url,thumb_url) VALUES ?`,
      [outsideAlbums.slice(start, start + 8).flatMap(([id]) => Array.from({ length: 500 }, (_, index) =>
        photo(id * 1000 + index, id, index % 28 + 1)))]);
  }
  await db.query('ANALYZE TABLE projects, photos');
  const scope = projectListScope(workspace);
  // Old desktop shape: organization-wide derived count and ranked cover joins.
  const oldSql = `SELECT p.id, COALESCE(cn.count,0) AS count, ph.id AS photoId, ph.url, ph.thumb_url
    FROM projects p
    LEFT JOIN (SELECT project_id, COUNT(*) AS count FROM photos WHERE organization_id = ? GROUP BY project_id) cn
      ON cn.project_id = p.id
    LEFT JOIN (SELECT id, project_id, url, thumb_url FROM (
      SELECT id, project_id, url, thumb_url, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY created_at DESC, id DESC) rn
      FROM photos WHERE organization_id = ? AND (type IS NULL OR type <> 'video')
    ) ranked WHERE rn = 1) ph ON ph.project_id = p.id
    WHERE p.organization_id = ? AND ${scope.sql} ORDER BY COALESCE(p.updated_at,p.created_at) DESC,p.id DESC`;
  const oldParams = [2, 2, 2, ...scope.params];
  const queries = [];
  const tracked = { query(sql, params) { queries.push({ sql, params }); return db.query(sql, params); } };
  const rows = await listWorkspaceAlbumCards(tracked, workspace);
  const projectIds = rows.map(row => row.id);
  const previews = await listProjectPreviewPhotos(tracked, { projectIds, orgId: workspace.orgId, workspace });
  assert.deepEqual(projectIds, [101, 106, 105]);
  assert.ok(previews.every(photo => projectIds.includes(photo.projectId)));
  assert.equal(queries.length, 2);

  const plan = async (sql, params) => {
    const [[row]] = await db.query('EXPLAIN ANALYZE ' + sql, params);
    return row.EXPLAIN;
  };
  const oldPlan = await plan(oldSql, oldParams);
  const newPlans = await Promise.all(queries.map(query => plan(query.sql, query.params)));
  assert.match(oldPlan, /actual time=[^\n]*rows=1200[01][0-9]/, 'old query visits organization-wide media');
  assert.match(newPlans[0], /idx_photos_org_project_created_id.*project_id\s*=\s*p\.id/);
  assert.match(newPlans[1], /idx_photos_org_project_created_id/);
  assert.ok(newPlans.every(value => !/actual time=[^\n]*rows=\d{3,}/.test(value)), 'new queries visit only selected workgroup media');

  const measured = async query => {
    const times = [];
    for (let index = 0; index < 3; index++) {
      const start = performance.now();
      await query();
      times.push(performance.now() - start);
    }
    return Number(times.sort((a, b) => a - b)[1].toFixed(2));
  };
  const oldMs = await measured(() => db.query(oldSql, oldParams));
  const newMs = await measured(async () => {
    await listWorkspaceAlbumCards(db, workspace);
    await listProjectPreviewPhotos(db, { projectIds, orgId: workspace.orgId, workspace });
  });
  t.diagnostic(JSON.stringify({ photosOutsideWorkspace: 120000, visibleAlbums: projectIds.length, oldMs, newMs }));
}

test('desktop homepage matches list previews and avoids organization-wide photo scans', { timeout: 90000 }, async t => {
  await withMysql(async db => {
    await seed(db);
    const limited = await fetchDesktop(db, { ...workspace, ownPhotosOnly: true });
    assert.deepEqual(limited.albums.map(album => album.id), [101, 106, 105]);
    const [main, group, empty] = limited.albums;
    assert.equal(main.count, 12, 'counts include videos and exclude other uploaders and organizations');
    assert.equal(main.coverUrl, '/uploads/1001.jpg?user=7&photo=1001', 'legacy combined tags beat newer single tags');
    assert.equal(main.coverThumbUrl, '/uploads/1001-thumb.jpg?user=7&photo=1001');
    assert.equal(main.image, main.coverThumbUrl);
    assert.deepEqual(main.previewImages.map(photo => photo.id), [1011, 1009, 1008, 1007, 1006]);
    assert.deepEqual(main.previewImages[0], { id: 1011, url: '/uploads/1011.jpg?user=7&photo=1011',
      thumbUrl: '/uploads/1011-thumb.jpg?user=7&photo=1011', fullThumbUrl: '/uploads/1011-thumb.jpg?user=7&photo=1011', type: 'normal' });
    assert.match(group.coverUrl, /1060\.jpg/);
    assert.deepEqual(empty.previewImages, []);
    assert.deepEqual(limited.sharedAlbums, [{ id: 501, isShared: true, image: '/shared-thumb.jpg' }]);
    const legacy = await fetchDesktop(db, { ...workspace, enabled: false, unitId: null });
    assert.deepEqual(legacy.albums.map(album => album.id), [107]);

    const unranked = await fetchDesktop(db, { ...workspace, ownPhotosOnly: true }, { fail: sql => sql.includes('latestRank') });
    assert.deepEqual(unranked.albums, limited.albums, 'window-function fallback preserves the same visible covers and previews');
    const basic = await fetchDesktop(db, { ...workspace, ownPhotosOnly: true },
      { fail: sql => sql.includes('latestRank') || sql.includes('p.tags, p.type, p.created_at') });
    assert.equal(basic.albums[0].count, 12);
    assert.equal(Object.hasOwn(basic.albums[0], 'previewImages'), false);
    assert.equal(basic.albums[0].image, '/uploads/1011-thumb.jpg?user=7&photo=1011', 'card survives with the legacy image field');

    await benchmark(db, t);

    await db.query('ALTER TABLE photos DROP COLUMN playback_url');
    const oldSchema = await fetchDesktop(db, { ...workspace, ownPhotosOnly: true });
    assert.deepEqual(oldSchema.albums, basic.albums, 'schemas before playback support retain the legacy cover with the same photo scope');
  });
});
