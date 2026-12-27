const { test } = require('node:test');
const assert = require('node:assert/strict');

// Keep application configuration, the pool and object storage out of this process.
for (const path of ['../db', '../lib/cos_storage']) {
  const filename = require.resolve(path);
  require.cache[filename] = { id: filename, filename, loaded: true, exports: {} };
}

const activities = require('../lib/activity_assets');
const { pendingCounts } = require('../lib/queries/activity_web');
const { albumContext, evidenceRecord } = require('../lib/activity_web_context');
const { groupRevision } = require('../lib/activity_web_group');

const eventId = 2, projectId = 1, eventDate = '2026-06-01', name = '云帆';
const target = { eventId, projectId, name, eventDate, sectionId: null, sectionName: null };
const pair = [77, 88];
const photos = pair.map(id => ({ id, sectionId: null, thumbUrl: 'thumb-' + id, day: eventDate, photoVersion: 3 }));
const groupReason = '疑似同场，合影中多人及站位相符';
const sceneReason = '疑似同场，配图与本册多张照片场景相似';

async function fixture(ids = pair) {
  const ctx = {
    scope: '10:20', web: { organization: '海岚大学', groupFaces: true },
    workspace: { enabled: true, userId: 7, orgId: 10, unitId: 20, role: 'manager' },
  };
  const grants = [{ college_wide: 1, can_manage: 1 }];
  const faces = Array.from({ length: ids.length === 1 ? 7 : 5 }, (_, i) => ({
    id: 92001 + i, photo_id: pair[0], status: 'confirmed', updated_at: 1700000000,
    activity_media_version: 3, peer_version: 3,
  }));
  const reads = { grants: 0, revisions: 0, samples: 0 };
  const reviews = [];
  const db = { async query(sql, params) {
    if (sql.includes('AS bindingCount')) return [[{ id: projectId, name, eventId, eventName: name,
      eventDate, sectionId: null, detached: 0, bindingCount: 1 }]];
    if (sql.includes('AS albumDate FROM projects')) return [[{ id: projectId, name, albumDate: eventDate }]];
    if (sql.includes('LEFT JOIN activity_web_polls')) return [[target]];
    if (sql.includes('JOIN activity_web_candidates w ON w.project_id')) return [rows];
    if (sql.includes('WITH numbered AS')) {
      reads.samples++;
      return [photos];
    }
    if (sql.includes('FROM face_search_grants')) {
      reads.grants++;
      assert.deepEqual(params, [10, 7]);
      return [grants];
    }
    if (sql.includes('JOIN photo_faces')) {
      reads.revisions++;
      assert.deepEqual(params, [...ids, projectId, 10, 20]);
      return [faces];
    }
    if (sql.includes('FROM activity_assets a') || sql.includes('FROM wechat_monitor_articles')) return [[]];
    if (sql.startsWith('INSERT INTO activity_assets')) return [{ insertId: 13 }];
    if (sql.startsWith('INSERT INTO activity_web_reviews')) {
      reviews.push(params);
      return [{}];
    }
    if (sql.startsWith('INSERT INTO activity_history')) return [{ insertId: 14 }];
    assert.fail('Unexpected query: ' + sql);
  } };

  const revision = await groupRevision(db, { ...target, scope: ctx.scope }, ids);
  assert.match(revision, /^[a-f0-9]{64}$/);
  function checkReads(grants, revisions) {
    assert.deepEqual(reads, { grants, revisions, samples: 1 });
    reads.grants = reads.revisions = reads.samples = 0;
  }
  reads.revisions = 0;
  const context = albumContext(photos);
  const { refs, ...metadata } = evidenceRecord(context, [], ids.map(id => context.byId.get(id).ref), revision);
  function report(key, evidence, token = revision) {
    return { eventId, projectId, reportKey: key.repeat(64), url: 'https://news.example.org/' + key,
      title: '海岚大学访企拓岗纪实', publishedAt: '2026-06-02', evidence, plainText: evidence + '。',
      partial: 0, completeText: 1, imageCount: 1, photoRefs: JSON.stringify(refs),
      photoMetadata: JSON.stringify({ ...metadata, groupRevision: token }) };
  }
  // Only the second quote names the school. A stale third report shares the
  // same pair but must never inherit the first report's successful comparison.
  const dependent = report('a', '2026年6月1日，师生代表走访云帆科技');
  const independent = report('b', '2026年6月1日，海岚大学师生走访云帆科技');
  const rows = [dependent, independent, report('c', dependent.evidence, 'd'.repeat(64))];
  return { db, ctx, grants, faces, checkReads, reviews, dependent, independent };
}

