// dao 层契约测试：用假 db 记录 SQL 与参数，锁住几类"容易悄悄错位"的约定：
// 1) 占位符数量必须与参数个数一致（updated_at 这类附加参数最容易漏）；
// 2) 有返回值的写操作明确返回 ID 或影响行数，不暴露驱动元组；
// 3) 参数顺序与业务语义一致（组织范围、用户范围不串位）。
const test = require('node:test');
const assert = require('node:assert/strict');

const usersDao = require('../lib/queries/users');
const facesDao = require('../lib/queries/faces');
const uploadDao = require('../lib/queries/upload');
const projectsDao = require('../lib/queries/projects');
const shareDao = require('../lib/queries/share_links');
const videoDao = require('../lib/queries/video_projects');
const folderSharesDao = require('../lib/queries/folder_shares');
const photosDao = require('../lib/queries/photos');

function fakeDb(handler) {
  const calls = [];
  const query = async (sql, params = []) => {
    calls.push({ sql: String(sql), params });
    return handler ? handler(String(sql), params) : [[], null];
  };
  return { calls, db: { query }, conn: { query } };
}

function placeholders(sql) {
  return (sql.match(/\?/g) || []).length;
}

test('users.updateProfileFields 把 updated_at 与 userId 一起放进参数位', async () => {
  const { calls, conn } = fakeDb();
  await usersDao.updateProfileFields(conn, { updates: ['nickname = ?', 'department = ?'], params: ['小明', '宣传部'], userId: 7 });
  const [{ sql, params }] = calls;
  assert.equal(placeholders(sql), params.length, '占位符与参数必须等长');
  assert.equal(params.at(-1), 7, '最后一个参数必须是 userId');
  assert.ok(params.at(-2) instanceof Date, '更新时戳走参数位而不是 SQL 字面量');
  assert.match(sql, /updated_at = \?/);
});

test('faces.reassignFace 返回 affectedRows 数字，调用方可以直接累加', async () => {
  const { calls, conn } = fakeDb(() => [{ affectedRows: 3 }, null]);
  const moved = await facesDao.reassignFace(conn, {
    faceId: 201, fromPersonId: 77, toPersonId: 999, orgId: 1, extra: '{"splitFromPersonId":77}',
  });
  assert.equal(moved, 3);
  const [{ sql, params }] = calls;
  assert.equal(placeholders(sql), params.length);
  assert.equal(params[0], 999, '第 1 个参数是目标人物');
  assert.equal(params[2], 201, '第 3 个参数是人脸 id');
});

test('upload.insertPhotoFull 的占位符与参数一一对应（UUID 与 NULL 不占位）', async () => {
  const { calls, conn } = fakeDb(() => [{ insertId: 55 }, null]);
  await uploadDao.insertPhotoFull(conn, {
    projectId: 9, timelineSectionId: null, relPath: '/uploads/a.jpg', thumbRel: '/uploads/a_thumb.jpg',
    playbackRel: null, title: '标题', description: '', tags: ['活动'], aiStatus: 'pending', type: 'normal',
    photographerId: 7, orgId: 2, unitId: 1, originalFilename: '原图.jpg',
  });
  const [{ sql, params }] = calls;
  assert.equal(placeholders(sql), params.length);
  assert.match(sql, /UUID\(\)/);
  assert.equal(params.at(-1), '原图.jpg');
  assert.equal(params[7], '["活动"]', 'tags 必须序列化成 JSON');
});

test('projects.updateProjectMeta 只更新元数据列并带 updated_at', async () => {
  const { calls, conn } = fakeDb();
  await projectsDao.updateProjectMeta(conn, { id: 12, name: '新名字', description: '', eventDate: '2026-11-20', metaJson: '{}', tagsJson: null });
  const [{ sql, params }] = calls;
  assert.equal(placeholders(sql), params.length);
  assert.match(sql, /updated_at = NOW\(\)/);
  assert.equal(params.at(-1), 12);
});

test('share_links.insertShareItems 空数组不发查询', async () => {
  const { calls, db } = fakeDb();
  await shareDao.insertShareItems(db, []);
  assert.equal(calls.length, 0);
});

