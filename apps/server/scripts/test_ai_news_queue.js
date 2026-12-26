const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
process.env.AI_TEXT_ALLOW_MOCK = '1';

function mock(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

let fixture;
const query = (...args) => fixture.query(...args);
mock('../db', { pool: { query, getConnection: async () => ({
  query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {},
}) } });
mock('../lib/channel_templates', { ...require('../lib/channel_templates'), getTemplateByKey: async () => ({}) });
mock('../lib/ai_quota', { checkAndReserveQuota: async () => {} });
mock('../lib/ai_job_worker', {
  getOrgIdForUser: async () => null,
  enqueueJob: async id => fixture.claim(id),
});
mock('../lib/news_preview_renderer', {});
mock('../lib/news_activity_evidence', {
  ...require('../lib/news_activity_evidence'),
  loadActivityEvidence: async () => { fixture.evidenceReads++; return null; },
});
mock('../lib/workspace_access', {
  ...require('../lib/workspace_access'),
  resolveWorkspace: async req => req.workspace,
});
const router = require('../routes/ai_news');
const { requirePhotosAccess, requireProjectAccess } = require('../lib/workspace_access');
const { assertNewsSourceAccess } = require('../lib/news_activity_evidence');

function setup(t) {
  const db = new DatabaseSync(':memory:');
  db.function('NOW', () => new Date().toISOString());
  db.function('CHAR_LENGTH', value => value?.length ?? null);
  db.function('SUBSTRING_INDEX', (value, separator, count) => {
    assert.equal(count, -1);
    return value == null ? null : value.split(separator).at(-1);
  });
  db.function('JSON_CONTAINS_PATH', (document, mode, path) =>
    Number(Boolean(document) && Object.hasOwn(JSON.parse(document), path.slice(2))));
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE users (id INTEGER, role TEXT);
    CREATE TABLE role_permissions (role TEXT, permission TEXT);
    INSERT INTO users VALUES (7, 'editor'), (8, 'editor');
    INSERT INTO role_permissions VALUES ('editor', 'ai.generate');
    CREATE TABLE ai_job_batches (id INTEGER, user_id INTEGER, unit_id INTEGER, status TEXT);
    INSERT INTO ai_job_batches VALUES (1, 7, 20, 'running'), (2, 7, 20, 'succeeded'), (3, 7, 20, 'pending');
    CREATE TABLE ai_jobs (id INTEGER, batch_id INTEGER, user_id INTEGER, channel_key TEXT, status TEXT,
      error TEXT, started_at TEXT, finished_at TEXT);
    INSERT INTO ai_jobs VALUES
      (11, 1, 7, 'press_release', 'succeeded', NULL, NULL, NULL),
      (12, 1, 7, 'wechat_article', 'pending', NULL, NULL, NULL),
      (13, 1, 7, 'weibo', 'failed', 'previous error', 'old start', 'old finish'),
      (21, 2, 7, 'wechat_article', 'succeeded', NULL, NULL, NULL),
      (31, NULL, 7, NULL, 'succeeded', NULL, NULL, NULL);
    ALTER TABLE ai_job_batches ADD COLUMN organization_id INTEGER NOT NULL DEFAULT 10;
    ALTER TABLE ai_jobs ADD COLUMN organization_id INTEGER NOT NULL DEFAULT 10;
    ALTER TABLE ai_jobs ADD COLUMN unit_id INTEGER NOT NULL DEFAULT 20;
    ALTER TABLE ai_jobs ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE ai_job_batches ADD COLUMN created_at TEXT DEFAULT 'batch time';
    ALTER TABLE ai_job_batches ADD COLUMN finished_at TEXT;
    ALTER TABLE ai_job_batches ADD COLUMN project_id INTEGER;
    ALTER TABLE ai_job_batches ADD COLUMN form_snapshot TEXT;
    ALTER TABLE ai_job_batches ADD COLUMN selected_photo_ids TEXT;
    ALTER TABLE ai_jobs ADD COLUMN created_at TEXT DEFAULT 'job time';
    ALTER TABLE ai_jobs ADD COLUMN options TEXT;
    ALTER TABLE ai_jobs ADD COLUMN prompt_text TEXT;
    ALTER TABLE ai_jobs ADD COLUMN project_id INTEGER;
    ALTER TABLE ai_jobs ADD COLUMN failure_code TEXT;
    ALTER TABLE ai_jobs ADD COLUMN dispatch_started_at TEXT;
    CREATE TABLE org_presets (org_id INTEGER, is_default INTEGER, forbidden_words TEXT);
    CREATE TABLE projects (id INTEGER, unit_id INTEGER, restricted_to_user_id INTEGER, organization_id INTEGER DEFAULT 10, admin_id INTEGER);
    CREATE TABLE photos (id INTEGER, project_id INTEGER, organization_id INTEGER, photographer_id INTEGER, unit_id INTEGER,
      url TEXT, playback_url TEXT, type TEXT, ocr_text TEXT);
    INSERT INTO photos VALUES (42, NULL, 10, 7, 20, 'allowed.jpg', NULL, 'image', NULL);
    CREATE TABLE ai_results (id INTEGER PRIMARY KEY, job_id INTEGER, title TEXT, markdown TEXT, placeholders TEXT, extra TEXT);
    INSERT INTO ai_results VALUES
      (1, 11, '旧新闻稿', '旧稿。', NULL, NULL),
      (2, 21, '单渠道稿件', '单渠道正文。', NULL, NULL),
      (3, 11, '最新新闻稿', '新闻正文。', '[{"id":45}]', '{"source":"fixture"}'),
      (4, 13, '上次的微博稿', '微博正文。', NULL, NULL),
      (5, 31, '旧的独立稿件', '旧稿。', NULL, NULL),
      (6, 31, '独立稿件', '独立稿件正文。', '[{"id":46}]', NULL);
    ALTER TABLE ai_results ADD COLUMN subtitle TEXT;
    ALTER TABLE ai_results ADD COLUMN html TEXT;
    UPDATE ai_job_batches SET form_snapshot='{"sourceMaterial":"恢复材料","referenceSelectionStatus":"none"}',
      selected_photo_ids='[42]' WHERE id=2;
  `);
  db.prepare('UPDATE ai_jobs SET prompt_text=? WHERE id=21').run(
    '旧稿材料\n<<<SRC photo_context>>>\n' + JSON.stringify({ version: 1, photos: [{ id: 42, projectId: null }], albums: [] })
    + '\n<<<END photo_context>>>',
  );
  const resultReads = [];
  const enqueued = [];
  fixture = {
    db, resultReads, enqueued,
    sqlReads: [],
    evidenceReads: 0,
    job: id => db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(id),
    claim(id) {
      enqueued.push(id);
      db.prepare("UPDATE ai_jobs SET status = 'running', started_at = 'new start' WHERE id = ?").run(id);
    },
    async query(sql, values = []) {
      const params = values.flat();
      fixture.sqlReads.push(sql);
      if (sql.includes('FROM ai_results')) resultReads.push(params);
      const expandedSql = sql.replaceAll('<=>', 'IS').replace('IN (?)', () => {
        const ids = values.find(Array.isArray);
        return ids ? `IN (${ids.map(() => '?').join(', ')})` : 'IN (?)';
      });
      const statement = db.prepare(expandedSql);
      if (/^UPDATE\b/.test(sql)) return [{ affectedRows: statement.run(...params).changes }];
      const rows = statement.all(...params);
      if (sql.startsWith('SELECT * FROM ai_jobs WHERE id =')) await fixture.afterJobRead?.();
      return [rows];
    },
  };
  return fixture;
}

async function request(method, path, params, { userId = 7, role = 'contributor', unitId = 20, orgId = 10, query = {}, body, ownPhotosOnly = false } = {}) {
  const layer = router.stack.find(item => item.route?.path === path && item.route.methods[method]);
  const req = { params, query, body, user: { id: userId }, workspace: { enabled: true, orgId, unitId, role, userId, ownPhotosOnly } };
  const res = { statusCode: 200, set() {}, setHeader() {}, status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; } };
  const run = index => layer.route.stack[index].handle(req, res, () => run(index + 1));
  await run(0);
  return res;
}

const poll = (batchId, options) => request('get', '/batches/:batchId', { batchId }, options);
const retry = (jobId, options) => request('post', '/jobs/:jobId/retry', { jobId }, options);

test('batch polling reads latest channel results together and preserves missing and previous drafts', async t => {
  const { resultReads } = setup(t);
  const multi = await poll('1');
  assert.equal(multi.statusCode, 200);
  assert.equal(multi.body.status, 'running');
  assert.deepEqual(multi.body.jobs.map(job => [job.channelKey, job.status, job.result?.title ?? null]), [
    ['press_release', 'succeeded', '最新新闻稿'],
    ['wechat_article', 'pending', null],
    ['weibo', 'failed', '上次的微博稿'],
  ]);
  const [done, pending, failed] = multi.body.jobs;
  assert.deepEqual(done.result.photos, [{ id: 45 }]);
  assert.deepEqual(done.result.extra, { source: 'fixture' });
  assert.equal(done.result.factCheck.reviewRequired, true);
  assert.equal(pending.result, null);
  assert.equal(failed.result.factCheck, null);
  assert.deepEqual(resultReads, [[11, 12, 13]]);

  const single = await poll('2');
  assert.equal(single.statusCode, 200);
  assert.equal(single.body.jobs[0].result.title, '单渠道稿件');
  const empty = await poll('3');
  assert.equal(empty.statusCode, 200);
  assert.deepEqual(empty.body.jobs, []);
  assert.deepEqual(resultReads, [[11, 12, 13], [21]]);
});

test('three unchanged progress polls read only scope and status metadata', async t => {
  const queue = setup(t);
  queue.db.exec(`UPDATE ai_job_batches SET form_snapshot='{"newsSourceScope":{"photoIds":[],"albumIds":[]}}' WHERE id=1`);
  let legacy;
  for (let i = 0; i < 3; i++) {
    legacy = await poll('1');
    assert.equal(legacy.statusCode, 200);
  }
  assert.equal(queue.sqlReads.length, 24);
  assert.equal(queue.evidenceReads, 3);
  assert.deepEqual(queue.resultReads, [[11, 12, 13], [11, 12, 13], [11, 12, 13]]);

  queue.sqlReads.length = queue.resultReads.length = queue.evidenceReads = 0;
  for (let i = 0; i < 3; i++) {
    const progress = await poll('1', { query: { progress: '1', received: '11' } });
    assert.equal(progress.statusCode, 200);
    assert.deepEqual(progress.body, { ...legacy.body, jobs: legacy.body.jobs.map(job => ({ ...job, result: null })) });
  }
  assert.equal(queue.sqlReads.length, 12);
  assert.equal(queue.evidenceReads, 0);
  assert.deepEqual(queue.resultReads, []);
  for (const sql of queue.sqlReads) {
    assert.doesNotMatch(sql, /SELECT \*|form_snapshot|selected_photo_ids|prompt_text|options|org_presets|ai_results/);
  }
});

test('progress delivers only new successful drafts and recovery ignores acknowledgements', async t => {
  const queue = setup(t);
  const initial = await poll('1', { query: { progress: '1', received: '21, 13, bad' } });
  assert.equal(initial.statusCode, 200);
  assert.deepEqual(queue.resultReads, [[11]]);
  assert.equal(initial.body.jobs[0].result.title, '最新新闻稿');
  assert.equal(initial.body.jobs[0].result.factCheck.reviewRequired, true);
  assert.equal(initial.body.jobs[1].result, null);
  assert.equal(initial.body.jobs[2].result, null);

  queue.db.exec(`UPDATE ai_jobs SET status='succeeded' WHERE id=12;
    INSERT INTO ai_results (job_id, title, markdown) VALUES (12, '新完成稿件', '新正文。')`);
  const advanced = await poll('1', { query: { progress: '1', received: '11,11,21' } });
  assert.equal(advanced.body.status, 'partial');
  assert.deepEqual(queue.resultReads, [[11], [12]]);
  assert.deepEqual(advanced.body.jobs.map(job => job.result?.title ?? null), [null, '新完成稿件', null]);

  const recovered = await poll('2', { query: { recover: '1', progress: '1', received: '21' } });
  assert.equal(recovered.statusCode, 200);
  assert.equal(recovered.body.jobs[0].result.title, '单渠道稿件');
  assert.deepEqual(recovered.body.recovery.selectedPhotoIds, [42]);
  assert.equal(recovered.body.recovery.form.sourceMaterial, '恢复材料');
});

test('progress acknowledgements cannot bypass owner, organization or child job scope checks', async t => {
  const queue = setup(t);
  const query = { progress: '1', received: '11,12,13' };
  for (const scope of [{ userId: 8 }, { orgId: 12 }, { unitId: 30 }]) {
    assert.equal((await poll('1', { ...scope, query })).statusCode, 404);
  }
  queue.db.exec('UPDATE ai_jobs SET unit_id = 30 WHERE id = 11');
  assert.equal((await poll('1', { query })).statusCode, 404);
  assert.deepEqual(queue.resultReads, []);
  assert.equal(queue.evidenceReads, 0);
});

test('summary skips manuscripts and acknowledged verification batch-checks all eight albums', async t => {
  const queue = setup(t);
  const { db, sqlReads } = queue;
  const manuscript = '应用离线模拟稿件。'.repeat(6400);
  const sourceMaterial = '活动现场可核对事实。'.repeat(4800);
  const albumIds = Array.from({ length: 8 }, (_, i) => i + 101);
  for (const id of albumIds) db.prepare('INSERT INTO projects (id, unit_id) VALUES (?, 20)').run(id);
  db.prepare('UPDATE ai_job_batches SET form_snapshot=?, selected_photo_ids=NULL WHERE id=2').run(JSON.stringify({
    sourceMaterial, noteMode: 'recap', reviewCredits: false,
    newsSourceScope: { albumIds, photoIds: [], faceSearch: false },
  }));
  db.prepare('UPDATE ai_results SET markdown=? WHERE job_id=21').run(manuscript);
  db.exec('UPDATE ai_jobs SET retry_count=2 WHERE id=21');

  const path = { recover: '1', summary: '1' };
  for (const scope of [{ userId: 8 }, { orgId: 11 }, { unitId: 30 }]) {
    sqlReads.length = 0;
    assert.equal((await poll('2', { ...scope, query: path })).statusCode, 404);
    assert.ok(sqlReads.every(sql => !/form_snapshot|prompt_text|ai_results/.test(sql)));
  }
  db.exec('UPDATE ai_jobs SET organization_id=11 WHERE id=21');
  sqlReads.length = 0;
  assert.equal((await poll('2', { query: path })).statusCode, 404);
  assert.ok(sqlReads.every(sql => !/form_snapshot|prompt_text|ai_results/.test(sql)));
  db.exec('UPDATE ai_jobs SET organization_id=10 WHERE id=21');

  sqlReads.length = 0;
  const legacy = await poll('2', { query: { recover: '1' } });
  assert.equal(legacy.statusCode, 200);
  assert.equal(legacy.body.jobs[0].result.markdown, manuscript);
  const legacyReadCount = sqlReads.length;
  sqlReads.length = 0;
  const summary = await poll('2', { query: { ...path, received: '21' } });
  assert.equal(summary.statusCode, 200);
  assert.deepEqual(summary.body, {
    ...legacy.body, jobs: [{ ...legacy.body.jobs[0], result: null }],
  });
  assert.equal(summary.body.jobs[0].retryCount, 2);
  assert.ok(sqlReads.length < legacyReadCount);
  assert.equal(sqlReads.filter(sql => sql.includes('FROM projects')).length, 1);
  assert.ok(sqlReads.every(sql => !/ai_results|org_presets|prompt_text/.test(sql)));

  sqlReads.length = 0;
  for (let i = 0; i < 3; i++) {
    const verified = await poll('2', { query: { progress: '1', verifySources: '1', received: '21' } });
    assert.equal(verified.body.jobs[0].result, null);
    assert.equal(verified.body.jobs[0].errorCode, undefined);
  }
  assert.equal(sqlReads.length, 18);
  assert.equal(sqlReads.filter(sql => sql.includes('FROM projects')).length, 3);
  assert.equal(sqlReads.filter(sql => sql.includes('AS activitySourceFlags')).length, 3);
  assert.ok(sqlReads.every(sql => !/AS form_snapshot|prompt_text|ai_results|org_presets/.test(sql)));

  db.exec('UPDATE projects SET restricted_to_user_id=8 WHERE id=108');
  sqlReads.length = 0;
  const revoked = await poll('2', { query: { progress: '1', verifySources: '1' } });
  assert.equal(revoked.statusCode, 200);
  assert.equal(revoked.body.jobs[0].result, null);
  assert.equal(revoked.body.jobs[0].sourceKind, 'gallery');
  assert.equal(revoked.body.jobs[0].retryable, false);
  assert.ok(sqlReads.every(sql => !/AS form_snapshot|ai_results|org_presets/.test(sql)));
});

test('batched album verification preserves individual album ACLs and live recipient grants', async t => {
  const queue = setup(t);
  queue.db.exec(`
    CREATE TABLE internal_shares (id INTEGER, organization_id INTEGER, project_id INTEGER, share_type TEXT,
      mode TEXT, source_unit_id INTEGER, target_unit_id INTEGER, target_user_id INTEGER, folder_share_id INTEGER,
      revoked_at TEXT, expires_at TEXT);
    CREATE TABLE internal_share_items (share_id INTEGER, photo_id INTEGER);
    CREATE TABLE folder_shares (id INTEGER, organization_id INTEGER, source_unit_id INTEGER, target_unit_id INTEGER,
      target_user_id INTEGER, mode TEXT, revoked_at TEXT, expires_at TEXT);
    INSERT INTO projects (id, unit_id, restricted_to_user_id, organization_id)
      VALUES (1,20,NULL,10),(2,30,NULL,10),(3,30,NULL,10),(4,30,NULL,10),(5,30,8,10),(6,NULL,NULL,11),
             (7,30,NULL,10),(8,NULL,NULL,10),(9,30,NULL,10);
    INSERT INTO internal_shares VALUES
      (1,10,2,'album','read',30,20,NULL,NULL,NULL,NULL),
      (2,10,3,'album','collaborate',30,20,7,1,NULL,NULL),
      (3,10,4,'album','read',30,20,8,NULL,NULL,NULL),
      (4,10,5,'album','read',30,20,7,NULL,NULL,NULL),
      (5,10,7,'collection','read',30,20,7,NULL,NULL,NULL),
      (6,10,9,'album','read',30,20,7,NULL,NULL,'2000-01-01');
    INSERT INTO folder_shares VALUES (1,10,30,20,7,'collaborate',NULL,NULL);
  `);
  const db = { query: queue.query };
  const workspace = { orgId: 10, unitId: 20, userId: 7, enabled: true, role: 'contributor' };
  const readBatch = (w, albumIds) => assertNewsSourceAccess(db, w, { sources: { photoIds: [], albumIds } });
  await readBatch(workspace, [1, 2, 3, 8]);
  assert.equal(queue.sqlReads.length, 2, 'one project query and one grant query');
  for (const w of [workspace, { ...workspace, collegeAdmin: true }, { ...workspace, enabled: false, unitId: null }]) {
    for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9, 99]) {
      const individuallyAllowed = await requireProjectAccess({ workspace: w }, id, 'read', db).then(() => true, () => false);
      const batchAllowed = await readBatch(w, [id]).then(() => true, error => {
        assert.equal(error.kind, 'gallery');
        return false;
      });
      assert.equal(batchAllowed, individuallyAllowed, `album ${id} / ${JSON.stringify(w)}`);
    }
  }
  queue.db.exec("UPDATE photos SET project_id=7, unit_id=30 WHERE id=42; INSERT INTO internal_share_items VALUES (5,42)");
  const collectionOnly = { photoIds: [42], photoProjects: [[42, 7]], albumIds: [] };
  await assertNewsSourceAccess(db, workspace, { sources: collectionOnly });
  await assert.rejects(readBatch(workspace, [7]), { kind: 'gallery' });
  queue.db.exec('UPDATE photos SET project_id=9 WHERE id=42');
  assert.equal((await requirePhotosAccess({ workspace }, [42], 'read', db))[0].project_id, 9);
  await assert.rejects(assertNewsSourceAccess(db, workspace, { sources: collectionOnly }), { kind: 'gallery' });

  queue.db.exec("UPDATE folder_shares SET revoked_at='2026-01-01' WHERE id=1");
  await assert.rejects(readBatch(workspace, [1, 2, 3, 8]), { kind: 'gallery' });
});

test('legacy source verification uses the saved photo context tail', async t => {
  const queue = setup(t);
  const { db, sqlReads } = queue;
  db.exec(`INSERT INTO projects (id, unit_id, restricted_to_user_id) VALUES (77,20,8);
    UPDATE ai_job_batches SET selected_photo_ids=NULL WHERE id=2`);
  const context = { version: 1, photos: [], albums: [{ id: 77 }] };
  db.prepare('UPDATE ai_jobs SET prompt_text=? WHERE id=21').run(
    '旧材料正文。'.repeat(8000) + '\n<<<SRC photo_context>>>\n' + JSON.stringify(context) + '\n<<<END photo_context>>>',
  );
  const response = await poll('2', { query: { progress: '1', verifySources: '1', received: '21' } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.jobs[0].sourceKind, 'gallery');
  assert.equal(response.body.jobs[0].result, null);
  assert.equal(sqlReads.filter(sql => sql.includes('AS photoContextTail')).length, 1);
  assert.ok(sqlReads.every(sql => !/AS form_snapshot|ai_results|org_presets/.test(sql)));
});

test('recovery keeps legacy WeChat opt-outs without returning job options or modifying saved drafts', async t => {
  const { db } = setup(t);
  db.prepare('UPDATE ai_job_batches SET form_snapshot=? WHERE id=2').run(JSON.stringify({
    sourceMaterial: '恢复材料', noteMode: '', targetWords: 560, privateFlag: 'internal',
  }));
  db.prepare('UPDATE ai_jobs SET options=? WHERE id=21').run(JSON.stringify({
    contentTemplate: { reviewCredits: false }, internalToken: 'fixture-private',
  }));
  const original = '稿件正文\n\n初审：待填写\n终审：待填写';
  db.prepare('UPDATE ai_results SET markdown=? WHERE job_id=21').run(original);
  const query = { recover: '1' };
  const recovered = await poll('2', { query });
  assert.equal(recovered.statusCode, 200);
  assert.deepEqual(recovered.body.recovery.form, {
    sourceMaterial: '恢复材料', noteMode: '', targetWords: 560, reviewCredits: false,
  });
  assert.equal(recovered.body.recovery.channelSettings, undefined);
  assert.doesNotMatch(JSON.stringify(recovered.body), /fixture-private|internal/);
  assert.doesNotMatch(recovered.body.jobs[0].result.markdown, /初审|终审/);
  const progress = await poll('2', { query: { progress: '1' } });
  assert.equal(progress.statusCode, 200);
  assert.equal(progress.body.jobs[0].result.markdown, recovered.body.jobs[0].result.markdown);
  assert.equal(db.prepare('SELECT markdown FROM ai_results WHERE job_id=21').get().markdown, original);
  for (const scope of [{ userId: 8 }, { orgId: 12 }, { unitId: 30 }]) {
    const denied = await poll('2', { ...scope, query });
    assert.equal(denied.statusCode, 404);
    assert.equal(denied.body.recovery, undefined);
  }
});

test('batch results and retry stay behind role, owner and draft recovery workspace checks', async t => {
  const { resultReads, enqueued } = setup(t);
  assert.equal((await poll('1', { role: 'viewer' })).statusCode, 403);
  assert.equal((await poll('1', { userId: 8 })).statusCode, 404);
  assert.equal((await poll('2', { unitId: 30, query: { recover: '1' } })).statusCode, 404);
  assert.deepEqual(resultReads, []);
  assert.equal((await retry('13', { role: 'viewer' })).statusCode, 403);
  assert.equal((await retry('13', { userId: 8 })).statusCode, 404);
  assert.deepEqual(enqueued, []);
});

test('standalone job polling still returns the latest result to the owner', async t => {
  setup(t);
  const getJob = options => request('get', '/jobs/:jobId', { jobId: '31' }, options);
  const own = await getJob();
  assert.equal(own.statusCode, 200);
  assert.equal(own.body.result.title, '独立稿件');
  assert.deepEqual(own.body.result.photos, [{ id: 46 }]);
  assert.equal((await getJob({ userId: 8 })).statusCode, 404);
});

test('a concurrent retry cannot overwrite a job already claimed by the worker', async t => {
  const queue = setup(t);
  const readFailed = Promise.withResolvers();
  const releaseStaleRead = Promise.withResolvers();
  queue.afterJobRead = async () => {
    queue.afterJobRead = null;
    readFailed.resolve();
    await releaseStaleRead.promise;
  };

  const staleRetry = retry('13');
  await readFailed.promise;
  const accepted = await retry('13').finally(releaseStaleRead.resolve);
  const conflict = await staleRetry;

  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(accepted.body, { jobId: 13, status: 'pending' });
  assert.equal(conflict.statusCode, 409);
  assert.deepEqual(queue.enqueued, [13]);
  const { status, error, started_at, finished_at } = queue.job(13);
  assert.deepEqual([status, error, started_at, finished_at], ['running', null, 'new start', null]);
});

test('batch delivery and edited review use only currently readable gallery image OCR', async t => {
  const queue = setup(t);
  queue.db.exec(`
    INSERT INTO projects (id, unit_id, restricted_to_user_id) VALUES (1, 20, NULL);
    DELETE FROM photos WHERE id=42;
    INSERT INTO photos VALUES
      (42, 1, 10, 7, 20, 'allowed.jpg', NULL, 'image', '到场人数120人。不可回传的 OCR 原文。'),
      (43, 1, 11, 7, 20, 'other-org.jpg', NULL, 'image', '到场人数130人。'),
      (44, 1, 10, 8, 20, 'other-owner.jpg', NULL, 'image', '到场人数140人。'),
      (45, 1, 10, 7, 20, 'video.jpg', 'file.mp4', 'image', '到场人数150人。');
    UPDATE ai_jobs SET status='succeeded' WHERE id=12;
    UPDATE ai_job_batches SET selected_photo_ids='[42]',
      form_snapshot='{"newsSourceScope":{"photoIds":[42],"photoProjects":[[42,1]],"albumIds":[1]}}' WHERE id=1;
    UPDATE ai_results SET markdown='到场人数120人。' WHERE id=3;
    INSERT INTO ai_results (job_id, title, markdown) VALUES (12, '渠道二', '到场人数120人。');
  `);
  const workspace = { ownPhotosOnly: true };
  const pollOptions = { ...workspace, query: { progress: '1' } };
  const check = body => request('post', '/check', {}, { ...workspace, body });
  const markdown = '到场人数120人。';
  const photoIds = [42, 43, 44, 45, 42];
  const first = await poll('1', pollOptions);
  assert.equal(first.statusCode, 200);
  const reviews = first.body.jobs.filter(job => job.status === 'succeeded').map(job => job.result.factCheck);
  assert.equal(reviews.length, 2);
  assert.equal(queue.sqlReads.filter(sql => sql.includes('AS ocrText')).length, 1);
  for (const review of reviews) {
    assert.deepEqual(review.issues.map(issue => issue.evidenceStatus), ['ocr_unverified']);
    assert.doesNotMatch(JSON.stringify(review), /不可回传/);
  }
  assert.deepEqual((await check({ markdown, photoIds })).body.issues, reviews[0].issues);

  const fakeOcr = '到场人数120人。';
  for (const [number, ids] of [[120, []], [130, [43]], [140, [44]], [150, [45]]]) {
    const response = await check({ markdown: `到场人数${number}人。`, photoIds: ids,
      photoOcr: [fakeOcr], selectedPhotos: [{ id: 42, ocrText: fakeOcr }], form: { ocrText: fakeOcr } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body.issues.map(issue => issue.type), ['unsupported_number']);
  }
  const conflict = await check({ markdown, photoIds, form: { highlights: '到场人数130人。' } });
  assert.deepEqual(conflict.body.issues.map(issue => [issue.type, issue.expect]), [['number', '130人']]);
  queue.db.exec('UPDATE projects SET restricted_to_user_id=8 WHERE id=1');
  assert.deepEqual((await check({ markdown, photoIds })).body.issues.map(issue => issue.type), ['unsupported_number']);
  const withdrawn = await poll('1', pollOptions);
  assert.equal(withdrawn.body.jobs[0].result, null);
  assert.equal(withdrawn.body.jobs[0].retryable, false);

  queue.sqlReads.length = 0;
  const received = await poll('1', { ...workspace, query: { progress: '1', received: '11,12' } });
  assert.equal(received.statusCode, 200);
  assert.ok(received.body.jobs.every(job => job.result === null));
  assert.ok(queue.sqlReads.every(sql => !sql.includes('ocrText') && !sql.includes('FROM photos')));
});