async function checkVisibility(f, verified, grants, revisions) {
  const { db, ctx, dependent, independent, checkReads } = f;
  const expected = verified ? [dependent, independent] : [independent];
  const result = await activities.candidates(db, ctx, eventId);
  // Allow only public report fields, including the review key. No private
  // metadata, face identifiers or revision tokens even for face managers.
  assert.deepEqual(result, { candidates: expected.map(row => ({
    eventId, reportKey: row.reportKey, title: row.title, url: row.url, publishedAt: row.publishedAt,
    summary: row.plainText, fromWeb: true, channel: '其他', sourceLabel: '全网报道',
    reason: (verified ? groupReason : sceneReason) + '，机构名称吻合，文中日期为6月1日',
  })) });
  checkReads(grants, revisions);
  const counts = await pendingCounts(db, ctx, [{ id: eventId, canEdit: true }]);
  assert.deepEqual(counts, new Map([[eventId, expected.length]]));
  checkReads(grants, revisions);
}

test('人脸管理授权下仅展示合影依据，同一照片对只复核一次，旧摘要不能借用新证据', async () => {
  const f = await fixture();
  await checkVisibility(f, true, 1, 1);
  const reportKey = f.dependent.reportKey;
  assert.deepEqual(await activities.add(f.db, f.ctx, eventId, { reportKey, state: 'excluded' }),
    { id: 13, state: 'excluded' });
  f.checkReads(1, 1);
  assert.deepEqual(f.reviews, [[13, reportKey]]);
});

test('单张近似图在授权或人脸证据失效后不能退化为独立场景依据', async () => {
  const f = await fixture([pair[0]]);
  await checkVisibility(f, true, 1, 1);
  for (const change of [() => { f.faces[0].updated_at++; }, () => { f.grants.length = 0; }]) {
    change();
    const grants = f.grants.length;
    assert.deepEqual(await activities.candidates(f.db, f.ctx, eventId), { candidates: [] });
    f.checkReads(1, grants);
    assert.equal((await pendingCounts(f.db, f.ctx, [{ id: eventId, canEdit: true }])).size, 0);
    f.checkReads(1, grants);
    await assert.rejects(activities.add(f.db, f.ctx, eventId,
      { reportKey: f.independent.reportKey, state: 'linked' }), { code: 'ACTIVITY_CHANGED', status: 409 });
    f.checkReads(1, grants);
    assert.deepEqual(f.reviews, []);
  }
});

for (const [label, change, grantReads, revisionReads] of [
  ['关闭合影功能', f => { f.ctx.web.groupFaces = false; }, 0, 0],
  ['撤销人脸授权', f => { f.grants.length = 0; }, 1, 0],
  ['仅可查看本人照片', f => { f.ctx.workspace.ownPhotosOnly = true; }, 0, 0],
  ['人脸记录更新', f => { f.faces[0].updated_at++; }, 1, 1],
  ['撤销全部人脸证据', f => { f.faces.length = 0; }, 1, 1],
]) {
  test(label + '后拒绝旧合影候选，独立同日场景仍可复核', async () => {
    const f = await fixture();
    const { candidates } = await activities.candidates(f.db, f.ctx, eventId);
    assert.deepEqual(candidates.map(row => row.reportKey), [f.dependent.reportKey, f.independent.reportKey]);
    f.checkReads(1, 1);
    change(f);
    await assert.rejects(activities.add(f.db, f.ctx, eventId, { reportKey: candidates[0].reportKey, state: 'linked' }),
      { code: 'ACTIVITY_CHANGED', status: 409 });
    f.checkReads(grantReads, revisionReads);
    assert.deepEqual(f.reviews, []);
    await checkVisibility(f, false, grantReads, revisionReads);
    const reportKey = candidates[1].reportKey;
    assert.deepEqual(await activities.add(f.db, f.ctx, eventId, { reportKey, state: 'excluded' }),
      { id: 13, state: 'excluded' });
    f.checkReads(grantReads, revisionReads);
    assert.deepEqual(f.reviews, [[13, reportKey]]);
  });
}
