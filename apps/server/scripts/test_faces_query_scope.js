const assert = require('node:assert/strict');
const { test } = require('node:test');
const faces = require('../lib/queries/faces');

const workspace = { enabled: true, orgId: 2, unitId: 5, userId: 7 };
const person = { personId: 41, orgId: 2, workspace };
const visibilityParams = [41, 2, 7, 5, 2, 5, 7];

function recordingDb(result = []) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      assert.equal((sql.match(/\?/g) ?? []).length, params.length);
      calls.push({ sql, params });
      return [sql.startsWith('SELECT COUNT') ? [{ total: '3' }] : result];
    },
  };
}

function assertLiveWorkspaceScope(sql) {
  assert.match(sql, /pf\.organization_id = \?/);
  assert.match(sql, /pf\.status NOT IN \('rejected', 'deleted', 'legacy_blocked'\)/);
  assert.match(sql, /pr\.restricted_to_user_id = \?/);
  assert.match(sql, /COALESCE\(pr\.unit_id, p\.unit_id\) = \?/);
  assert.match(sql, /s\.organization_id = \? AND s\.target_unit_id = \?/);
  assert.match(sql, /s\.target_user_id IS NULL OR s\.target_user_id = \?/);
  assert.match(sql, /s\.mode IN \('read', 'collaborate'\)/);
  assert.match(sql, /s\.revoked_at IS NULL AND \(s\.expires_at IS NULL OR s\.expires_at > NOW\(\)\)/);
  assert.match(sql, /fs\.revoked_at IS NULL AND \(fs\.expires_at IS NULL OR fs\.expires_at > NOW\(\)\)/);
  assert.match(sql, /s\.share_type = 'album' AND s\.project_id = p\.project_id/);
  assert.match(sql, /s\.share_type = 'collection'[\s\S]*si\.share_id = s\.id AND si\.photo_id = p\.id/);
}

test('关联照片、单脸与人物列表使用同一可见范围，计数按照片去重', async () => {
  const db = recordingDb([{ id: 41, personId: 41, name: '姓名' }]);
  assert.equal(await faces.countRelatedPhotos(db, person), 3);
  assert.equal((await faces.listRelatedPhotos(db, { ...person, limit: 24, offset: 48 }))[0].id, 41);
  assert.equal((await faces.listRecentVisiblePersonFaces(db, person))[0].id, 41);
  assert.equal((await faces.findVisibleFaceWithPerson(db, { faceId: 99, orgId: 2, workspace, compact: true, reviewCandidates: true })).id, 41);
  assert.equal((await faces.listReviewCandidates(db, { ids: [41, 42], orgId: 2, workspace }))[0].personId, '41');
  for (const { sql } of db.calls) assertLiveWorkspaceScope(sql);
  assert.deepEqual(db.calls.map(({ params }) => params), [
    visibilityParams,
    [...visibilityParams, 24, 48],
    visibilityParams,
    [99, ...visibilityParams.slice(1)],
    [[41, 42], ...visibilityParams.slice(1), 2, [41, 42]],
  ]);
  assert.match(db.calls[0].sql, /COUNT\(DISTINCT p\.id\)/);
  assert.match(db.calls[2].sql, /ORDER BY pf\.created_at DESC, pf\.id DESC LIMIT 500/);
  assert.match(db.calls[3].sql, /AS review_candidates/);
  assert.match(db.calls[4].sql, /fp\.status = 'active' AND fp\.merged_into IS NULL/);
});

test('传统相册、无选中小组及学院管理员沿用各自的可见条件', async () => {
  const db = recordingDb();
  await faces.listRelatedPhotos(db, { personId: 41, orgId: null, workspace: { enabled: false } });
  await faces.listRelatedPhotos(db, { ...person, workspace: { ...workspace, unitId: null } });
  await faces.countRelatedPhotos(db, { ...person, workspace: { ...workspace, collegeAdmin: true } });
  const [legacy, withoutUnit, admin] = db.calls;
  assert.match(legacy.sql, /pf\.organization_id IS NULL/);
  assert.doesNotMatch(legacy.sql, /COALESCE\(pr\.unit_id|LIMIT|internal_shares/);
  assert.deepEqual(legacy.params, [41]);
  assert.match(withoutUnit.sql, /COALESCE\(pr\.unit_id, p\.unit_id\) IS NULL/);
  assert.doesNotMatch(withoutUnit.sql, /internal_shares/);
  assert.deepEqual(withoutUnit.params, [41, 2]);
  assert.doesNotMatch(admin.sql, /pr\.restricted_to_user_id/);
  assert.match(admin.sql, /s\.target_user_id = \?/);
  assert.deepEqual(admin.params, [41, 2, 5, 2, 5, 7]);
});

test('拆分分页、种子优先与锁定都使用同一范围并保留绑定顺序', async () => {
  const db = recordingDb();
  assert.equal(await faces.countPersonFaces(db, person), 3);
  await faces.listPersonFacePage(db, { ...person, pageSize: 4, offset: 8, order: 'albums' });
  await faces.listSplitPreviewFaces(db, { ...person, seedFaceIds: [9], limit: 4 });
  await faces.lockSplitAssignments(db, { ...person, faceIds: [9, 10] });
  for (const { sql } of db.calls) assertLiveWorkspaceScope(sql);
  assert.deepEqual(db.calls.map(({ params }) => params), [
    visibilityParams, [...visibilityParams, 4, 8], [...visibilityParams, [9], 4], [...visibilityParams, [9, 10]],
  ]);
  assert.match(db.calls[1].sql, /ROW_NUMBER\(\) OVER \(PARTITION BY p\.project_id/);
  assert.match(db.calls[2].sql, /ORDER BY pf\.id IN \(\?\) DESC/);
  assert.match(db.calls[3].sql, /AND pf\.id IN \(\?\) ORDER BY pf\.id FOR UPDATE$/);
});

test('人物检索的计数和分页共用筛选，关键词只作为绑定值', async () => {
  const db = recordingDb([{ id: 41 }]);
  const keyword = "李'明";
  assert.deepEqual(await faces.readPersonDirectoryPage(db, { orgId: 2, keyword, pageSize: 24, offset: 48 }),
    { rows: [{ id: 41 }], total: 3 });
  const [count, page] = db.calls;
  const filter = count.sql.slice(count.sql.indexOf('WHERE fp.'));
  assert.ok(page.sql.includes(filter));
  assert.ok(!page.sql.includes(keyword));
  assert.match(page.sql, /cover\.person_id = fp\.id AND cover\.status NOT IN/);
  assert.deepEqual(count.params, [2, ...Array(8).fill('%' + keyword + '%')]);
  assert.deepEqual(page.params, [...count.params, 24, 48]);
});
