const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const dbModule = require.resolve('../db');
require.cache[dbModule] = { id: dbModule, filename: dbModule, loaded: true, exports: {} };
const projects = require('../lib/queries/projects');

const workspace = { enabled: true, unitId: 3, userId: 7, ownPhotosOnly: true };
const options = { orgId: 2, workspace };

function fixture(...results) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      assert.ok(results.length, 'unexpected query');
      calls.push({ sql, params });
      const result = results.shift();
      if (result instanceof Error) throw result;
      return [result];
    },
  };
}

test('project list count and data use the same search, date and restricted-workspace predicates', async () => {
  const db = fixture([{ total: '4' }], [{ id: 8 }]);
  const result = await projects.listProjectsPage(db, {
    ...options, keyword: "it's %", dateFrom: '2026-10-01', dateTo: '2026-10-31',
    sortKey: 'eventDate', ascending: true, pageSize: 2, offset: 2,
  });
  assert.deepEqual(result, { rows: [{ id: 8 }], total: 4 });
  const [count, page] = db.calls;
  assert.ok(page.sql.includes(count.sql.split('WHERE ')[1]));
  assert.match(page.sql, /restricted_to_user_id = \?/);
  assert.doesNotMatch(page.sql, /photo_ids (?:AS photoIds|LIKE)|it's/);
  assert.match(page.sql, /ORDER BY p.event_date ASC, p.created_at DESC, p.id DESC/);
  assert.deepEqual(count.params, [...Array(5).fill("%it's %%"), '2026-10-01', '2026-10-31', 2, 3, 7]);
  assert.deepEqual(page.params, [...count.params, 2, 2]);

  const empty = fixture([{ total: 0 }]);
  assert.deepEqual(await projects.listProjectsPage(empty, {
    orgId: null, workspace: { enabled: false }, pageSize: 10, offset: 0,
  }), { rows: [], total: 0 });
  assert.match(empty.calls[0].sql, /p.organization_id IS NULL AND p.unit_id IS NULL/);
  assert.deepEqual(empty.calls[0].params, []);
});

test('photo IDs match live album membership with the list and shared visibility boundaries', async t => {
  const { listSharedAlbums } = require('../lib/shared_albums');
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.function('NOW', () => '2026-12-26 00:00:00');
  sql.exec(`
    CREATE TABLE projects (id INTEGER, uuid TEXT, name TEXT, description TEXT, event_date TEXT, meta TEXT,
      photo_ids TEXT, tags TEXT, admin_id INTEGER, organization_id INTEGER, unit_id INTEGER,
      restricted_to_user_id INTEGER, created_at TEXT, updated_at TEXT);
    CREATE TABLE photos (id INTEGER PRIMARY KEY, project_id INTEGER, organization_id INTEGER, photographer_id INTEGER,
      thumb_url TEXT, url TEXT, type TEXT, created_at TEXT);
    CREATE TABLE internal_shares (id INTEGER, project_id INTEGER, source_unit_id INTEGER, target_unit_id INTEGER,
      target_user_id INTEGER, organization_id INTEGER, folder_share_id INTEGER, share_type TEXT, mode TEXT,
      revoked_at TEXT, expires_at TEXT, created_at TEXT);
    CREATE TABLE folder_shares (id INTEGER, organization_id INTEGER, source_unit_id INTEGER, target_unit_id INTEGER,
      target_user_id INTEGER, mode TEXT, revoked_at TEXT, expires_at TEXT);
    CREATE TABLE organization_units (id INTEGER, name TEXT);
    CREATE TABLE organizations (id INTEGER, name TEXT);
    INSERT INTO organizations VALUES (2,'学院');
    INSERT INTO organization_units VALUES (3,'本组'),(4,'共享来源');
    INSERT INTO projects (id,name,photo_ids,organization_id,unit_id,restricted_to_user_id) VALUES
      (5,'研讨会','[11,12,13,14]',2,3,NULL),(6,'旧相册','[11]',2,3,NULL),
      (7,'私人相册','[17]',2,3,8),(8,'本人的受限相册','[]',2,3,7),
      (9,'共享相册','[99]',2,4,NULL),(10,'跨组织相册','[25]',9,3,NULL),
      (11,'编号 404 回顾','[]',2,3,NULL),(12,'旧空间相册','[]',NULL,NULL,NULL);
    INSERT INTO photos (id,project_id,organization_id,photographer_id) VALUES
      (11,5,2,7),(12,5,2,8),(13,5,9,7),(14,6,2,7),(17,7,2,7),(18,8,2,7),
      (22,9,2,7),(23,9,2,8),(24,9,9,7),(25,10,9,7),(26,12,NULL,7);
    INSERT INTO internal_shares VALUES (1,9,4,3,7,2,NULL,'album','read',NULL,NULL,'2026-12-25');
  `);
  const reads = [];
  const db = { async query(query, params) {
    reads.push({ query, params });
    return [sql.prepare(query).all(...params)];
  } };
  const full = { ...workspace, ownPhotosOnly: false, orgId: 2 };
  const own = { ...full, ownPhotosOnly: true };
  async function search(keyword, scoped = full, orgId = 2) {
    const { rows, total } = await projects.listProjectsPage(db, {
      orgId, workspace: scoped, keyword, pageSize: 10, offset: 0,
    });
    assert.equal(total, rows.length);
    return rows.map(row => row.id);
  }

  assert.deepEqual(await search('11'), [5], '陈旧的 photo_ids 不会额外匹配旧相册');
  const { query, params } = reads[0];
  const plan = sql.prepare('EXPLAIN QUERY PLAN ' + query).all(...params).map(row => row.detail).join('\n');
  assert.match(plan, /SCALAR SUBQUERY/);
  assert.match(plan, /SEARCH ph USING INTEGER PRIMARY KEY/);
  assert.doesNotMatch(plan, /CORRELATED/);

  for (const scoped of [full, own]) {
    assert.deepEqual(await search('14', scoped), [6], '按照片当前归属搜索');
    assert.deepEqual(await search('18', scoped), [8], '本人受限相册和真实照片仍可按 ID 找到');
    assert.deepEqual(await search('404', scoped), [11], '数字关键词仍匹配标题');
    assert.deepEqual(await search('研讨会', scoped), [5]);
    for (const keyword of ['1', '1%', '13', '17', '22', '25', '99', '9007199254740992']) {
      assert.deepEqual(await search(keyword, scoped), []);
    }
  }
  assert.deepEqual(await search('12', full), [5]);
  assert.deepEqual(await search('12', own), [], '仅本人不匹配他人上传');
  assert.deepEqual(await search('26', { enabled: false }, null), [12]);

  assert.deepEqual((await listSharedAlbums(full, db)).map(({ id, count }) => [id, count]), [[9, 2]]);
  assert.deepEqual((await listSharedAlbums(own, db)).map(({ id, count }) => [id, count]), [[9, 1]]);
  sql.exec("UPDATE internal_shares SET revoked_at = '2026-12-26'");
  assert.deepEqual(await listSharedAlbums(full, db), []);
  assert.deepEqual(await search('22'), []);
});

test('preview window fallback retains the album, organization, owner and image filters', async t => {
  t.mock.method(console, 'warn', () => {});
  const db = fixture(new Error('window functions unavailable'), [{ id: 12, projectId: 1 }]);
  assert.deepEqual(await projects.listProjectPreviewPhotos(db, {
    ...options, projectIds: [1, 2], latestLimit: 100,
  }), [{ id: 12, projectId: 1 }]);
  const [ranked, fallback] = db.calls;
  for (const { sql } of db.calls) {
    assert.match(sql, /p.project_id IN \(\?\) AND p.organization_id = \? AND p.photographer_id = \?/);
    assert.match(sql, /AND NOT .*p.type/);
  }
  assert.match(ranked.sql, /ranked.latestRank <= \? OR ranked.coverRank = 1/);
  assert.deepEqual(ranked.params.slice(-4), [[1, 2], 2, 7, 12]);
  assert.deepEqual(fallback.params, [[1, 2], 2, 7]);
  assert.match(fallback.sql, /ORDER BY p.created_at DESC, p.id DESC/);
});

test('scenery fallback keeps workspace restrictions and photos remain owner-scoped', async () => {
  const db = fixture(new Error('unknown type column'), [{ id: 5 }], [{ id: 12, projectId: 5 }]);
  const albums = await projects.listSceneryProjects(db, options);
  const photos = await projects.listSceneryProjectPhotos(db, { ...options, projectIds: albums.map(row => row.id) });
  assert.deepEqual(photos, [{ id: 12, projectId: 5 }]);
  const [typed, fallback, photo] = db.calls;
  for (const query of [typed, fallback]) {
    assert.match(query.sql, /p.organization_id = \? AND p.unit_id = \? AND .*p.restricted_to_user_id = \?/);
  }
  assert.deepEqual(typed.params, [2, 3, 7]);
  assert.deepEqual(fallback.params, ['%scenery%', '%scenery%', 2, 3, 7]);
  assert.match(photo.sql, /p.photographer_id = \?/);
  assert.deepEqual(photo.params, [[5], 2, 7]);
});

test('import status lookup selects the latest job within the requester scope', async () => {
  const db = fixture([{ projectId: 5, status: 'running' }], []);
  const projectIds = [5, 6];
  assert.deepEqual(await projects.listProjectImportStatuses(db, { ...options, projectIds }),
    [{ projectId: 5, status: 'running' }]);
  await projects.listProjectImportStatuses(db, { orgId: 2, workspace: { ...workspace, ownPhotosOnly: false }, projectIds });
  const [own, all] = db.calls;
  assert.match(own.sql, /SELECT MAX\(id\).*project_id = p.id AND requested_by = \?/);
  assert.deepEqual(own.params, [7, projectIds, 2, 3, 7]);
  assert.doesNotMatch(all.sql, /requested_by/);
  assert.deepEqual(all.params, [projectIds, 2, 3, 7]);
  assert.match(all.sql, /j.status <> 'completed'/);
});

test('metadata locking and timeline edits accept business fields and keep row scopes', async () => {
  const db = fixture([{ id: 5, meta: {} }], []);
  assert.deepEqual(await projects.lockProjectMetadata(db, { id: 5, orgId: 2 }), { id: 5, meta: {} });
  await projects.updateTimelineSectionFields(db, { projectId: 5, sectionId: 9, sectionTime: null, sortOrder: 0 });
  const [lock, patch] = db.calls;
  assert.match(lock.sql, /p.id = \? AND p.organization_id = \? FOR UPDATE/);
  assert.deepEqual(lock.params, [5, 2]);
  assert.match(patch.sql, /SET section_time = \?, sort_order = \?, updated_at = NOW\(\) WHERE id = \? AND project_id = \?/);
  assert.deepEqual(patch.params, [null, 0, 9, 5]);
});

test('photo detail paging preserves the full-precision cursor in the legacy-column fallback', async () => {
  const missing = Object.assign(new Error('Unknown column ai_score'), { code: 'ER_BAD_FIELD_ERROR' });
  const db = fixture(missing, [{ id: 8, cursorCreatedAt: '2026-10-17 01:02:03.123457' }]);
  const createdAt = '2026-10-17 01:02:03.123456';
  const result = await projects.listProjectDetailPhotos(db, { projectId: 5, orgId: 2, photographerId: 7 }, {
    pageSize: 96, cursor: { createdAt, photoId: 9 },
  });
  assert.equal(result[0].cursorCreatedAt, '2026-10-17 01:02:03.123457');
  for (const { sql, params } of db.calls) {
    assert.match(sql, /DATE_FORMAT\(ph.created_at, '[^']*%f'\)/);
    assert.match(sql, /ORDER BY ph.created_at ASC, ph.id ASC LIMIT \?/);
    assert.deepEqual(params, [5, 2, 7, createdAt, createdAt, 9, 97]);
  }
  assert.doesNotMatch(db.calls[1].sql, /ph.ai_score|ph.ai_quality/);
});