test('video.completeRenderJob 带上 outputPath 且限制状态机入口', async () => {
  const { calls, conn } = fakeDb(() => [{ affectedRows: 1 }, null]);
  const done = await videoDao.completeRenderJob(conn, { jobId: 5, status: 'completed', stage: '导出完成', outputPath: 'out/5.mp4' });
  assert.equal(done, 1);
  const [{ sql, params }] = calls;
  assert.equal(placeholders(sql), params.length);
  assert.match(sql, /status IN \('running','queued'\)/);
  assert.equal(params.at(-1), 5);
});

test('folder_shares.revokeFolderShare 同时撤销内部分享与公开链接', async () => {
  const { calls, conn } = fakeDb();
  await folderSharesDao.revokeFolderShare(conn, 31);
  assert.equal(calls.length, 3, 'folder_shares / internal_shares / share_links 三条都要撤');
  for (const call of calls) {
    assert.equal(placeholders(call.sql), call.params.length);
    assert.deepEqual(call.params, [31]);
  }
});

// ---- 第二批：列表/分页/降级路径 ----

const wechatMonitorDao = require('../lib/queries/wechat_monitor');
const aiNewsDao = require('../lib/queries/ai_news');
const workspacesDao = require('../lib/queries/workspaces');
const albumDesktopDao = require('../lib/queries/album_desktop');
const externalImportsDao = require('../lib/queries/external_imports');
const internalSharesDao = require('../lib/queries/internal_shares');
const organizationsDao = require('../lib/queries/organizations');

test('projects.listProjectsPage 的计数与分页共用筛选和权限范围', async () => {
  const rows = [{ id: 1 }];
  const { calls, db } = fakeDb(sql => [/^SELECT COUNT/.test(sql) ? [{ total: '60' }] : rows, null]);
  const page = await projectsDao.listProjectsPage(db, {
    orgId: 2, workspace: { enabled: true, unitId: 3, userId: 7, collegeAdmin: false, ownPhotosOnly: true },
    keyword: '活动', dateFrom: '2026-11-01', dateTo: '2026-11-30',
    sortKey: 'eventDate', ascending: true, pageSize: 24, offset: 48,
  });
  assert.deepEqual(page, { rows, total: 60 });
  assert.equal(calls.length, 2);
  const [count, list] = calls;
  assert.match(count.sql, /^SELECT COUNT\(\*\)/);
  assert.match(count.sql, /p\.organization_id = \? AND p\.unit_id = \? AND \(p\.restricted_to_user_id IS NULL OR p\.restricted_to_user_id = \?\)/);
  assert.match(count.sql, /COALESCE\(p\.event_date, DATE\(p\.created_at\)\) >= \?/);
  assert.match(count.sql, /< DATE_ADD\(\?, INTERVAL 1 DAY\)/);
  const where = count.sql.split(' WHERE ')[1];
  assert.ok(list.sql.includes(' WHERE ' + where + ' ORDER BY '), '计数和列表必须共用范围');
  assert.doesNotMatch(list.sql, /p\.photo_ids (?:AS photoIds|LIKE)/, '仅看本人上传时不能返回或搜索整册照片 ID');
  assert.match(list.sql, /ORDER BY p\.event_date ASC, p\.created_at DESC, p\.id DESC LIMIT \? OFFSET \?$/);
  const scope = [...Array(5).fill('%活动%'), '2026-11-01', '2026-11-30', 2, 3, 7];
  assert.deepEqual(count.params, scope);
  assert.deepEqual(list.params, [...scope, 24, 48], '业务参数 → pageSize → offset');
  for (const { sql, params } of calls) assert.equal(placeholders(sql), params.length);
});

