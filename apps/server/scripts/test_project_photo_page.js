const assert = require('node:assert/strict');
const { once } = require('node:events');
const { join } = require('node:path');
const fs = require('node:fs');
const { test } = require('node:test');
const express = require('express');
const mysql = require('mysql2/promise');

const { mysqlFixtureOptions } = require('../../../scripts/verify-workspace-db.cjs');

function loadFixture(file, mocks) {
  const { createRequire } = require('node:module');
  const load = createRequire(file);
  const fixture = { exports: {} };
  new Function('require', 'module', fs.readFileSync(file, 'utf8'))(
    name => Object.hasOwn(mocks, name) ? mocks[name] : load(name), fixture);
  return fixture.exports;
}

async function seed(db) {
  await db.query(`CREATE TABLE projects (
    id INT PRIMARY KEY, uuid VARCHAR(40), name VARCHAR(50), description TEXT, event_date DATE,
    meta JSON, photo_ids JSON, tags JSON, admin_id INT, unit_id INT, organization_id INT,
    restricted_to_user_id INT, created_at DATETIME, updated_at DATETIME);
    INSERT INTO projects (id,name,photo_ids,admin_id,unit_id,organization_id)
      VALUES (1,'目标相册','[11,12,10,14,13]',7,3,2),(2,'空相册','[]',7,3,2);
    CREATE TABLE users (id INT PRIMARY KEY, name VARCHAR(50));
    CREATE TABLE project_timeline_sections (id INT PRIMARY KEY, project_id INT, name VARCHAR(50),
      section_time DATETIME, sort_order INT);
    INSERT INTO project_timeline_sections VALUES (5,1,'开场',NULL,0);
    CREATE TABLE photos (
      id INT PRIMARY KEY, uuid VARCHAR(40), project_id INT, organization_id INT, timeline_section_id INT,
      url VARCHAR(100), thumb_url VARCHAR(100), public_download_url VARCHAR(100), playback_url VARCHAR(100),
      title VARCHAR(50), original_filename VARCHAR(50), description TEXT, description_source VARCHAR(20),
      tags_source VARCHAR(20), adjustments JSON, tags JSON, ai_status VARCHAR(20), ai_score INT, ai_quality JSON,
      ai_error TEXT, ai_started_at DATETIME, ai_finished_at DATETIME, type VARCHAR(20), photographer_id INT,
      created_at DATETIME(6) NOT NULL, updated_at DATETIME, KEY (organization_id,project_id,created_at,id));
    INSERT INTO photos (id,project_id,organization_id,timeline_section_id,url,thumb_url,
      tags,type,photographer_id,created_at) VALUES
      (11,1,2,5,'/11.jpg','/t11.jpg','[]','photo',7,'2026-10-17 01:02:03.123456'),
      (12,1,2,5,'/12.jpg','/t12.jpg','[]','photo',8,'2026-10-17 01:02:03.123456'),
      (10,1,2,NULL,'/10.jpg','/t10.jpg','["合影"]','photo',7,'2026-10-17 01:02:03.123457'),
      (14,1,2,NULL,'/14.jpg','/t14.jpg','["合影","推荐"]','photo',8,'2026-10-17 01:02:03.123458'),
      (13,1,2,NULL,'/13.mp4','/t13.jpg','["合影","推荐"]','video',7,'2026-10-17 01:02:03.123459'),
      (16,1,4,NULL,'/16.jpg','/t16.jpg','["合影","推荐"]','photo',7,'2026-10-17 01:02:03.123460');
    CREATE TABLE internal_shares (
      id INT PRIMARY KEY, project_id INT, organization_id INT, source_unit_id INT, target_unit_id INT, target_user_id INT,
      mode VARCHAR(20), share_type VARCHAR(20), folder_share_id INT, revoked_at DATETIME, expires_at DATETIME);
    CREATE TABLE internal_share_items (share_id INT, photo_id INT);
    CREATE TABLE folder_shares (id INT PRIMARY KEY, organization_id INT, source_unit_id INT, target_unit_id INT,
      target_user_id INT, mode VARCHAR(20), revoked_at DATETIME, expires_at DATETIME);
    INSERT INTO internal_shares (id,project_id,organization_id,source_unit_id,target_unit_id,target_user_id,mode,share_type)
      VALUES (1,1,2,3,4,7,'read','album');`);
}

