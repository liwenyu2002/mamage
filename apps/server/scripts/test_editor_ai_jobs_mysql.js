const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const express = require('express');
const mysql = require('mysql2/promise');
const { mysqlFixtureOptions } = require('../../../scripts/verify-workspace-db.cjs');

const database = require.resolve('../db');
const quotaPool = {};
require.cache[database] = { id: database, filename: database, loaded: true, exports: { pool: quotaPool } };
const { checkAndReserveQuota } = require('../lib/ai_quota');
const { buildRevisionRequest } = require('../lib/news_revision');
const { registerNewsParagraphRoutes } = require('../routes/news_paragraphs');
const { registerWechatLayoutRoutes } = require('../routes/wechat_layout');

const revision = { source: { title: '活动', blocks: [{ uid: 'b-1', type: 'paragraph', text: '同学分享摄影作品。' }] },
  mode: 'polish', instruction: '润色' };
const markdown = '同学分享摄影作品。';
const rewrite = { markdown, start: 0, end: markdown.length, mode: 'polish', form: { sourceMaterial: markdown } };

async function call(router, method, path, { body, id, organizationId = 2, unitId = 1 } = {}) {
  const handler = router.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route.stack.at(-1).handle;
  const req = { user: { id: 7, organization_id: organizationId }, workspace: { enabled: true, unitId, orgId: organizationId },
    body, params: { clientRequestId: id }, get() {} };
  const res = { statusCode: 200, set() { return this; }, status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; } };
  await handler(req, res);
  return res;
}

