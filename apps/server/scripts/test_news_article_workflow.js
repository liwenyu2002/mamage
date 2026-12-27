const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');

function mock(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

function createDatabase() {
  const db = new DatabaseSync(':memory:');
  db.function('NOW', () => new Date().toISOString());
  db.function('JSON_CONTAINS_PATH', (document, mode, path) =>
    Number(Boolean(document) && Object.hasOwn(JSON.parse(document), path.slice(2))));
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, role TEXT, organization_id INTEGER,
      active_unit_id INTEGER, view_organization_photos INTEGER, name TEXT);
    INSERT INTO users VALUES (7, 'editor', 20, NULL, 1, 'fixture editor');
    CREATE TABLE face_search_grants (organization_id INTEGER, user_id INTEGER, college_wide INTEGER, can_manage INTEGER);
    CREATE TABLE organization_units (id INTEGER, organization_id INTEGER, archived_at TEXT);
    CREATE TABLE organization_unit_memberships (unit_id INTEGER, user_id INTEGER, role TEXT, removed_at TEXT);
    CREATE TABLE organization_admin_grants (organization_id INTEGER, user_id INTEGER);
    CREATE TABLE projects (id INTEGER, organization_id INTEGER, unit_id INTEGER, restricted_to_user_id INTEGER);
    CREATE TABLE photos (id INTEGER PRIMARY KEY, project_id INTEGER, organization_id INTEGER, unit_id INTEGER,
      timeline_section_id INTEGER, title TEXT, original_filename TEXT, description TEXT, description_source TEXT,
      detailed_description TEXT, ocr_text TEXT, tags TEXT, tags_source TEXT, capture_time TEXT, type TEXT,
      url TEXT, playback_url TEXT, photographer_id INTEGER);
    CREATE TABLE activity_events (id INTEGER, scope_key TEXT);
    CREATE TABLE activity_albums (event_id INTEGER, project_id INTEGER, detached INTEGER);
    CREATE TABLE activity_assets (id INTEGER, event_id INTEGER, source_url TEXT, state TEXT, article_id INTEGER, revision_id INTEGER);
    CREATE TABLE wechat_monitor_articles (id INTEGER, scope_key TEXT);
    CREATE TABLE wechat_monitor_revisions (id INTEGER, article_id INTEGER);
    CREATE TABLE org_presets (org_id INTEGER, is_default INTEGER, forbidden_words TEXT);
    CREATE TABLE role_permissions (role TEXT, permission TEXT);
    INSERT INTO role_permissions VALUES ('editor', 'ai.generate');
    CREATE TABLE channel_templates (id INTEGER PRIMARY KEY, channel_key TEXT, name TEXT, version INTEGER,
      output_schema TEXT, prompt_fragments TEXT, render_target TEXT, default_max_tokens INTEGER, is_active INTEGER);
    CREATE TABLE ai_usage_quota (org_id INTEGER, period TEXT, tokens_used INTEGER, jobs_used INTEGER,
      PRIMARY KEY (org_id, period));
    CREATE TABLE ai_job_batches (id INTEGER PRIMARY KEY, user_id INTEGER, project_id INTEGER, unit_id INTEGER,
      form_snapshot TEXT, selected_photo_ids TEXT, status TEXT, created_at TEXT, finished_at TEXT,
      organization_id INTEGER, client_request_id TEXT, request_hash TEXT, UNIQUE(user_id, client_request_id));
    CREATE TABLE ai_jobs (id INTEGER PRIMARY KEY, user_id INTEGER, project_id INTEGER, unit_id INTEGER,
      status TEXT, model TEXT, prompt_text TEXT, options TEXT, client_request_id TEXT, batch_id INTEGER, channel_key TEXT,
      created_at TEXT, started_at TEXT, finished_at TEXT, error TEXT, tokens_used INTEGER, cost_estimate REAL,
      organization_id INTEGER, retry_count INTEGER NOT NULL DEFAULT 0, dispatch_started_at TEXT, failure_code TEXT);
    CREATE TABLE ai_news_job_receipts (user_id INTEGER, operation TEXT, request_key TEXT, organization_id INTEGER,
      unit_id INTEGER, request_hash TEXT, job_id INTEGER, PRIMARY KEY(user_id, operation, request_key));
    CREATE TABLE ai_results (id INTEGER PRIMARY KEY, job_id INTEGER, title TEXT, subtitle TEXT, markdown TEXT,
      html TEXT, placeholders TEXT, extra TEXT, created_at TEXT);
  `);

  let receiptGate, receiptsContested = 0;
  const sourceQueries = [];
  const sqlReads = [];
  async function query(sql, values = []) {
    if (sql.startsWith('SELECT')) sqlReads.push(sql);
    if (sql.includes('visible ON visible.id=e.id')) sourceQueries.push(values);
    const lists = values.filter(Array.isArray).values();
    const expanded = sql
      .replaceAll('IN (?)', () => `IN (${lists.next().value.map(() => '?').join(', ')})`)
      .replace(/ FOR UPDATE$/, '')
      .replaceAll('<=>', 'IS')
      .replaceAll('BINARY ', '')
      .replace('ON DUPLICATE KEY UPDATE tokens_used = tokens_used + VALUES(tokens_used)',
        'ON CONFLICT(org_id, period) DO UPDATE SET tokens_used = tokens_used + excluded.tokens_used')
      .replace('ON DUPLICATE KEY UPDATE org_id = org_id', 'ON CONFLICT(org_id, period) DO NOTHING');
    const statement = db.prepare(expanded);
    if (/^SELECT\b/.test(sql)) {
      const rows = statement.all(...values.flat());
      if (receiptGate && sql.includes('WHERE user_id = ? AND client_request_id = ?')) {
        const gate = receiptGate;
        gate.calls++;
        if (gate.calls === 2) { receiptGate = null; gate.resolve(); }
        await gate.promise;
      }
      return [rows];
    }
    let result;
    try { result = statement.run(...values); }
    catch (error) {
      if (error.errcode === 2067) { receiptsContested++; error.code = 'ER_DUP_ENTRY'; }
      throw error;
    }
    return [{ insertId: Number(result.lastInsertRowid), affectedRows: result.changes }];
  }

  const locks = new Map();
  let transactionTail = Promise.resolve();
  const pool = {
    query,
    async getConnection() {
      let releaseTransaction;
      const connection = {
        async query(sql, params) {
          const [name] = params || [];
          if (sql.startsWith('SELECT GET_LOCK')) {
            if (locks.has(name)) return [[{ acquired: 0 }]];
            locks.set(name, connection);
            return [[{ acquired: 1 }]];
          }
          if (sql.startsWith('SELECT IS_USED_LOCK')) return [[{ owned: Number(locks.get(name) === connection) }]];
          if (sql.startsWith('SELECT RELEASE_LOCK')) {
            assert.equal(locks.get(name), connection);
            locks.delete(name);
            return [[]];
          }
          return query(sql, params);
        },
        async beginTransaction() {
          const previous = transactionTail;
          const slot = Promise.withResolvers();
          transactionTail = slot.promise;
          await previous;
          releaseTransaction = slot.resolve;
          db.exec('BEGIN');
        },
        async commit() { db.exec('COMMIT'); releaseTransaction(); releaseTransaction = null; },
        async rollback() {
          if (!releaseTransaction) return;
          if (db.isTransaction) db.exec('ROLLBACK');
          releaseTransaction();
          releaseTransaction = null;
        },
        release() {},
      };
      return connection;
    },
  };
  return { db, pool, locks, sourceQueries, sqlReads, receiptsContested: () => receiptsContested,
    holdReceiptReads() { receiptGate = { calls: 0, ...Promise.withResolvers() }; },
  };
}

async function until(check, description) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(10);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

async function createWorkflow(t) {
  const { db, pool, locks, sourceQueries, sqlReads, holdReceiptReads, receiptsContested } = createDatabase();
  const modelCalls = [];
  const modelEnvironment = {
    AI_TEXT_API_KEY: 'test-fixture',
    AI_TEXT_BASE_URL: 'https://model.fixture.invalid/v1',
    AI_NEWS_MODEL: 'workflow-test-model',
    AI_TEXT_CONCURRENCY: '1',
    AI_JSON_MAX_ATTEMPTS: '2',
    AI_REQUEST_TIMEOUT_MS: '3000',
    AI_MONTHLY_JOB_LIMIT: '500',
    ORGANIZATION_UNITS_ACTIVE: '1',
  };
  const originalEnvironment = Object.fromEntries(Object.keys(modelEnvironment).map(key => [key, process.env[key]]));
  Object.assign(process.env, modelEnvironment);

  let leader = false, beforeWake = () => {}, beforeReply = () => {}, weiboRecovery = 0;
  let wechatMarkdown = '# 公众号稿件\n\n现场交流。';
  const socialReply = Promise.withResolvers();
  const wechatReply = Promise.withResolvers();
  const responses = {
    小红书笔记: async () => {
      await socialReply.promise;
      return JSON.stringify({ title: '#本地交流#', markdown: '#本地交流#\n\n一起聊聊手作体验。', photos: [] });
    },
    公众号推文: async () => {
      await wechatReply.promise;
      return JSON.stringify({ title: '公众号稿件', markdown: wechatMarkdown, photos: [] });
    },
    微博: async () => weiboRecovery > 0 && ++weiboRecovery > 2
      ? JSON.stringify({ title: '恢复的短讯', markdown: '补充短讯。', photos: [] })
      : '[{"text":"这不是合规稿件"}]',
    新闻稿: async () => JSON.stringify({ title: '官网稿件', markdown: '# 官网稿件\n\n现场交流。', photos: [] }),
  };

  mock('../db', { pool });
  mock('../config/keys', {});
  mock('../lib/news_preview_renderer', {});
  mock('../lib/news_auto_references', {
    selectReferences: async (_db, _workspace, form, text) => ({ form, text, status: 'no_match' }),
  });
  mock('../lib/distributed_runtime', { distributed: () => true, coordinator: { isLeader: () => { beforeWake(); return leader; } } });
  mock('openai', { OpenAI: class {
    constructor(config) {
      assert.equal(config.baseURL, 'https://model.fixture.invalid/v1');
      this.chat = { completions: { create: async request => {
        const [system, user] = request.messages;
        assert.deepEqual([system.role, user.role], ['system', 'user']);
        const channel = /请按照〈([^〉]+)〉/.exec(user.content)?.[1];
        modelCalls.push({ channel, system: system.content, user: user.content, budget: request.max_tokens, model: request.model });
        await beforeReply(channel);
        assert.ok(Object.hasOwn(responses, channel), `Unexpected model route: ${channel}`);
        return { choices: [{ finish_reason: 'stop', message: { content: await responses[channel]() } }],
          usage: { total_tokens: channel === '微博' ? 50 : 10 } };
      } } };
    }
  } });

  const { BUILTIN_TEMPLATES } = require('../lib/channel_templates');
  const insertTemplate = db.prepare('INSERT INTO channel_templates VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const template of BUILTIN_TEMPLATES) {
    const { channel_key: key, name, version, output_schema, prompt_fragments, render_target, default_max_tokens } = template;
    insertTemplate.run(key, name, version, JSON.stringify(output_schema),
      JSON.stringify({ systemRules: [`本地模板标识 ${key}`, ...prompt_fragments.systemRules] }),
      render_target, default_max_tokens, Number(key !== 'report_brief'));
  }

  const worker = require('../lib/ai_job_worker');
  const app = express();
  app.use(express.json(), (req, _res, next) => {
    const orgId = Number(req.get('x-fixture-org') || 20);
    const unitId = Number(req.get('x-fixture-unit')) || null;
    req.user = { id: 7, organization_id: orgId };
    req.workspace = { orgId, userId: 7, unitId, enabled: Boolean(unitId), role: 'contributor', userRole: 'editor' };
    next();
  });
  app.use('/api/ai/news', require('../routes/ai_news'));
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    socialReply.resolve();
    wechatReply.resolve();
    await worker.stop();
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    db.close();
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await once(server, 'listening');

  const base = `http://127.0.0.1:${server.address().port}/api/ai/news`;
  async function request(path, body, headers = {}) {
    const response = await fetch(base + path, {
      signal: AbortSignal.timeout(2000),
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }
  async function poll(batchId) {
    const response = await request(`/batches/${batchId}`);
    assert.equal(response.status, 200);
    return { ...response.body, byChannel: new Map(response.body.jobs.map(job => [job.channelKey, job])) };
  }
  return {
    db, locks, worker, modelCalls, request, poll, socialReply, wechatReply, sourceQueries, sqlReads, holdReceiptReads, receiptsContested,
    recoverWeibo() { weiboRecovery = 1; },
    failWeiboFormat() { weiboRecovery = 0; },
    startWorker() { leader = true; worker.start(); },
    pauseWorker() { leader = false; },
    setWechatMarkdown(markdown) { wechatMarkdown = markdown; },
    beforeModelReply(callback) { beforeReply = callback; },
    failWake() { beforeWake = () => { throw new Error('fixture wake failure'); }; },
    restoreWake() { beforeWake = () => {}; },
  };
}

test('HTTP matrix work reaches the model per channel and polling exposes only genuine drafts', { timeout: 8000 }, async t => {
  const fixture = await createWorkflow(t);
  const { db, modelCalls, request, poll } = fixture;
  const quota = () => db.prepare('SELECT jobs_used, tokens_used FROM ai_usage_quota WHERE org_id = 20').get();
  const payload = { clientRequestId: 'fixture_receipt', channels: ['press_release'], form: { sourceMaterial: '材料。' } };
  const submit = (body = payload, headers) => request('/generate/batch', body, headers);
  const scope = { 'x-fixture-unit': '6' };
  db.exec(`CREATE TRIGGER fixture_fail_job BEFORE INSERT ON ai_jobs BEGIN SELECT RAISE(ABORT, 'fixture insert failure'); END;`);
  assert.equal((await submit(payload, scope)).status, 500);
  assert.equal(quota(), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ai_job_batches').get().n, 0);
  db.exec('DROP TRIGGER fixture_fail_job');

  fixture.failWake();
  fixture.holdReceiptReads();
  const [one, two] = await Promise.all([
    submit(payload, scope),
    submit({ form: payload.form, channels: payload.channels }, { ...scope, 'Idempotency-Key': payload.clientRequestId }),
  ]);
  fixture.restoreWake();
  assert.equal(one.status, 202);
  assert.deepEqual(two, one);
  assert.equal(fixture.receiptsContested(), 1);
  assert.deepEqual({ ...quota() }, { jobs_used: 1, tokens_used: 0 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ai_jobs').get().n, 1);
  assert.equal((await submit({ ...payload, form: { sourceMaterial: '不同材料' } }, scope)).status, 409);
  assert.equal((await submit(payload, { 'x-fixture-unit': '7' })).status, 409);
  const { batchId: isolatedBatch, jobs: [isolatedJob] } = one.body;
  db.prepare("UPDATE ai_jobs SET status='failed' WHERE id=?").run(isolatedJob.jobId);
  for (const foreignScope of [{ 'x-fixture-unit': '7' }, { ...scope, 'x-fixture-org': '21' }]) {
    assert.equal((await request(`/batches/${isolatedBatch}`, undefined, foreignScope)).status, 404);
    assert.equal((await request(`/jobs/${isolatedJob.jobId}`, undefined, foreignScope)).status, 404);
    assert.equal((await request(`/jobs/${isolatedJob.jobId}/retry`, {}, foreignScope)).status, 404);
    assert.equal((await request(`/jobs/${isolatedJob.jobId}/references`, undefined, foreignScope)).status, 404);
  }
  assert.equal((await request(`/jobs/${isolatedJob.jobId}`, undefined, scope)).status, 200);
  assert.equal((await request(`/jobs/${isolatedJob.jobId}/references`, undefined, scope)).status, 200);
  process.env.AI_MONTHLY_JOB_LIMIT = '1';
  assert.equal((await request(`/jobs/${isolatedJob.jobId}/retry`, {}, scope)).status, 429);
  assert.deepEqual({ ...db.prepare('SELECT status, retry_count FROM ai_jobs WHERE id=?').get(isolatedJob.jobId) },
    { status: 'failed', retry_count: 0 });
  process.env.AI_MONTHLY_JOB_LIMIT = '500';

  const forbidden = await request('/generate/batch', { channels: ['xiaohongshu', 'report_brief'] });
  assert.equal(forbidden.status, 400);
  assert.deepEqual(forbidden.body.details.unknown, ['report_brief']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ai_job_batches').get().n, 1);
  assert.equal(quota().jobs_used, 1);

  const accepted = await request('/generate/batch', {
    channels: ['xiaohongshu', 'wechat_article', 'weibo', 'press_release', ' xiaohongshu '],
    form: {
      sourceMaterial: '活动现场安排了一次手作交流。', usage: '仅供表单主渠道的用途', tone: '仅供表单主渠道的语气',
      targetWords: '2376', contentTemplate: 'custom', contentOutline: '公众号独有段落编排',
    },
    channelSettings: {
      xiaohongshu: { usage: '互动邀约', tone: '像朋友交流', targetWords: 970 },
      weibo: { usage: '给社团成员的快讯', tone: '清楚直接', targetWords: 120 },
    },
    writingRequirements: '围绕手作体验',
  });
  assert.equal(accepted.status, 202);
  const { batchId, jobs } = accepted.body;
  assert.deepEqual(jobs.map(job => job.channelKey), ['xiaohongshu', 'wechat_article', 'weibo', 'press_release']);
  assert.equal(new Set(jobs.map(job => job.jobId)).size, 4);
  assert.equal(db.prepare('SELECT jobs_used FROM ai_usage_quota').get().jobs_used, 5);

  const queued = await poll(batchId);
  assert.deepEqual(queued.jobs.map(job => [job.status, job.result]), jobs.map(() => ['pending', null]));
  assert.equal(modelCalls.length, 0);
  db.prepare('UPDATE channel_templates SET is_active = 0 WHERE channel_key = ?').run('press_release');
  fixture.startWorker();

  await until(() => modelCalls.length === 1, 'the first model request');
  const [social] = modelCalls;
  assert.equal(social.channel, '小红书笔记');
  assert.match(social.system, /本地模板标识 xiaohongshu/);
  assert.doesNotMatch(social.system, /本地模板标识 (wechat_article|weibo)|导语/);
  assert.match(social.user, /用途：互动邀约；文风：像朋友交流；目标字数：970/);
  assert.match(social.user, /围绕手作体验/);
  assert.doesNotMatch(social.user, /公众号独有段落编排|仅供表单主渠道|给社团成员的快讯/);

  await Promise.all([fixture.worker.pump(), poll(batchId), poll(batchId)]);
  assert.equal(modelCalls.length, 1, 'polling or another pump cannot submit the same running job again');
  fixture.socialReply.resolve();
  await until(() => modelCalls.length === 2, 'the second model request');
  const wechat = modelCalls[1];
  assert.equal(wechat.channel, '公众号推文');
  assert.match(wechat.system, /本地模板标识 wechat_article/);
  assert.match(wechat.user, /微信公众号图文/);
  assert.match(wechat.user, /公众号独有段落编排/);
  assert.doesNotMatch(wechat.user, /互动邀约|像朋友交流|目标字数：970|仅供表单主渠道/);

  const inFlight = await poll(batchId);
  assert.equal(inFlight.status, 'running');
  assert.equal(inFlight.byChannel.get('xiaohongshu').result.title, '一起聊聊手作体验。');
  assert.deepEqual(inFlight.byChannel.get('xiaohongshu').result.extra.hashtags, ['本地交流']);
  assert.equal(inFlight.byChannel.get('wechat_article').result, null);
  fixture.wechatReply.resolve();

  const ended = await until(async () => {
    const result = await poll(batchId);
    return result.status === 'partial' && result;
  }, 'a partial batch with explicit failures');
  assert.deepEqual(modelCalls.map(({ channel }) => channel), ['小红书笔记', '公众号推文', '微博', '微博']);
  assert(modelCalls.every(({ model }) => model === 'workflow-test-model'));
  const weibo = modelCalls[2];
  assert.match(weibo.system, /本地模板标识 weibo/);
  assert.match(weibo.user, /用途：给社团成员的快讯；文风：清楚直接；目标字数：120/);
  assert.doesNotMatch(weibo.user, /互动邀约|公众号独有段落编排|仅供表单主渠道/);
  assert(social.budget > weibo.budget);

  for (const job of ended.jobs) assert.equal(job.jobId, jobs.find(item => item.channelKey === job.channelKey).jobId);
  assert.equal(ended.byChannel.get('wechat_article').result.title, '公众号稿件');
  assert.equal(ended.byChannel.get('xiaohongshu').status, 'succeeded');
  assert.equal(ended.byChannel.get('wechat_article').status, 'succeeded');
  for (const channel of ['weibo', 'press_release']) {
    assert.equal(ended.byChannel.get(channel).status, 'failed');
    assert.equal(ended.byChannel.get(channel).result, null);
  }
  assert.match(ended.byChannel.get('weibo').error, /格式异常/);
  assert.match(ended.byChannel.get('press_release').error, /渠道暂不可用/);
  assert.equal(db.prepare('SELECT tokens_used FROM ai_jobs WHERE id=?').get(ended.byChannel.get('weibo').jobId).tokens_used, 100);
  assert.deepEqual({ ...quota() }, { jobs_used: 5, tokens_used: 120 });
  await until(() => fixture.locks.size === 0, 'worker lock release');
  assert.deepEqual(db.prepare('SELECT job_id FROM ai_results ORDER BY id').all().map(row => row.job_id), jobs.slice(0, 2).map(job => job.jobId));

  const disabledJob = ended.byChannel.get('press_release');
  const retryPath = `/jobs/${disabledJob.jobId}/retry`;
  const retry = await request(retryPath, {});
  assert.equal(retry.status, 409);
  assert.match(retry.body.message, /渠道暂不可用/);
  assert.equal(db.prepare('SELECT status FROM ai_jobs WHERE id = ?').get(disabledJob.jobId).status, 'failed');
  assert.equal(modelCalls.length, 4);

  db.prepare('UPDATE channel_templates SET is_active = 1 WHERE channel_key = ?').run('press_release');
  const retries = await Promise.all([request(retryPath, {}), request(retryPath, {})]);
  assert.deepEqual(retries.map(reply => reply.status).sort(), [200, 409]);
  const resumed = retries.find(reply => reply.status === 200);
  assert.equal(resumed.body.jobId, disabledJob.jobId);
  const completed = await until(async () => {
    const result = await poll(batchId);
    return result.byChannel.get('press_release').status === 'succeeded' && result;
  }, 'a real draft from the re-enabled channel');
  assert.equal(completed.status, 'partial', 'the malformed sibling stays failed');
  assert.equal(completed.byChannel.get('press_release').result.title, '官网稿件');
  assert.deepEqual({ ...quota() }, { jobs_used: 6, tokens_used: 130 });
  assert.deepEqual(modelCalls.map(({ channel }) => channel), ['小红书笔记', '公众号推文', '微博', '微博', '新闻稿']);
  assert.deepEqual(db.prepare('SELECT job_id FROM ai_results ORDER BY id').all().map(row => row.job_id),
    [jobs[0].jobId, jobs[1].jobId, disabledJob.jobId]);
  fixture.recoverWeibo();
  const failedWeiboId = ended.byChannel.get('weibo').jobId;
  assert.equal((await request(`/jobs/${failedWeiboId}/retry`, {})).status, 200);
  const successful = await until(async () => {
    const result = await poll(batchId);
    return result.status === 'succeeded' && result;
  }, 'a successful retry after one invalid model reply');
  assert.equal(successful.byChannel.get('weibo').result.title, '恢复的短讯');
  const returnOnlyStatus = await request(`/batches/${batchId}?progress=1&received=${jobs.map(job => job.jobId).join(',')}`);
  assert.equal(returnOnlyStatus.status, 200);
  assert.equal(returnOnlyStatus.body.status, 'succeeded');
  assert.deepEqual(returnOnlyStatus.body.jobs, successful.jobs.map(job => ({ ...job, result: null })));
  assert.deepEqual({ ...quota() }, { jobs_used: 7, tokens_used: 230 });
  assert.equal(db.prepare('SELECT tokens_used FROM ai_jobs WHERE id=?').get(failedWeiboId).tokens_used, 200);

  await t.test('explicit activity reports are checked across scope, withdrawal, queued work and retry', async () => {
    fixture.pauseWorker();
    await until(() => fixture.locks.size === 0, 'worker lock release before activity submissions');
    db.exec(`
      INSERT INTO organization_units VALUES (6, 20, NULL), (7, 20, NULL);
      INSERT INTO organization_unit_memberships VALUES (6, 7, 'contributor', NULL);
      INSERT INTO projects VALUES (31, 20, 6, NULL), (32, 20, 6, 8), (33, 20, 7, NULL);
      INSERT INTO activity_events VALUES (21, '20:6'), (22, '20:6'), (23, '20:6'), (24, '20:7');
      INSERT INTO activity_albums VALUES (21, 31, 0), (22, 31, 0), (23, 31, 0), (23, 32, 0), (24, 33, 0);
      INSERT INTO activity_assets VALUES
        (41, 21, 'https://example.invalid/first', 'linked', NULL, NULL),
        (42, 22, 'https://example.invalid/second', 'linked', NULL, NULL),
        (43, 23, 'https://example.invalid/private', 'linked', NULL, NULL),
        (44, 24, 'https://example.invalid/other-unit', 'linked', NULL, NULL),
        (45, 21, 'https://example.invalid/missing-revision', 'linked', 50, 51);
      INSERT INTO wechat_monitor_articles VALUES (50, '20:6');
    `);
    const first = { eventId: 21, assetId: 41, url: 'https://example.invalid/first' };
    const second = { eventId: 22, assetId: 42, url: 'https://example.invalid/second' };
    const material = '已追加的活动原文。\n' + first.url + '\n' + second.url;
    const payloadWith = activitySources => ({
      channels: ['press_release', 'xiaohongshu'], form: { sourceMaterial: material, activitySources },
    });
    const cases = [
      [{ eventId: 23, assetId: 43, url: 'https://example.invalid/private' }, scope],
      [{ eventId: 24, assetId: 44, url: 'https://example.invalid/other-unit' }, scope],
      [{ eventId: 21, assetId: 45, url: 'https://example.invalid/missing-revision' }, scope],
      [first, { ...scope, 'x-fixture-org': '21' }],
      [{ ...first, eventId: 22 }, scope],
      [{ ...first, url: 'https://example.invalid/altered' }, scope],
    ];
    const count = table => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    const before = [count('ai_job_batches'), count('ai_jobs'), { ...quota() }, modelCalls.length];
    let denied;
    for (const [source, headers] of cases) {
      const rejection = await submit(payloadWith([second, source]), headers);
      assert.equal(rejection.status, 409);
      assert.equal(rejection.body.code, 'ACTIVITY_SOURCE_UNAVAILABLE');
      assert.match(rejection.body.message, /移除旧摘录及引用，或重新选取/);
      denied ??= rejection;
      assert.deepEqual(rejection, denied, 'mixed inputs and different authorization failures have the same public response');
    }
    assert.deepEqual(await submit(payloadWith({ ...first }), scope), denied);
    db.prepare("UPDATE activity_assets SET state='pending' WHERE id=41").run();
    assert.deepEqual(await submit(payloadWith([first, second]), scope), denied);
    assert.deepEqual(await request('/generate?sync=true', { fullPrompt: material, ...payloadWith([first]) }, scope), denied);
    assert.deepEqual([count('ai_job_batches'), count('ai_jobs'), { ...quota() }, modelCalls.length], before);

    db.prepare("UPDATE activity_assets SET state='linked' WHERE id=41").run();
    const queryCount = fixture.sourceQueries.length;
    const activityRequest = { ...payloadWith([first, second, first]), clientRequestId: 'activity-fixture' };
    const accepted = await submit(activityRequest, scope);
    assert.equal(accepted.status, 202);
    assert.deepEqual(fixture.sourceQueries.slice(queryCount), [['20:6', 20, 6, 7, [21, 22], [41, 42]]]);
    const [valid, pending] = accepted.body.jobs.map(job => job.jobId);
    const resultsBefore = count('ai_results');
    await fixture.worker.runJobNow(valid);
    assert.equal(modelCalls.length, before[3] + 1);
    assert.match(modelCalls.at(-1).user, /已追加的活动原文/);

    // An older pending job only carries the references in its batch snapshot.
    db.prepare("UPDATE ai_jobs SET options=JSON_REMOVE(options, '$.activitySources') WHERE id=?").run(pending);
    const { acquire, release } = require('../lib/ai_quota');
    await acquire();
    const waiting = fixture.worker.runJobNow(pending);
    const failed = assert.rejects(waiting, { code: denied.body.code, message: denied.body.message });
    try {
      await until(() => fixture.locks.size === 1, 'job holding its lock while waiting for a model slot');
      db.prepare("UPDATE activity_assets SET state='pending' WHERE id=41").run();
    } finally { release(); }
    await failed;
    const beforeRetry = { ...quota() };
    assert.deepEqual(await request(`/jobs/${pending}/retry`, {}, scope), denied);
    assert.deepEqual({ ...quota() }, beforeRetry);
    assert.deepEqual({ ...db.prepare('SELECT status, retry_count, error FROM ai_jobs WHERE id=?').get(pending) },
      { status: 'failed', retry_count: 0, error: denied.body.message });
    const polled = await request(`/batches/${accepted.body.batchId}?progress=1&received=${valid}`, undefined, scope);
    assert.equal(polled.status, 200);
    assert.equal(polled.body.status, 'partial');
    const blockedJob = polled.body.jobs.find(job => job.jobId === pending);
    assert.equal(blockedJob.status, 'failed');
    assert.equal(blockedJob.result, null);
    assert.equal(blockedJob.error, denied.body.message);
    assert.deepEqual(await submit(activityRequest, scope), accepted, 'an idempotent replay returns the existing receipt');
    assert.equal(modelCalls.length, before[3] + 1);
    assert.equal(count('ai_results'), resultsBefore + 1, 'the withdrawn source did not produce a draft');

    db.prepare("UPDATE activity_assets SET state='linked' WHERE id=41").run();
    assert.deepEqual(await request(`/jobs/${pending}/retry`, {}, scope), denied);
    const fresh = await submit(payloadWith([first, second]), scope);
    assert.equal(fresh.status, 202);
    db.prepare("UPDATE organization_unit_memberships SET role='viewer' WHERE user_id=7").run();
    await assert.rejects(fixture.worker.runJobNow(fresh.body.jobs[0].jobId), { code: denied.body.code });
    assert.equal(modelCalls.length, before[3] + 1, 'worker checks current membership before dispatch');
  });

  await t.test('a recovered matrix resubmits its channel settings and keeps WeChat review slots disabled', async () => {
    db.exec("DELETE FROM organization_unit_memberships; DELETE FROM organization_units");
    const form = { sourceMaterial: '学生现场交流心得。', noteMode: 'recap', contentTemplate: 'auto', reviewCredits: false };
    const channels = ['wechat_article', 'xiaohongshu'];
    const settings = { wechat_article: { usage: '公众号校园报道', tone: '平实', targetWords: 1370 },
      xiaohongshu: { usage: '学生现场回顾', tone: '采用短段落', targetWords: '480-720' } };
    const submitted = await submit({ form, channels, channelSettings: {
      ...settings, wechat_article: { ...settings.wechat_article, privateFlag: 'never expose' },
      weibo: { tone: 'not in batch' },
    } });
    assert.equal(submitted.status, 202);
    const path = `/batches/${submitted.body.batchId}`;
    const recoveryResponse = await request(path + '?recover=1');
    assert.equal(recoveryResponse.status, 200);
    const { recovery } = recoveryResponse.body;
    assert.deepEqual(recovery.form, form);
    assert.deepEqual(recovery.channelSettings, settings);
    assert.equal((await request(path)).body.recovery, undefined);

    const regenerated = await submit({ form: recovery.form, channels, channelSettings: recovery.channelSettings });
    assert.equal(regenerated.status, 202);
    fixture.setWechatMarkdown('# 公众号稿件\n\n现场交流。\n\n**初审**：待填写\n终审：待确认\n\n初审：已确认署名');
    const callCount = modelCalls.length;
    for (const job of regenerated.body.jobs) await fixture.worker.runJobNow(job.jobId);
    const [wechat, social] = modelCalls.slice(callCount);
    assert.match(wechat.user, /公众号校园报道；文风：平实；目标字数：1370/);
    assert.match(wechat.user, /已取消初审、终审占位/);
    assert.doesNotMatch(wechat.user, /学生现场回顾/);
    assert.match(social.user, /学生现场回顾；文风：采用短段落；目标字数：480-720/);
    assert.doesNotMatch(social.user, /公众号校园报道|初审、终审/);
    const wechatJob = regenerated.body.jobs[0].jobId;
    const saved = db.prepare('SELECT markdown, html FROM ai_results WHERE job_id=?').get(wechatJob);
    assert.match(saved.markdown, /初审：已确认署名/);
    for (const text of [saved.markdown, saved.html]) assert.doesNotMatch(text, /待填写|待确认/);
    const completed = await request(`/batches/${regenerated.body.batchId}?recover=1`);
    assert.equal(completed.body.recovery.form.reviewCredits, false);
    assert.equal(completed.body.jobs.find(job => job.jobId === wechatJob).result.markdown, saved.markdown);
  });

  await t.test('standalone and retry requests replay a scoped durable receipt without new reservations', async () => {
    const body = { clientRequestId: 'single-stable-receipt', form: { sourceMaterial: '同学展示作品。' } };
    let before = quota().jobs_used;
    const [one, two] = await Promise.all([request('/generate', body), request('/generate', body)]);
    assert.equal(one.status, 202);
    assert.deepEqual(two, one);
    assert.equal(quota().jobs_used, before + 1);
    assert.equal((await request('/generate', { ...body, form: { sourceMaterial: '另一次展示。' } })).status, 409);
    assert.equal((await request('/generate', body, { 'x-fixture-unit': '6' })).status, 409);
    db.prepare('UPDATE ai_jobs SET client_request_id=? WHERE id=?').run('legacy-standalone-key', one.body.jobId);
    assert.equal((await request('/generate', { ...body, clientRequestId: 'legacy-standalone-key' })).status, 409);
    assert.equal(quota().jobs_used, before + 1);

    const batch = await submit({ channels: ['weibo'], form: { sourceMaterial: '同学展示作品。' } });
    assert.equal(batch.status, 202);
    const id = batch.body.jobs[0].jobId;
    const retryPath = `/jobs/${id}/retry`;
    db.prepare("UPDATE ai_jobs SET status='failed' WHERE id=?").run(id);
    before = quota().jobs_used;
    const headers = { 'Idempotency-Key': 'same-retry-receipt' };
    const [retry, duplicate] = await Promise.all([request(retryPath, {}, headers), request(retryPath, {}, headers)]);
    assert.equal(retry.status, 200);
    assert.deepEqual(duplicate, retry);
    db.prepare("UPDATE ai_jobs SET status='failed' WHERE id=?").run(id);
    assert.deepEqual(await request(retryPath, {}, headers), retry, 'replay remains safe even after the new attempt fails');
    assert.equal(quota().jobs_used, before + 1);
    assert.equal(db.prepare('SELECT retry_count FROM ai_jobs WHERE id=?').get(id).retry_count, 1);
  });

  await t.test('distinct request keys cannot retry the same failure version twice', async () => {
    fixture.failWeiboFormat();
    const batch = await submit({ channels: ['weibo'], form: { sourceMaterial: '同学展示作品。' } });
    assert.equal(batch.status, 202);
    const id = batch.body.jobs[0].jobId;
    const jobPath = `/jobs/${id}`;
    const progressPath = `/batches/${batch.body.batchId}?progress=1`;
    await assert.rejects(fixture.worker.runJobNow(id), /格式异常/);
    assert.equal((await request(jobPath)).body.retryCount, 0);
    assert.equal((await request(progressPath)).body.jobs[0].retryCount, 0);
    const before = quota().jobs_used;
    for (const value of [null, '0', -1, 0.5]) {
      assert.equal((await request(`${jobPath}/retry`, { expectedRetryCount: value })).status, 400);
    }

    const attempt = (clientRequestId, expectedRetryCount = 0) =>
      request(`${jobPath}/retry`, { clientRequestId, expectedRetryCount });
    const keys = ['version-zero-first', 'version-zero-second'];
    const replies = await Promise.all(keys.map(key => attempt(key)));
    assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
    assert.equal(replies.find(reply => reply.status === 409).body.code, 4091);
    const acceptedIndex = replies.findIndex(reply => reply.status === 200);
    const accepted = replies[acceptedIndex];
    const acceptedKey = keys[acceptedIndex];
    const losingKey = keys[1 - acceptedIndex];
    assert.equal(quota().jobs_used, before + 1);

    // The worker fails quickly. The stale tab still sees the original failed version.
    await assert.rejects(fixture.worker.runJobNow(id), /格式异常/);
    assert.equal((await request(jobPath)).body.retryCount, 1);
    assert.equal((await request(progressPath)).body.jobs[0].retryCount, 1);
    assert.equal((await request(`/batches/${batch.body.batchId}`)).body.jobs[0].retryCount, 1);
    const stale = await attempt(losingKey);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 4091);
    assert.deepEqual(await attempt(acceptedKey), accepted, 'matching keyed intent replays before checking the newer failed version');
    assert.equal((await attempt(acceptedKey, 1)).status, 409);
    assert.equal(quota().jobs_used, before + 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ai_news_job_receipts WHERE job_id=? AND operation='retry'").get(id).n, 1);

    assert.equal((await attempt('version-one-explicit', 1)).status, 200);
    assert.equal((await request(jobPath)).body.retryCount, 2);
    assert.equal(quota().jobs_used, before + 2);
  });

  await t.test('gallery removal and off-link report withdrawal block retry, recovery and provider use', async () => {
    db.exec(`INSERT INTO photos(id,organization_id,description,type,original_filename,photographer_id)
      VALUES (90,20,'学生展示自制模型。','image','IMG90.jpg',7)`);
    const gallery = { channels: ['wechat_article'], form: { sourceMaterial: '这是用户手填的要点。' }, selectedPhotos: [{ id: 90 }] };
    const galleryBatch = await submit(gallery);
    assert.equal(galleryBatch.status, 202);
    const galleryJob = galleryBatch.body.jobs[0].jobId;
    const waiting = await submit(gallery);
    assert.equal(waiting.status, 202);
    const pendingId = waiting.body.jobs[0].jobId;
    db.prepare('DELETE FROM photos WHERE id=?').run(90);
    assert.equal((await submit(gallery)).status, 404);
    db.prepare("UPDATE ai_jobs SET status='failed' WHERE id=?").run(galleryJob);
    const before = { jobs: quota().jobs_used, calls: modelCalls.length };
    assert.equal((await request(`/jobs/${galleryJob}/retry`, { clientRequestId: 'revoked-photo-retry' })).status, 409);
    await assert.rejects(fixture.worker.runJobNow(pendingId), { code: 'ACTIVITY_SOURCE_UNAVAILABLE' });
    const recoverGallery = await request(`/batches/${galleryBatch.body.batchId}?recover=1`);
    assert.equal(recoverGallery.status, 200);
    assert.equal(recoverGallery.body.recovery.sourceStatus, 'unavailable');
    assert.equal(recoverGallery.body.recovery.sourceKind, 'gallery');
    const verifyGallery = await request(`/batches/${galleryBatch.body.batchId}?progress=1&verifySources=1`);
    assert.equal(verifyGallery.body.jobs[0].sourceKind, 'gallery');
    assert.equal(verifyGallery.body.jobs[0].retryable, false);
    assert.equal(recoverGallery.body.recovery.form.sourceMaterial, gallery.form.sourceMaterial);
    assert.deepEqual(recoverGallery.body.recovery.selectedPhotoIds, []);
    assert.equal(recoverGallery.body.jobs[0].retryable, false);
    assert.equal(quota().jobs_used, before.jobs);
    assert.equal(modelCalls.length, before.calls);

    db.exec(`INSERT INTO projects VALUES (34,20,NULL,NULL);
      INSERT INTO activity_events VALUES (25,'20:0');
      INSERT INTO activity_albums VALUES (25,34,0);
      INSERT INTO activity_assets VALUES (46,25,'https://example.invalid/off-link','linked',NULL,NULL)`);
    const ref = { eventId: 25, assetId: 46, url: 'https://example.invalid/off-link' };
    const report = { channels: ['wechat_article'], form: {
      sourceMaterial: '只有导入报道的正文，链接已经从材料里移走。', activitySources: [ref], highlights: '保留独立手填要点。',
    } };
    const reportBatch = await submit(report);
    assert.equal(reportBatch.status, 202);
    const reportJob = reportBatch.body.jobs[0].jobId;
    await fixture.worker.runJobNow(reportJob);
    const usable = await request(`/batches/${reportBatch.body.batchId}?recover=1`);
    assert.deepEqual(usable.body.recovery.form.activitySources, [ref]);
    const verifyReport = () => request(`/batches/${reportBatch.body.batchId}?progress=1&verifySources=1&received=${reportJob}`);
    const verified = await verifyReport();
    assert.equal(verified.status, 200);
    assert.equal(verified.body.jobs[0].result, null);
    assert.equal(verified.body.jobs[0].errorCode, undefined);
    assert.equal(verified.body.recovery, undefined);
    db.exec("UPDATE activity_assets SET state='pending' WHERE id=46");
    const revoked = await verifyReport();
    assert.equal(revoked.body.jobs[0].errorCode, 'ACTIVITY_SOURCE_UNAVAILABLE');
    assert.equal(revoked.body.jobs[0].sourceKind, 'activity');
    assert.equal(revoked.body.jobs[0].retryable, false);
    assert.equal(revoked.body.jobs[0].result, null);
    assert.doesNotMatch(JSON.stringify(revoked.body), /只有导入报道的正文|off-link/);
    const readStart = fixture.sqlReads.length;
    const withdrawnSummary = await request(`/batches/${reportBatch.body.batchId}?recover=1&summary=1`);
    assert.equal(withdrawnSummary.status, 200);
    assert.deepEqual(withdrawnSummary.body.recovery.form, {
      sourceMaterial: '', activitySources: [], highlights: '保留独立手填要点。',
    });
    const reads = fixture.sqlReads.slice(readStart);
    assert.ok(reads.some(sql => sql.includes("JSON_REMOVE(form_snapshot, '$.sourceMaterial'")));
    assert.ok(reads.every(sql => !/SELECT form_snapshot|ai_results|org_presets|archiveText/.test(sql)));
    const withdrawn = await request(`/batches/${reportBatch.body.batchId}?recover=1`);
    assert.equal(withdrawn.status, 200);
    assert.equal(withdrawn.body.recovery.sourceStatus, 'unavailable');
    assert.deepEqual(withdrawn.body.recovery.form, { sourceMaterial: '', activitySources: [], highlights: '保留独立手填要点。' });
    assert.equal(withdrawn.body.jobs[0].result, null);
    assert.equal((await request(`/jobs/${reportJob}`)).body.result, null);
    assert.equal((await request(`/jobs/${reportJob}/references`)).status, 409);
    assert.match(db.prepare('SELECT form_snapshot FROM ai_job_batches WHERE id=?').get(reportBatch.body.batchId).form_snapshot,
      /只有导入报道的正文/, 'recovery filters the response without deleting stored drafts');
  });

  await t.test('queued revisions cannot reach the model after their photo is withdrawn', async () => {
    const { createEditorAiSubmission } = require('../lib/editor_ai_submission');
    const { checkAndReserveQuota } = require('../lib/ai_quota');
    const { assertJobActivitySources, snapshotNewsSources } = require('../lib/news_activity_evidence');
    const { pool } = require('../db');
    const submitRevision = createEditorAiSubmission({ pool, checkAndReserveQuota, enqueueJob: async () => {} });
    const revision = require('../lib/news_revision');
    const original = revision.generateRevision;
    let adapterCalls = 0;
    revision.generateRevision = async () => { adapterCalls++; throw new Error('fixture must never run'); };
    try {
      db.exec(`INSERT INTO organization_units VALUES (6,20,NULL);
        INSERT INTO organization_unit_memberships VALUES (6,7,'contributor',NULL);
        INSERT INTO projects VALUES (35,20,6,NULL);
        INSERT INTO photos(id,project_id,organization_id,unit_id,description,type,original_filename,photographer_id)
        VALUES (91,35,20,6,'授权期间可见的图片说明。','image','fixture.jpg',7)`);
      const source = { title: '活动', blocks: [{ uid: 'b-1', type: 'image', text: '图注', photoId: 91 }] };
      const photoContext = { version: 1, photos: [{ id: 91, projectId: 35, description: '授权期间可见的图片说明。' }], albums: [{ id: 35 }] };
      const input = revision.buildRevisionRequest({ source, instruction: '核对图注' }, { photoContext });
      const pending = [];
      for (const legacy of [true, false]) {
        pending.push(await submitRevision({ userId: 7, organizationId: 20, unitId: 6,
          clientRequestId: legacy ? 'fixture-old-revision-source' : 'fixture-new-revision-source', prompt: input.prompt,
          options: { purpose: 'wechat-revision', organizationScope: '20', inputFingerprint: input.fingerprint, revision: input,
            ...(legacy ? {} : { newsSourceScope: snapshotNewsSources(photoContext) }) } }));
      }
      for (const { jobId } of pending) {
        const job = db.prepare('SELECT * FROM ai_jobs WHERE id=?').get(jobId);
        await assertJobActivitySources(pool, job, JSON.parse(job.options));
      }
      // The photo still exists. The user has lost access to its album and its photo.
      db.prepare('UPDATE projects SET restricted_to_user_id=? WHERE id=?').run(8, 35);
      for (const { jobId } of pending) {
        await assert.rejects(fixture.worker.runJobNow(jobId), { code: 'ACTIVITY_SOURCE_UNAVAILABLE' });
        const saved = db.prepare('SELECT dispatch_started_at FROM ai_jobs WHERE id=?').get(jobId);
        assert.equal(saved.dispatch_started_at, null);
      }
      assert.equal(adapterCalls, 0);
    } finally {
      revision.generateRevision = original;
      db.exec('DELETE FROM organization_unit_memberships WHERE unit_id=6; DELETE FROM organization_units WHERE id=6');
    }
  });

  await t.test('a worker taking over an uncertain paid call cannot re-dispatch or charge a retry', async () => {
    const made = await submit({ channels: ['press_release'], form: { sourceMaterial: '学生展示方案。' } });
    assert.equal(made.status, 202);
    const id = made.body.jobs[0].jobId;
    const arrived = Promise.withResolvers(), releaseReply = Promise.withResolvers();
    fixture.beforeModelReply(() => { arrived.resolve(); return releaseReply.promise; });
    const before = { calls: modelCalls.length, quota: { ...quota() } };
    const lost = assert.rejects(fixture.worker.runJobNow(id), { code: 'MODEL_OUTCOME_UNKNOWN' });
    try {
      await arrived.promise;
      assert.ok(db.prepare('SELECT dispatch_started_at FROM ai_jobs WHERE id=?').get(id).dispatch_started_at);
      fixture.locks.clear();
    } finally {
      releaseReply.resolve();
      fixture.beforeModelReply(() => {});
    }
    await lost;
    assert.equal(await fixture.worker.runJobNow(id), null);
    const failed = await request(`/jobs/${id}`);
    assert.equal(failed.body.status, 'failed');
    assert.equal(failed.body.errorCode, 'MODEL_OUTCOME_UNKNOWN');
    assert.equal(failed.body.retryable, false);
    assert.equal(failed.body.retryCount, 0);
    for (const clientRequestId of ['uncertain-retry', 'uncertain-retry-again']) {
      const rejected = await request(`/jobs/${id}/retry`, { clientRequestId, expectedRetryCount: 0 });
      assert.equal(rejected.status, 409);
      assert.equal(rejected.body.code, 'MODEL_OUTCOME_UNKNOWN');
    }
    assert.deepEqual({ ...db.prepare('SELECT status, retry_count FROM ai_jobs WHERE id=?').get(id) }, { status: 'failed', retry_count: 0 });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ai_news_job_receipts WHERE job_id=? AND operation='retry'").get(id).n, 0);
    assert.equal(modelCalls.length, before.calls + 1);
    assert.deepEqual({ ...quota() }, before.quota);
  });

  await t.test('legacy running or unscoped jobs do not become new paid work', async () => {
    const make = () => submit({ channels: ['press_release'], form: { sourceMaterial: '学生展示方案。' } });
    const [running, unscoped] = [await make(), await make()];
    const abandoned = running.body.jobs[0].jobId;
    const unknown = unscoped.body.jobs[0].jobId;
    db.prepare("UPDATE ai_jobs SET status='running' WHERE id=?").run(abandoned);
    db.prepare('UPDATE ai_jobs SET organization_id=NULL WHERE id=?').run(unknown);
    const calls = modelCalls.length;
    await fixture.worker.runJobNow(abandoned);
    await assert.rejects(fixture.worker.runJobNow(unknown), { code: 'ACTIVITY_SOURCE_UNAVAILABLE' });
    assert.equal((await request(`/jobs/${abandoned}`)).body.errorCode, 'MODEL_OUTCOME_UNKNOWN');
    assert.equal((await request(`/jobs/${unknown}`)).status, 404);
    assert.equal(modelCalls.length, calls);
    assert.equal(db.prepare('SELECT org_id FROM ai_usage_quota WHERE org_id=0').get(), undefined);
  });
  await t.test('updated archive fingerprints block generation, execution, fact evidence and saved results', async () => {
    fixture.pauseWorker();
    await until(() => fixture.locks.size === 0, 'worker lock release before versioned submissions');
    const { sourceVersion } = require('../lib/activity_writing');
    const { hash } = require('../lib/wechat_monitor_content');
    db.function('DATE_FORMAT', (value, format) => value);
    db.function('SHA2', (value, bits) => value == null ? null : hash(value));
    db.function('JSON_LENGTH', value => value == null ? null : JSON.parse(value).length);
    db.exec(`
      ALTER TABLE activity_events ADD COLUMN name TEXT;
      ALTER TABLE activity_events ADD COLUMN event_date TEXT;
      ALTER TABLE activity_assets ADD COLUMN title TEXT;
      ALTER TABLE activity_assets ADD COLUMN channel TEXT;
      ALTER TABLE activity_assets ADD COLUMN published_at TEXT;
      ALTER TABLE activity_assets ADD COLUMN summary TEXT;
      ALTER TABLE wechat_monitor_articles ADD COLUMN current_revision_id INTEGER;
      ALTER TABLE wechat_monitor_articles ADD COLUMN source_url TEXT;
      ALTER TABLE wechat_monitor_revisions ADD COLUMN plain_text TEXT;
      ALTER TABLE wechat_monitor_revisions ADD COLUMN blocks TEXT;
      CREATE TABLE activity_article_archives (asset_id INTEGER, plain_text TEXT, blocks TEXT, partial INTEGER);
      CREATE TABLE activity_intel_reviews (asset_id INTEGER, intel_id INTEGER, version INTEGER);
      CREATE TABLE activity_intel_articles (id INTEGER, scope_key TEXT, version INTEGER);
      INSERT INTO organization_units VALUES (6, 20, NULL);
      INSERT INTO organization_unit_memberships VALUES (6, 7, 'contributor', NULL);
      INSERT INTO activity_events VALUES (40, '20:6', '同一场论坛', NULL);
      INSERT INTO activity_albums VALUES (40, 31, 0);
      INSERT INTO activity_assets VALUES
        (61, 40, 'https://fixture.invalid/a', 'linked', NULL, NULL, '报道 A', '官网', NULL, NULL),
        (62, 40, 'https://fixture.invalid/b', 'linked', NULL, NULL, '报道 B', '官网', NULL, NULL);
      INSERT INTO activity_article_archives VALUES (61,'旧摘录 A','[]',0), (62,'摘录 B','[]',0);
    `);
    const refs = ['a', 'b'].map((name, index) => {
      const assetId = 61 + index, url = 'https://fixture.invalid/' + name;
      const excerpt = index ? '摘录 B' : '旧摘录 A';
      const version = sourceVersion({ id: 40, name: '同一场论坛', date: null },
        { id: assetId, url, title: '报道 ' + name.toUpperCase(), channel: '官网', summary: null, publishedAt: null },
        hash(excerpt), null);
      return { eventId: 40, assetId, url, version, excerpts: [excerpt] };
    });
    const form = { sourceMaterial: '旧摘录 A\n\n摘录 B', activitySources: refs };
    const payload = { channels: ['press_release'], form };
    const modelBefore = modelCalls.length;
    const queued = await submit(payload, scope);
    assert.equal(queued.status, 202);
    const jobId = queued.body.jobs[0].jobId;
    db.prepare("UPDATE activity_article_archives SET plain_text='新版 A' WHERE asset_id=61").run();
    assert.equal((await submit(payload, scope)).body.code, 'ACTIVITY_SOURCE_UNAVAILABLE');
    const fact = await request('/check', { title: '核对活动', markdown: '草稿', form }, scope);
    assert.equal(fact.body.activity.status, 'source_changed');
    const workerReads = fixture.sourceQueries.length;
    await assert.rejects(fixture.worker.runJobNow(jobId), { code: 'ACTIVITY_SOURCE_UNAVAILABLE', kind: 'activity' });
    assert.deepEqual(fixture.sourceQueries.slice(workerReads), [['20:6', 20, 6, 7, [40], [61, 62]]]);
    assert.equal(modelCalls.length, modelBefore);
    db.prepare("UPDATE ai_jobs SET status='succeeded' WHERE id=?").run(jobId);
    db.prepare("INSERT INTO ai_results (job_id, markdown) VALUES (?, '先前生成的稿件')").run(jobId);
    const recovered = await request('/batches/' + queued.body.batchId + '?progress=1&verifySources=1', undefined, scope);
    assert.equal(recovered.body.jobs[0].errorCode, 'ACTIVITY_SOURCE_UNAVAILABLE');
    assert.equal(recovered.body.jobs[0].result, null);
    assert.equal((await submit({ ...payload, form: { sourceMaterial: '摘录 B', activitySources: [refs[1]] } }, scope)).status, 202);
  });
  await t.test('same-scope gallery moves block modern and legacy receipts before and after generation', async () => {
    db.function('DATE_FORMAT', value => value);
    db.function('CHAR_LENGTH', value => value?.length ?? null);
    db.function('SUBSTRING_INDEX', (value, marker, count) => {
      assert.equal(count, -1);
      return value?.split(marker).at(-1) ?? null;
    });
    db.exec(`ALTER TABLE projects ADD COLUMN admin_id INTEGER;
      ALTER TABLE projects ADD COLUMN name TEXT; ALTER TABLE projects ADD COLUMN description TEXT;
      ALTER TABLE projects ADD COLUMN tags TEXT; ALTER TABLE projects ADD COLUMN event_date TEXT;
      CREATE TABLE project_timeline_sections(id INTEGER,project_id INTEGER,name TEXT,section_time TEXT,sort_order INTEGER);
      INSERT INTO organization_units VALUES (73,20,NULL);
      INSERT INTO organization_unit_memberships VALUES (73,7,'contributor',NULL);
      INSERT INTO projects(id, organization_id, unit_id, name) VALUES (71,20,73,'合成册 71'),(72,20,73,'合成册 72');
      INSERT INTO photos(id,project_id,organization_id,unit_id,description,type,original_filename,photographer_id)
      VALUES (171,71,20,73,'原片','image','a.jpg',7),(172,72,20,73,'次片','image','b.jpg',7),(173,71,20,73,'保留片','image','c.jpg',7)`);
    const scope = { 'x-fixture-unit': '73' };
    const make = async clientRequestId => {
      const accepted = await submit({ clientRequestId, channels: ['wechat_article'], form: { sourceMaterial: '人工核实的材料。' },
        selectedPhotos: [171, 172, 173].map(id => ({ id })) }, scope);
      assert.equal(accepted.status, 202);
      return { batchId: accepted.body.batchId, jobId: accepted.body.jobs[0].jobId };
    };
    const recover = batchId => request(`/batches/${batchId}?recover=1&summary=1`, undefined, scope);
    const modern = await make('project-binding-modern');
    const legacy = await make('project-binding-legacy');
    db.prepare("UPDATE ai_job_batches SET form_snapshot=JSON_REMOVE(form_snapshot,'$.newsSourceScope.photoProjects') WHERE id=?").run(legacy.batchId);
    db.prepare("UPDATE ai_jobs SET options=JSON_REMOVE(options,'$.newsSourceScope.photoProjects') WHERE id=?").run(legacy.jobId);
    assert.deepEqual((await recover(legacy.batchId)).body.recovery.selectedPhotoIds, [171, 172, 173]);
    const noEvidence = await make('project-binding-no-provenance');
    db.prepare("UPDATE ai_jobs SET prompt_text='旧稿无图册上下文' WHERE id=?").run(noEvidence.jobId);
    db.prepare("UPDATE ai_job_batches SET form_snapshot=JSON_REMOVE(form_snapshot,'$.newsSourceScope.photoProjects') WHERE id=?").run(noEvidence.batchId);
    const unverified = (await recover(noEvidence.batchId)).body.recovery;
    assert.equal(unverified.sourceStatus, 'unavailable');
    assert.equal(unverified.form.sourceMaterial, '人工核实的材料。');
    assert.deepEqual(unverified.selectedPhotoIds, []);
    const calls = modelCalls.length;
    db.prepare('UPDATE photos SET project_id=72 WHERE id=171').run();
    for (const { jobId, batchId } of [modern, legacy]) {
      const recovery = (await recover(batchId)).body.recovery;
      assert.equal(recovery.sourceStatus, 'unavailable');
      assert.deepEqual(recovery.selectedPhotoIds, []);
      assert.equal(recovery.form.sourceMaterial, '人工核实的材料。');
      await assert.rejects(fixture.worker.runJobNow(jobId), { code: 'ACTIVITY_SOURCE_UNAVAILABLE' });
    }
    assert.equal(modelCalls.length, calls);

    db.prepare('UPDATE photos SET project_id=71 WHERE id=171').run();
    const during = await make('project-binding-during');
    fixture.beforeModelReply(() => { db.prepare('UPDATE photos SET project_id=72 WHERE id=171').run(); });
    try { await assert.rejects(fixture.worker.runJobNow(during.jobId), { code: 'ACTIVITY_SOURCE_UNAVAILABLE' }); }
    finally { fixture.beforeModelReply(() => {}); }
    assert.equal(modelCalls.length, calls + 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM ai_results WHERE job_id=?').get(during.jobId).n, 0);

    // The first submission comes from a draft that selected photo 171 before it moved.
    const first = { clientRequestId: 'first-submission-photo-moved', channels: ['wechat_article'],
      form: { sourceMaterial: '手工确认的活动材料。' }, selectedPhotos: [{ id: 171, expectedProjectId: 71 }] };
    const count = table => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    const usage = () => [count('ai_job_batches'), count('ai_jobs'), { ...quota() }, modelCalls.length];
    const before = usage();
    const readAt = fixture.sqlReads.length;
    const rejected = await submit(first, scope);
    assert.equal(rejected.status, 409);
    assert.deepEqual(rejected.body, { code: 'PHOTO_CONTEXT_CHANGED', error: 'PHOTO_CONTEXT_CHANGED',
      message: '所选照片的相册归属已变化，请重新确认选图后再提交。' });
    assert(!fixture.sqlReads.slice(readAt).some(sql => sql.includes('SELECT p.id,p.project_id') || sql.includes('SELECT id,name,description,tags')));
    assert.deepEqual(await request('/generate', first, scope), rejected);
    assert.deepEqual(await request('/material-review', first, scope), rejected);
    assert.deepEqual(usage(), before);

    const corrected = await submit({ ...first, selectedPhotos: [{ id: 171, expectedProjectId: 72 }] }, scope);
    const oldClient = await submit({ ...first, clientRequestId: 'first-submission-legacy-photo', selectedPhotos: [{ id: 171 }] }, scope);
    for (const accepted of [corrected, oldClient]) {
      assert.equal(accepted.status, 202);
      const jobId = accepted.body.jobs[0].jobId;
      const { options, prompt_text } = db.prepare('SELECT options, prompt_text FROM ai_jobs WHERE id=?').get(jobId);
      assert.deepEqual(JSON.parse(options).newsSourceScope.photoProjects, [[171, 72]]);
      assert.match(prompt_text, /合成册 72/);
      assert.doesNotMatch(prompt_text, /合成册 71/);
    }
    assert.equal(quota().jobs_used, before[2].jobs_used + 2);
    assert.equal(modelCalls.length, before[3]);
  });
});