test('photos.listGalleryPhotos 缺列或缺表时只降级可选分析字段，保留权限及游标', async () => {
  const options = {
    orgId: 2, workspace: { enabled: true, unitId: 4, userId: 7, collegeAdmin: false, ownPhotosOnly: true },
    album: { unit_id: 3 }, projectId: 9, type: 'normal', paged: true, cursor: 120, limit: 24, includeVideoAnalysis: true,
  };
  for (const code of ['ER_BAD_FIELD_ERROR', 'ER_NO_SUCH_TABLE']) {
    const { calls, db } = fakeDb(sql => {
      if (sql.includes('p.ai_score')) throw Object.assign(new Error('旧库缺少分析字段或表'), { code });
      return [[{ id: 119 }], null];
    });
    assert.deepEqual(await photosDao.listGalleryPhotos(db, options), [{ id: 119 }]);
    assert.equal(calls.length, 2, '主查询失败后只重试一次');
    const [primary, degraded] = calls;
    assert.match(primary.sql, /p\.ai_score AS aiScore/);
    assert.match(primary.sql, /p\.ai_quality AS aiQuality/);
    assert.match(primary.sql, /JOIN photo_video_semantics pvs/);
    assert.match(primary.sql, /pvs\.analysis_json AS videoAnalysis/);
    assert.doesNotMatch(degraded.sql, /\b(?:ai_score|ai_quality|photo_video_semantics|videoAnalysis)\b/);
    for (const { sql, params } of calls) {
      assert.match(sql, /WHERE p\.organization_id <=> \? AND p\.unit_id <=> \?/);
      assert.match(sql, /NOT EXISTS \(\s*SELECT 1 FROM projects restricted\s+WHERE restricted\.id = p\.project_id\s+AND restricted\.restricted_to_user_id IS NOT NULL\s+AND restricted\.restricted_to_user_id <> \?\)/);
      assert.match(sql, /AND p\.type = \? AND p\.project_id = \? AND p\.id < \? AND p\.photographer_id = \?/);
      assert.match(sql, /ORDER BY p\.id DESC LIMIT \?$/);
      assert.deepEqual(params, [2, 3, 7, 'normal', 9, 120, 7, 25]);
      assert.equal(placeholders(sql), params.length);
    }
  }
});

test('photos.listGalleryPhotos 遇到死锁原样抛出且不降级', async () => {
  const deadlock = Object.assign(new Error('deadlock'), { code: 'ER_LOCK_DEADLOCK' });
  const { calls, db } = fakeDb(() => { throw deadlock; });
  await assert.rejects(() => photosDao.listGalleryPhotos(db, {
    orgId: 2, workspace: { enabled: false }, limit: 10,
  }), error => error === deadlock);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, [2, 10]);
});

test('wechat_monitor.listArticles 把协议版本放在参数最前、offset 最后', async () => {
  const { calls, db } = fakeDb(() => [[], null]);
  await wechatMonitorDao.listArticles(db, { scopeKey: 'scope-1', protocolVersion: 3, offset: 30 });
  const [{ sql, params }] = calls;
  assert.equal(placeholders(sql), params.length);
  assert.deepEqual(params, [3, 'scope-1', 30]);
});

test('ai_news.requeueJob 只接纳失败任务的当前重试版本', async () => {
  const { calls, db } = fakeDb((_sql, params) => [{ affectedRows: params[1] === 3 ? 1 : 0 }, null]);
  assert.equal(await aiNewsDao.requeueJob(db, 42, 3), 1);
  assert.equal(await aiNewsDao.requeueJob(db, 42, 2), 0);
  assert.deepEqual(calls.map(call => call.params), [['pending', 3, 42], ['pending', 2, 42]]);
  for (const { sql, params } of calls) {
    assert.equal(placeholders(sql), params.length);
    assert.match(sql, /SET status = \?, error = NULL, started_at = NULL, finished_at = NULL/);
    assert.match(sql, /retry_count = retry_count \+ 1/);
    assert.match(sql, /WHERE status = 'failed' AND failure_code IS NULL AND retry_count = \? AND id = \?/);
    assert.doesNotMatch(sql, /tokens_used|cost_estimate/);
  }
});

test('workspaces.listUnitMembers 不把管理员标记塞进 SQL 参数', async () => {
  const { calls, db } = fakeDb(() => [[{ id: 7, role: 'manager' }], null]);
  await workspacesDao.listUnitMembers(db, { unitId: 1, orgId: 2 });
  const [{ sql, params }] = calls;
  assert.equal(placeholders(sql), params.length);
  assert.deepEqual(params, [1, 2]);
});