test('editor jobs atomically claim request IDs and quota, including replay across connections', {
  skip: !process.env.MAMAGE_MYSQL_FIXTURE_ID && 'Requires the isolated workspace verifier',
}, async () => {
  const pool = mysql.createPool({ ...mysqlFixtureOptions(), connectionLimit: 6 });
  quotaPool.getConnection = () => pool.getConnection();
  try {
    await pool.query(`CREATE TABLE ai_jobs (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, user_id BIGINT, project_id BIGINT, unit_id INT,
      organization_id INT, status VARCHAR(32), model VARCHAR(128), prompt_text LONGTEXT, options JSON,
      client_request_id VARCHAR(255) COLLATE utf8mb4_0900_ai_ci, error TEXT, created_at DATETIME)
      ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
      CREATE TABLE ai_results (id BIGINT AUTO_INCREMENT PRIMARY KEY, job_id BIGINT, markdown TEXT, extra JSON);
      CREATE TABLE ai_usage_quota (org_id INT, period CHAR(7), tokens_used BIGINT, jobs_used INT,
        PRIMARY KEY (org_id, period)) ENGINE=InnoDB;`);
    const dispatchMigration = readFileSync(join(__dirname, 'migrations/20261226_011_ai_news_dispatch_and_receipts.sql'), 'utf8');
    await pool.query(dispatchMigration);
    let wakes = 0;
    const deps = { pool, checkAndReserveQuota, requirePermission: () => (_req, _res, next) => next(),
      resolveWorkspace: req => req.workspace, hydratePhotoContext: async () => ({ photoContext: null }),
      hydrateNewsPhotoContext: async req => ({ workspace: req.workspace, photoContext: null }),
      sendWorkspaceError: () => false, enqueueJob: async () => { wakes++; throw Error('fixture wake failure'); } };
    const layout = express.Router(), paragraph = express.Router();
    registerWechatLayoutRoutes(layout, deps);
    registerNewsParagraphRoutes(paragraph, deps);
    const submit = (router, path, body) => call(router, 'post', path, { body });
    const usage = async () => Number((await pool.query('SELECT SUM(jobs_used) AS n FROM ai_usage_quota'))[0][0].n);
    const retry = { ...revision, clientRequestId: 'fixture-insert-failure-001' };
    await pool.query("ALTER TABLE ai_jobs ADD CONSTRAINT fixture_reject_insert CHECK (client_request_id <> 'fixture-insert-failure-001')");
    assert.equal((await submit(layout, '/revision', retry)).statusCode, 503);
    assert.equal(await usage(), 0);
    await pool.query('ALTER TABLE ai_jobs DROP CHECK fixture_reject_insert');
    const recovered = await submit(layout, '/revision', retry);
    assert.equal(recovered.statusCode, 202);
    assert.deepEqual((await submit(layout, '/revision', retry)).body, recovered.body);
    const lookup = (scope = {}) => call(layout, 'get', '/revision/:clientRequestId', { ...scope, id: retry.clientRequestId });
    const owned = await lookup();
    assert.equal(owned.statusCode, 200);
    assert.equal(owned.body.jobId, recovered.body.jobId);
    for (const scope of [{ organizationId: 3 }, { unitId: 9 }]) {
      assert.equal((await call(layout, 'post', '/revision', { ...scope, body: retry })).statusCode, 409);
      const denied = await lookup(scope);
      assert.equal(denied.statusCode, 404);
      assert.deepEqual(denied.body, { error: 'JOB_NOT_FOUND' });
    }
    assert.equal(await usage(), 1);

    const paired = 'Fixture-All-Editors-001';
    const both = await Promise.all([submit(layout, '/revision', { ...revision, clientRequestId: paired }),
      submit(paragraph, '/rewrite', { ...rewrite, clientRequestId: paired.toLowerCase() })]);
    assert.deepEqual(both.map(res => res.statusCode).sort(), [202, 409]);
    assert.equal(await usage(), 2);
    const replay = { ...rewrite, clientRequestId: 'fixture-paragraph-parallel-1' };
    const answers = await Promise.all(Array.from({ length: 5 }, () => submit(paragraph, '/rewrite', replay)));
    assert.ok(answers.every(res => res.statusCode === 202 && res.body.jobId === answers[0].body.jobId));
    assert.equal(await usage(), 3);
    assert.equal(wakes, 3);

    const legacy = 'fixture-layout-legacy-001';
    const options = { purpose: 'wechat-revision', organizationScope: '2', inputFingerprint: buildRevisionRequest(revision).fingerprint };
    await pool.query("INSERT INTO ai_jobs(user_id,unit_id,client_request_id,status,options) VALUES(7,1,?,'pending',?)",
      [legacy, JSON.stringify(options)]);
    const recoveredLegacy = await submit(layout, '/revision', { ...revision, clientRequestId: legacy });
    assert.equal(recoveredLegacy.statusCode, 202);
    const get = (id, organizationId = 2) => call(layout, 'get', '/revision/:clientRequestId', { id, organizationId });
    assert.equal((await get(legacy)).body.jobId, recoveredLegacy.body.jobId);
    assert.equal((await get(legacy, 3)).statusCode, 404);
    await pool.query('UPDATE ai_jobs SET organization_id=3 WHERE client_request_id=?', [legacy]);
    assert.equal((await get(legacy)).statusCode, 404, 'JSON scope cannot override the organization column');
    assert.equal((await submit(layout, '/revision', { ...revision, clientRequestId: legacy })).statusCode, 409);
    assert.equal(await usage(), 3);
    const limit = process.env.AI_MONTHLY_JOB_LIMIT;
    process.env.AI_MONTHLY_JOB_LIMIT = '3';
    const overQuota = { ...revision, clientRequestId: 'fixture-quota-rollback-001' };
    try {
      assert.equal((await submit(layout, '/revision', overQuota)).statusCode, 429);
      assert.deepEqual((await pool.query('SELECT id FROM ai_jobs WHERE client_request_id=?', [overQuota.clientRequestId]))[0], []);
      assert.deepEqual((await pool.query('SELECT job_id FROM ai_news_job_receipts WHERE request_key=?', [overQuota.clientRequestId]))[0], []);
    } finally {
      if (limit === undefined) delete process.env.AI_MONTHLY_JOB_LIMIT;
      else process.env.AI_MONTHLY_JOB_LIMIT = limit;
    }
    assert.equal((await submit(layout, '/revision', overQuota)).statusCode, 202);
    assert.equal(await usage(), 4);
    const template = { material: markdown, clientRequestId: 'fixture-template-request-001' };
    const arranged = await submit(layout, '/content-template', template);
    assert.equal(arranged.statusCode, 202);
    assert.deepEqual((await submit(layout, '/content-template', template)).body, arranged.body);
    assert.equal(await usage(), 5);
  } finally {
    await pool.end();
  }
});