async function verifyOwnerPaginationIndex(db, projectsDao, t) {
  const conn = await db.getConnection();
  const migration = fs.readFileSync(join(__dirname, 'migrations', '20261226_013_photo_owner_pagination_index.sql'), 'utf8');
  const index = 'idx_photos_org_project_photographer_created_id';
  const equivalent = 'fixture_owner_page';
  const scope = { projectId: 99, orgId: 2, photographerId: 7 };
  const scopes = [scope, { ...scope, photographerId: 8 }, { ...scope, photographerId: null }];
  const pageSize = 96;
  const page = (db, scope, cursor) => projectsDao.listProjectDetailPhotos(db, scope, { pageSize, cursor });
  const count = (db, scope) => projectsDao.countProjectDetailPhotos(db, scope);
  const ids = (db, scope) => projectsDao.listProjectDetailPhotoIds(db, scope);
  const snapshot = async () => {
    const results = [];
    for (const scope of scopes) {
      const first = await page(conn, scope);
      const { id: photoId, cursorCreatedAt: createdAt } = first[pageSize - 1];
      results.push({
        first, next: await page(conn, scope, { photoId, createdAt }),
        total: await count(conn, scope),
        orderedIds: scope.photographerId == null ? undefined : await ids(conn, scope),
      });
    }
    return results;
  };
  const plan = async (read, scope) => {
    let statement;
    await read({ query(sql, params) {
      assert.equal(statement, undefined);
      statement = [sql, params];
      return conn.query(sql, params);
    } }, scope);
    const [[row]] = await conn.query('EXPLAIN ANALYZE ' + statement[0], statement[1]);
    return row.EXPLAIN;
  };
  const migrationIndex = async () => {
    const [rows] = await conn.query('SHOW INDEX FROM photos WHERE Key_name = ?', [index]);
    return rows.sort((a, b) => a.Seq_in_index - b.Seq_in_index).map(row => row.Column_name);
  };
  try {
    await conn.query(`INSERT INTO photos (id, project_id, organization_id, url, thumb_url, photographer_id, created_at, description)
      WITH digits(n) AS (SELECT 0 UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4
        UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9),
      sample AS (SELECT a.n + 10*b.n + 100*c.n + 1000*d.n + 10000*e.n AS n
        FROM digits a CROSS JOIN digits b CROSS JOIN digits c CROSS JOIN digits d CROSS JOIN digits e WHERE e.n < 5)
      SELECT n + 1000, 99, 2, CONCAT('/fixture/',n), CONCAT('/thumb/',n),
        CASE MOD(n,250) WHEN 0 THEN 7 WHEN 1 THEN 8 ELSE 9 END,
        TIMESTAMPADD(SECOND,FLOOR(n/1250),'2026-12-26 01:00:00'), REPEAT('x',300)
      FROM sample;
      INSERT INTO photos (id,project_id,organization_id,photographer_id,created_at,url)
        VALUES (60000,99,4,7,'2026-12-25 01:00:00','/other-org'),
          (60001,98,2,7,'2026-12-25 01:00:00','/other-project');
      ANALYZE TABLE photos;`);

    const before = await snapshot();
    for (const [i, expected] of [7, 8].entries()) {
      assert.equal(before[i].total, 200);
      assert.ok([...before[i].first, ...before[i].next].every(photo => photo.photographerId === expected));
      assert.equal(before[i].first[pageSize - 1].cursorCreatedAt, before[i].first[pageSize].cursorCreatedAt);
      assert.equal(before[i].next[0].id, before[i].first[pageSize].id, 'cursor does not skip the lookahead row');
    }
    assert.equal(before[2].total, 50000);
    assert.deepEqual(before[2].first.slice(0, 3).map(photo => photo.id), [1000, 1001, 1002]);
    const baselinePage = await plan(page, scope);

    const [[{ originalWait }]] = await conn.query('SELECT @@SESSION.lock_wait_timeout AS originalWait');
    await conn.query(migration);
    await conn.query(migration);
    assert.deepEqual(await migrationIndex(), ['organization_id', 'project_id', 'photographer_id', 'created_at', 'id']);
    const [[{ restoredWait }]] = await conn.query('SELECT @@SESSION.lock_wait_timeout AS restoredWait');
    assert.equal(restoredWait, originalWait);
    await conn.query('ANALYZE TABLE photos');
    const indexedPage = await plan(page, scope);
    const detail = indexedPage.split('\n').find(line => line.includes(index));
    assert.ok(detail, indexedPage);
    assert.match(detail, /actual time=[^)]*rows=(?:97|200) loops=1/);
    for (const read of [count, ids]) assert.match(await plan(read, scope), new RegExp(index));
    t.diagnostic('owner first page before: ' + baselinePage.split('\n')[0]);
    t.diagnostic('owner first page after: ' + indexedPage.split('\n')[0]);
    assert.deepEqual(await snapshot(), before);

    // Application rollback needs no SQL changes. Dropping the optional index also preserves results.
    await conn.query(`ALTER TABLE photos DROP INDEX \`${index}\`, ALGORITHM=INPLACE, LOCK=NONE`);
    assert.deepEqual(await snapshot(), before);
    await conn.query(`CREATE INDEX \`${equivalent}\` ON photos (project_id, organization_id, photographer_id, created_at, id, updated_at)`);
    await conn.query(migration);
    assert.deepEqual(await migrationIndex(), [], 'an equivalent visible wider index is reused');
    await conn.query(`ALTER TABLE photos DROP INDEX \`${equivalent}\`, ALGORITHM=INPLACE, LOCK=NONE`);
    await conn.query(`CREATE INDEX \`${index}\` ON photos (organization_id, project_id)`);
    await assert.rejects(conn.query(migration), /013_incompatible_photo_owner_pagination_index/);
    await conn.query('SET SESSION lock_wait_timeout = ?', [originalWait]);
    assert.deepEqual(await migrationIndex(), ['organization_id', 'project_id'], 'a conflicting index is never overwritten');
    await conn.query(`ALTER TABLE photos DROP INDEX \`${index}\`, ALGORITHM=INPLACE, LOCK=NONE`);
    await conn.query(migration);
    assert.equal((await migrationIndex()).length, 5);

    await conn.query(`CREATE TABLE fresh_photos LIKE photos;
      ALTER TABLE fresh_photos DROP INDEX \`${index}\`, ALGORITHM=INPLACE, LOCK=NONE;
      RENAME TABLE photos TO populated_photos, fresh_photos TO photos;`);
    try {
      await conn.query(migration);
      assert.equal((await migrationIndex()).length, 5, 'an empty bootstrap table gets the same index');
    } finally {
      await conn.query('RENAME TABLE photos TO fresh_photos, populated_photos TO photos; DROP TABLE fresh_photos;');
    }
  } finally {
    conn.release();
  }
}

