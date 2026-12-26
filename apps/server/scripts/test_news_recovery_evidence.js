const assert = require('node:assert/strict');
const { test } = require('node:test');

const dbModule = require.resolve('../db');
require.cache[dbModule] = { id: dbModule, filename: dbModule, loaded: true, exports: { pool: {} } };
const { assertNewsSourceAccess, evidenceFor } = require('../lib/news_activity_evidence');

test('six confirmed reports use one scoped metadata read and one scoped archive read', async () => {
  const workspace = { enabled: true, orgId: 10, unitId: 20, userId: 7, role: 'contributor' };
  const scope = '10:20';
  const refs = Array.from({ length: 6 }, (_, i) => ({
    eventId: 1, assetId: i + 10, url: 'https://example.invalid/report-' + i,
  }));
  const rows = refs.map((ref, i) => ({
    id: ref.assetId, eventId: ref.eventId, url: ref.url, title: '报道 ' + i, summary: '存档摘要', stale: i === 0,
  }));
  const archiveText = '合成报道原文。'.repeat(5000);
  const ids = refs.map(ref => ref.assetId);
  const reads = [];
  let visible = true;
  const db = { async query(sql, params) {
    if (sql.includes('visible ON visible.id=e.id')) {
      assert.equal(params[0], scope);
      assert.deepEqual(params.at(-1), ids);
      reads.push('reference ACL');
      return [rows];
    }
    if (sql.includes('SELECT e.id AS eventId')) {
      reads.push('event ACL');
      return [visible ? [{
        eventId: 1, eventName: '活动', eventDate: '2026-06-20', id: 2, name: '相册', bindingCount: 1, detached: 0,
      }] : []];
    }
    assert.match(sql, /e\.scope_key=\? AND e\.id=\? AND a\.state='linked'/);
    assert.match(sql, /a\.id IN \(\?\)/);
    assert.deepEqual(params, [scope, 1, ids]);
    if (sql.includes('AS archiveText')) {
      reads.push('batched archive');
      assert.match(sql, /a\.id AS assetId/);
      return [[...rows].reverse().map(row => ({
        assetId: row.id, url: row.url, archiveText: row.id === 15 ? null : archiveText,
        revisionText: row.id === 15 ? '锁定版本正文。' : '不应覆盖存档',
      }))];
    }
    reads.push('selected metadata');
    return [rows];
  } };

  await assertNewsSourceAccess(db, workspace, { activitySources: refs });
  const evidence = await evidenceFor(db, { workspace, scope }, refs, []);
  assert.deepEqual(reads, ['reference ACL', 'event ACL', 'selected metadata', 'batched archive']);
  assert.deepEqual(evidence.reports.map(report => report.assetId), ids);
  assert.equal(evidence.incomplete, false);
  assert.equal(evidence.reports[0].stale, true);
  assert.equal(evidence.reports[0].partial, true);
  assert.equal(evidence.reports[0].text.length, 20000);
  assert.equal(evidence.reports.at(-1).text, '锁定版本正文。');

  reads.length = 0;
  visible = false;
  await assert.rejects(evidenceFor(db, { workspace, scope }, refs, []), { status: 404 });
  assert.deepEqual(reads, ['event ACL']);
});

test('versioned activity evidence uses the approved fingerprint in one scoped read, including after URL edits', async () => {
  const { material } = require('../lib/activity_writing');
  const { hash } = require('../lib/wechat_monitor_content');
  const { loadActivityEvidence, assertJobActivitySources } = require('../lib/news_activity_evidence');
  const workspace = { enabled: true, orgId: 10, unitId: 20, userId: 7, role: 'manager' };
  const ctx = { workspace, scope: '10:20' };
  const urls = ['https://example.invalid/a', 'https://example.invalid/b'];
  const titles = ['报道 A', '报道 B'];
  const bodies = ['最初的 A 正文', 'B 正文'];
  const summaries = ['A 要点', 'B 要点'];
  const reads = [];
  const current = i => ({ id: i + 1, eventId: 12, url: urls[i], title: titles[i], summary: summaries[i], partial: 0,
    archiveText: bodies[i], archiveDigest: hash(bodies[i]), revisionDigest: null, state: 'linked',
    channel: '其他', stale: false, eventName: '同一活动', eventDate: '2026-12-01' });
  const db = { async query(sql, params) {
    if (sql.includes('visible ON visible.id=e.id')) {
      reads.push('scope/version');
      assert.match(sql, /SHA2\(c\.plain_text,256\) AS archiveDigest/);
      assert.deepEqual(params.at(-1), [1, 2]);
      return [[current(0), current(1)]];
    }
    if (sql.includes('AS bindingCount')) {
      return [[{ eventId: 12, eventName: '同一活动', eventDate: '2026-12-01', id: 71, name: '相册', bindingCount: 1 }]];
    }
    if (sql.includes('AS assetId')) return [[{ assetId: 1, archiveText: bodies[0] }, { assetId: 2, archiveText: bodies[1] }]];
    if (sql.includes('AND a.id=?')) return [[current(params.at(-1) - 1)]];
    if (sql.includes('ORDER BY a.published_at')) return [[current(0), current(1)]];
    throw Error(sql);
  }, async beginTransaction() {}, async commit() {}, async rollback() {}, release() {} };
  const pool = { getConnection: async () => db };
  const all = await material(db, ctx, 12, { sources: '1', versioned: '1', attribute: '1' });
  const single = await material(db, ctx, 12, { assetId: '1', versioned: '1' });
  assert.equal(all.sources[0].version, single.version);
  assert.match(all.text.slice(all.sources[0].start, all.sources[0].end), /A 要点/);
  assert.doesNotMatch(all.text.slice(all.sources[0].start, all.sources[0].end), /B 要点/);
  assert.match(all.text.slice(all.sources[1].start, all.sources[1].end), /B 要点/);
  const refs = all.sources.map(({ id, url, version }) => ({ eventId: 12, assetId: id, url, version }));
  const form = { sourceMaterial: bodies.join('\n'), activitySources: refs };
  await assertNewsSourceAccess(db, workspace, { activitySources: refs });
  assert.deepEqual(reads, ['scope/version']);
  const fact = () => loadActivityEvidence(pool, { workspace }, form, []);
  assert.deepEqual((await fact()).reports.map(report => report.text), bodies);
  bodies[0] = '更新后的 A 正文';
  await assert.rejects(assertNewsSourceAccess(db, workspace, { activitySources: refs }), { code: 'ACTIVITY_SOURCE_UNAVAILABLE' });
  assert.deepEqual(await fact(), { status: 'source_changed', reports: [] });
  const newsSourceScope = { activitySources: refs, photoIds: [], albumIds: [], faceSearch: false };
  await assert.rejects(assertJobActivitySources(db, { organization_id: 10, unit_id: 20 },
    { purpose: 'wechat-revision', newsSourceScope }, workspace), { code: 'ACTIVITY_SOURCE_UNAVAILABLE' });
  form.activitySources = [refs[1]];
  const unchecked = db.query;
  db.query = (sql, params) => sql.includes('visible ON visible.id=e.id')
    ? Promise.resolve([[current(1)]]) : unchecked(sql, params);
  assert.deepEqual((await fact()).reports.map(report => report.text), ['B 正文']);
});

