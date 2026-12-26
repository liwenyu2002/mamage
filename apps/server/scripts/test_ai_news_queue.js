const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');

function mock(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

let fixture;
mock('../db', { pool: { query: (...args) => fixture.query(...args) } });
mock('../lib/ai_job_worker', {
  getOrgIdForUser: async () => null,
  enqueueJob: async id => fixture.claim(id),
});
mock('../lib/news_preview_renderer', {});
mock('../lib/workspace_access', {
  ...require('../lib/workspace_access'),
  resolveWorkspace: async req => req.workspace,
});
const router = require('../routes/ai_news');

function setup(t) {
  const db = new DatabaseSync(':memory:');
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
    CREATE TABLE ai_results (id INTEGER PRIMARY KEY, job_id INTEGER, title TEXT, markdown TEXT, placeholders TEXT, extra TEXT);
    INSERT INTO ai_results VALUES
      (1, 11, '旧新闻稿', '旧稿。', NULL, NULL),
      (2, 21, '单渠道稿件', '单渠道正文。', NULL, NULL),
      (3, 11, '最新新闻稿', '新闻正文。', '[{"id":45}]', '{"source":"fixture"}'),
      (4, 13, '上次的微博稿', '微博正文。', NULL, NULL),
      (5, 31, '旧的独立稿件', '旧稿。', NULL, NULL),
      (6, 31, '独立稿件', '独立稿件正文。', '[{"id":46}]', NULL);
  `);
  const resultReads = [];
  const enqueued = [];
  fixture = {
    resultReads,
    enqueued,
    job: id => db.prepare('SELECT * FROM ai_jobs WHERE id = ?').get(id),
    claim(id) {
      enqueued.push(id);
      db.prepare("UPDATE ai_jobs SET status = 'running', started_at = 'new start' WHERE id = ?").run(id);
    },
    async query(sql, values = []) {
      const params = values.flat();
      if (sql.includes('FROM ai_results')) resultReads.push(params);
      const expandedSql = sql.replace('IN (?)', () => {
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

async function request(method, path, params, { userId = 7, role = 'contributor', unitId = 20, query = {} } = {}) {
  const layer = router.stack.find(item => item.route?.path === path && item.route.methods[method]);
  const req = { params, query, user: { id: userId }, workspace: { enabled: true, orgId: 10, unitId, role, userId } };
  const res = { statusCode: 200, set() {}, status(code) { this.statusCode = code; return this; },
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