test('real project route binds cursors to access, counts once and checks ordered IDs at the end', async t => {
  const db = mysql.createPool(mysqlFixtureOptions());
  let server;
  try {
    await seed(db);
    const queries = [];
    const detailPhotoRead = sql => sql.includes('FROM photos ph') && sql.includes('LEFT JOIN users u');
    let afterPhotoRead;
    const pool = { async query(sql, params) {
      queries.push(sql);
      const result = await db.query(sql, params);
      if (afterPhotoRead && detailPhotoRead(sql)) {
        const callback = afterPhotoRead;
        afterPhotoRead = null;
        await callback();
      }
      return result;
    } };
    const workspace = loadFixture(require.resolve('../lib/workspace_access'), { '../db': { pool } });
    const projectsDao = loadFixture(require.resolve('../lib/queries/projects'), { '../workspace_access': workspace });
    await verifyOwnerPaginationIndex(db, projectsDao, t);
    const router = loadFixture(require.resolve('../routes/projects'), {
      '../db': { pool }, '../lib/workspace_access': workspace, '../lib/queries/projects': projectsDao,
      '../lib/request_user': { populateReqUserFromAuthIfPresent: async () => {} },
      '../lib/media_access': { buildMediaUrl: (file, { userId, photoId }) => `/signed/${userId}/${photoId}${file}` },
      '../lib/external_import_jobs': {}, '../lib/external_import_worker': {}, '../lib/photo_files': {},
      '../lib/permissions': { requirePermission: () => (_req, _res, next) => next() },
      '../lib/shared_albums': {},
    });
    const app = express();
    app.use((req, _res, next) => {
      const orgId = Number(req.get('x-org') || 2);
      const userId = Number(req.get('x-user') || 7);
      req.user = { id: userId, organization_id: orgId };
      req.workspace = { enabled: true, userId, orgId, unitId: Number(req.get('x-unit') || 3),
        ownPhotosOnly: req.get('x-own') === '1', role: req.get('x-role') || 'manager' };
      next();
    });
    app.use('/api/projects', router);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/api/projects`;
    const query = 'includeFaces=0&photoPageSize=1';
    const countReads = () => queries.filter(sql => sql.startsWith('SELECT COUNT(*) AS total FROM photos ph')).length;
    const idReads = () => queries.filter(sql => sql.startsWith('SELECT ph.id FROM photos ph'));
    const read = async (params = '', { project = 1, headers, status = 200 } = {}) => {
      queries.length = 0;
      const res = await fetch(`${base}/${project}?${params}`, { headers });
      assert.equal(res.status, status);
      if (params.includes('photoPageSize=1') && status === 200) assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal(queries.filter(sql => sql.startsWith('SELECT id, organization_id, unit_id')).length,
        queries.some(detailPhotoRead) ? 2 : 1);
      return res.json();
    };

    const legacy = await read();
    assert.deepEqual(legacy.photoIds, [11, 12, 10, 14, 13]);
    assert.deepEqual(legacy.photos.map(photo => photo.id), legacy.photoIds);
    assert.equal(legacy.photoPage, undefined);
    assert.equal(legacy.coverFullThumbUrl, '/signed/7/14/t14.jpg');

    const first = await read(query);
    assert.ok(queries.every(sql => !sql.includes('photo_ids')));
    assert.equal(first.photoIds, undefined);
    assert.equal(first.projectName, '目标相册');
    assert.equal(first.timelineSections[0].id, 5);
    assert.equal(first.coverFullThumbUrl, legacy.coverFullThumbUrl);
    assert.equal(first.photos[0].thumbUrl, '/signed/7/11/t11.jpg');
    assert.equal(first.photos[0].cursorCreatedAt, undefined);
    assert.equal(first.photoPage.total, 5);
    assert.equal(first.photoPage.orderedIds, undefined);
    assert.equal(countReads(), 1);
    assert.equal(idReads().length, 0);
    const gallery = await read(query + '&photoView=gallery');
    assert.equal(gallery.photoPage.total, first.photoPage.total);
    assert.deepEqual(gallery.timelineSections, first.timelineSections);
    assert.equal('coverFullThumbUrl' in gallery || 'coverFullUrl' in gallery, false);
    assert.ok(queries.every(sql => !sql.includes('REGEXP_REPLACE')), 'no full album cover scan for the gallery');
    const { fullUrl, fullThumbUrl, playback_url, ...canonical } = first.photos[0];
    assert.equal(fullUrl, canonical.url);
    assert.equal(fullThumbUrl, canonical.thumbUrl);
    assert.equal(playback_url, canonical.playbackUrl);
    assert.deepEqual(gallery.photos[0], canonical);

    const traversed = [first.photos[0].id];
    let cursor = first.photoPage.nextCursor;
    while (cursor && traversed.length <= 5) {
      const next = await read(query + '&photoCursor=' + cursor);
      assert.deepEqual(Object.keys(next), ['id', 'photos', 'photoPage']);
      assert.equal(next.photoPage.total, 5);
      assert.equal(countReads(), 0);
      if (next.photoPage.nextCursor) {
        assert.equal(next.photoPage.orderedIds, undefined);
        assert.equal(idReads().length, 0);
      } else {
        assert.deepEqual(next.photoPage.orderedIds, legacy.photoIds);
        assert.deepEqual(idReads(), ['SELECT ph.id FROM photos ph WHERE ph.project_id = ? AND ph.organization_id = ? ORDER BY ph.created_at ASC, ph.id ASC']);
      }
      traversed.push(next.photos[0].id);
      cursor = next.photoPage.nextCursor;
    }
    assert.deepEqual(traversed, legacy.photoIds);
    assert.equal(cursor, null);

    const ownHeaders = { 'x-own': '1' };
    const own = await read('includeFaces=0&photoPageSize=512', { headers: ownHeaders });
    assert.deepEqual(own.photos.map(photo => photo.id), [11, 10, 13]);
    assert.deepEqual(own.photoPage, { total: 3, nextCursor: null });
    assert.equal(own.coverFullThumbUrl, '/signed/7/10/t10.jpg');
    assert.equal(countReads(), 0);
    assert.equal(idReads().length, 0);
    const secondOwn = await read('includeFaces=0&photoPageSize=512', { headers: { ...ownHeaders, 'x-user': '8' } });
    assert.deepEqual(secondOwn.photos.map(photo => photo.id), [12, 14]);
    assert.deepEqual(secondOwn.photoPage, { total: 2, nextCursor: null });
    const ownFirst = await read(query, { headers: ownHeaders });
    const ownLast = await read('includeFaces=0&photoPageSize=512&photoCursor=' + ownFirst.photoPage.nextCursor, { headers: ownHeaders });
    assert.deepEqual(ownLast.photoPage, { total: 3, nextCursor: null, orderedIds: [11, 10, 13] });
    assert.equal(countReads(), 0);
    assert.match(idReads()[0], /ph.photographer_id = \?/);
    const empty = await read(query, { project: 2 });
    assert.deepEqual(empty.photoPage, { total: 0, nextCursor: null });
    assert.equal(empty.coverFullUrl, null);
    assert.equal(countReads(), 0);
    assert.equal(idReads().length, 0);

    for (const invalid of ['photoPageSize=1', 'includeFaces=1&photoPageSize=1',
      'includeFaces=0&photoPageSize=513', query + '&photoPageSize=2', query + '&photoCursor=bad',
      'includeFaces=0&photoCursor=' + first.photoPage.nextCursor]) {
      assert.equal((await read(invalid, { status: 400 })).error, 'INVALID_PHOTO_PAGE');
      assert.ok(queries.every(sql => !sql.includes('FROM photos')));
    }
    await read(query + '&photoCursor=' + first.photoPage.nextCursor, { project: 2, status: 400 });
    await read(query, { headers: { 'x-org': '4' }, status: 404 });
    assert.ok(queries.every(sql => !sql.includes('FROM photos')));

    await db.query(`INSERT INTO projects (id,name,admin_id,unit_id,organization_id) VALUES (3,'历史媒体',7,3,2);
      INSERT INTO photos (id,project_id,organization_id,url,thumb_url,public_download_url,playback_url,tags,type,photographer_id,created_at)
        VALUES (30,3,2,'/still.jpg','/t30.jpg',NULL,NULL,'["合影"]','normal',7,'2026-10-17 01:02:01'),
          (31,3,2,'/poster.jpg','/t31.jpg',NULL,NULL,'["合影","推荐"]',' video ',7,'2026-10-17 01:02:02'),
          (32,3,2,'/legacy.mp4  ','/t32.jpg',NULL,NULL,'["合影","推荐"]','normal',7,'2026-10-17 01:02:03'),
          (33,3,2,'','/t33.jpg','/fallback.mov',NULL,'["合影","推荐"]','normal',7,'2026-10-17 01:02:04'),
          (34,3,2,'/poster.jpg','/t34.jpg',NULL,' /proxy.webm ','["合影","推荐"]','normal',7,'2026-10-17 01:02:05')`);
    const legacyCover = await read('includeFaces=0', { project: 3 });
    const pagedCover = await read(query, { project: 3 });
    assert.equal(legacyCover.coverFullThumbUrl, '/signed/7/30/t30.jpg');
    assert.equal(pagedCover.coverFullThumbUrl, legacyCover.coverFullThumbUrl);

    const recipient = { 'x-unit': '4' };
    const continuation = query + '&photoCursor=' + first.photoPage.nextCursor;
    for (const headers of [{ 'x-user': '8' }, recipient, ownHeaders, { 'x-role': 'viewer' }]) {
      assert.equal((await read(continuation, { headers, status: 400 })).error, 'INVALID_PHOTO_PAGE');
      assert.ok(queries.every(sql => !sql.includes('FROM photos')));
    }
    await db.query('UPDATE projects SET organization_id=4 WHERE id=1');
    assert.equal((await read(continuation, { headers: { 'x-org': '4' }, status: 400 })).error, 'INVALID_PHOTO_PAGE');
    await db.query('UPDATE projects SET organization_id=2 WHERE id=1');

    const shared = await read(query, { headers: recipient });
    const revokeShare = () => db.query('UPDATE internal_shares SET revoked_at=NOW() WHERE id=1');
    const restoreShare = () => db.query('UPDATE internal_shares SET revoked_at=NULL WHERE id=1');
    for (const params of ['includeFaces=0', query, query + '&photoCursor=' + shared.photoPage.nextCursor]) {
      afterPhotoRead = revokeShare;
      const response = await read(params, { headers: recipient, status: 404 });
      assert.deepEqual(response, { error: 'PROJECT_NOT_FOUND' });
      assert.ok(queries.some(detailPhotoRead), 'revocation happens after the initial read gate');
      await restoreShare();
    }
    assert.equal(shared.photos[0].canEdit, false);
    await db.query("UPDATE internal_shares SET mode='collaborate' WHERE id=1");
    const sharedContinuation = query + '&photoCursor=' + shared.photoPage.nextCursor;
    assert.equal((await read(sharedContinuation, { headers: recipient, status: 400 })).error, 'INVALID_PHOTO_PAGE');
    assert.ok(queries.every(sql => !sql.includes('FROM photos')));
    await db.query('UPDATE internal_shares SET revoked_at=NOW() WHERE id=1');
    const revoked = await read(sharedContinuation, { headers: recipient, status: 404 });
    assert.equal(revoked.error, 'PROJECT_NOT_FOUND');
    assert.ok(queries.every(sql => !sql.includes('FROM photos')));

    await db.query(`UPDATE photos SET project_id=2 WHERE id=11;
      INSERT INTO photos (id,project_id,organization_id,url,photographer_id,created_at)
        VALUES (17,1,2,'/17.jpg',7,'2026-10-17 01:02:03.123455')`);
    const lastQuery = 'includeFaces=0&photoPageSize=512&photoCursor=' + first.photoPage.nextCursor;
    const changed = await read(lastQuery);
    assert.deepEqual(changed.photos.map(photo => photo.id), [12, 10, 14, 13]);
    assert.deepEqual(changed.photoPage, { total: 5, nextCursor: null, orderedIds: [17, 12, 10, 14, 13] });
    assert.equal(countReads(), 0);
    assert.notDeepEqual(changed.photoPage.orderedIds, [first.photos[0].id, ...changed.photos.map(photo => photo.id)]);

    await db.query('UPDATE photos SET project_id=2 WHERE id IN (12,10,14,13)');
    const emptied = await read(lastQuery);
    assert.deepEqual(emptied.photos, []);
    assert.deepEqual(emptied.photoPage, { total: 5, nextCursor: null, orderedIds: [17] });
    assert.equal(countReads(), 0);
  } finally {
    try {
      if (server) await new Promise(resolve => server.close(resolve));
    } finally { await db.end(); }
  }
});