test('album_desktop.lockSnapshot 两条查询都带 FOR UPDATE', async () => {
  const { calls, conn } = fakeDb(() => [[], null]);
  await albumDesktopDao.lockSnapshot(conn, { orgId: 2, unitKey: 1, userId: 7 });
  assert.equal(calls.length, 2);
  for (const call of calls) assert.match(call.sql, /FOR UPDATE/);
});

test('external_imports.listAttributedSources 按业务范围限制转存来源', async () => {
  const rows = [{ id: 21, photo_count: 2 }];
  const { calls, db } = fakeDb(() => [rows, null]);
  for (const ownPhotosOnly of [true, false]) {
    assert.deepEqual(await externalImportsDao.listAttributedSources(db, { projectId: 9, ownPhotosOnly, userId: 7 }), rows);
  }
  assert.equal(calls.length, 2);
  const [own, all] = calls;
  assert.match(own.sql, /j\.project_id = \? AND j\.requested_by = \?/, '受限用户只能看到自己的转存来源');
  assert.deepEqual(own.params, [9, 7]);
  assert.doesNotMatch(all.sql, /j\.requested_by/);
  assert.deepEqual(all.params, [9]);
  for (const { sql, params } of calls) {
    assert.match(sql, /i\.status IN \('done','skipped'\) AND i\.error_code IS NULL/);
    assert.match(sql, /ph\.project_id = j\.project_id/);
    assert.match(sql, /WHERE j\.project_id = \?.* AND j\.attribution_visible = 1/);
    assert.equal(placeholders(sql), params.length);
  }
});

test('internal share details look up by id and college, leaving sender/recipient checks to the route', async () => {
  const expected = { id: 14, target_unit_id: 5, source_unit_id: 3 };
  const { calls, db } = fakeDb(() => [[expected]]);
  assert.deepEqual(await internalSharesDao.findShareInOrganization(db, { shareId: 14, orgId: 2 }), expected);
  assert.equal(placeholders(calls[0].sql), 2);
  assert.deepEqual(calls[0].params, [14, 2]);
});

test('internal share page uses the same copy and photo-owner scope for count and rows', async () => {
  const { calls, db } = fakeDb((sql) => [/^SELECT COUNT/.test(sql) ? [{ total: '2' }] : [{ id: 21 }]]);
  const page = await internalSharesDao.listSharePhotoPage(db, { orgId: 2, unitId: 5, userId: 7, ownPhotosOnly: true }, {
    source: { kind: 'copy', projectId: 6 }, limit: 1, offset: 1,
  });
  assert.deepEqual(page, { total: 2, photos: [{ id: 21 }] });
  assert.deepEqual(calls.map(call => call.params), [[6, 2, 5, 7], [6, 2, 5, 7, 1, 1]]);
  for (const { sql, params } of calls) {
    assert.equal(placeholders(sql), params.length);
    assert.match(sql, /ph\.unit_id = \? AND ph\.photographer_id = \?/);
  }
});

test('share and copy job inserts return IDs without a driver result packet', async () => {
  const { conn } = fakeDb(() => [{ insertId: 24, affectedRows: 1 }]);
  const options = { shareId: 12, orgId: 2, unitId: 3, targetUnitId: 4, requestedBy: 7 };
  assert.equal(await internalSharesDao.insertShare(conn, options), 24);
  assert.equal(await internalSharesDao.insertSystemCopyJob(conn, options), 24);
  assert.equal(await internalSharesDao.insertCopyJob(conn, options), 24);
});

test('organization catalog preserves legacy columns and keeps slug search in the same college', async () => {
  const { calls, db } = fakeDb((sql) => {
    if (sql.includes('information_schema.tables')) return [[{ cnt: 1 }]];
    if (sql.includes('information_schema.COLUMNS')) return [[{ COLUMN_NAME: 'slug' }]];
    return [[{ id: 2, name: 'College', slug: 'campus' }]];
  });
  assert.deepEqual(await organizationsDao.listOrganizationsForMember(db, {
    organizationId: 2, query: 'campus', limit: 50,
  }), [{ id: 2, name: 'College', slug: 'campus', is_public: true, description: null }]);
  assert.match(calls[2].sql, /WHERE id = \? AND \(name LIKE \? OR slug LIKE \?\)/);
  assert.deepEqual(calls[2].params, [2, '%campus%', '%campus%', 50]);
});