test('revision checks excerpts before enqueue and checks the saved references before reading a result', async () => {
  const { registerWechatLayoutRoutes } = require('../routes/wechat_layout');
  const { sourceVersion } = require('../lib/activity_writing');
  const { hash } = require('../lib/wechat_monitor_content');
  const workspace = { enabled: true, orgId: 10, unitId: 20, userId: 7, role: 'manager' };
  const event = { id: 12, name: '活动', date: null };
  const row = { id: 1, eventId: 12, eventName: event.name, eventDate: null,
    url: 'https://example.invalid/a', title: '原报道', archiveDigest: hash('旧正文') };
  const ref = { eventId: 12, assetId: 1, url: row.url, version: sourceVersion(event, row, row.archiveDigest, null) };
  let options, enqueued = 0, resultReads = 0, withdrawn = false, checks = 0;
  const db = { async query(sql, params) {
    if (sql.includes('visible ON visible.id=e.id')) {
      checks++;
      return [withdrawn ? [] : [{ ...row, revisionDigest: null }]];
    }
    if (sql.includes('SELECT j.id,j.status')) {
      assert.doesNotMatch(sql, /ai_results/);
      return [[{ id: 8, status: 'succeeded', newsSourceScope: options.newsSourceScope }]];
    }
    if (sql.startsWith('SELECT extra')) { resultReads++; return [[{ extra: '{"title":"改稿结果"}' }]]; }
    if (sql.startsWith('SELECT')) return [[]];
    if (sql.includes('INSERT INTO ai_jobs')) {
      options = params.map(value => { try { return JSON.parse(value); } catch { return null; } })
        .find(value => value?.purpose === 'wechat-revision');
      assert.ok(options);
    }
    return [{ insertId: 8 }];
  }, async beginTransaction() {}, async commit() {}, async rollback() {}, release() {} };
  const post = new Map(), get = new Map();
  const router = { post: (path, _, handler) => post.set(path, handler), get: (path, _, handler) => get.set(path, handler) };
  registerWechatLayoutRoutes(router, {
    pool: { query: db.query, getConnection: async () => db }, requirePermission: () => () => {},
    resolveWorkspace: async () => workspace, enqueueJob: async () => { enqueued++; },
    checkAndReserveQuota: async () => {}, sendWorkspaceError: () => false,
    hydratePhotoContext: async () => ({ photoContext: null, selectedPhotos: [] }),
  });
  const id = 'fixture-revision-key';
  const req = { user: {id: 7, organization_id: 10}, params: { clientRequestId: id }, body: {
    clientRequestId: id, source: { title: '旧稿', blocks: [{ uid: 'b-1', type: 'paragraph', text: '稿件原文' }] },
    instruction: '润色正文', form: { sourceMaterial: '旧正文', activitySources: [ref] },
  } };
  const reply = async handler => {
    let status = 200, body;
    const res = { status(code) { status = code; return this; }, set() {}, json(value) { body = value; return this; } };
    await handler(req, res);
    return { status, body };
  };
  assert.equal((await reply(post.get('/revision'))).status, 202);
  assert.deepEqual(options.newsSourceScope.activitySources, [ref]);
  assert.deepEqual((await reply(get.get('/revision/:clientRequestId'))).body.result, { title: '改稿结果' });
  row.archiveDigest = hash('存档新版');
  assert.equal((await reply(get.get('/revision/:clientRequestId'))).body.errorCode, 'ACTIVITY_SOURCE_UNAVAILABLE');
  assert.equal(resultReads, 1);
  withdrawn = true;
  assert.equal((await reply(post.get('/revision'))).status, 409);
  assert.equal(enqueued, 1);
  assert.equal(checks, 4);
});
