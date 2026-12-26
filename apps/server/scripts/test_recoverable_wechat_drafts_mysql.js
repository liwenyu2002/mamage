// Run with node --test. The fixture starts a private socket-only MySQL instance and uses synthetic data.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const mysql = require('mysql2/promise');
const { listRecoverableWechatDrafts } = require('../lib/queries/ai_news');

async function startMySql(t) {
  const directory = mkdtempSync('/tmp/mamage-recovery-');
  const socketPath = join(directory, 'db.sock');
  const logPath = join(directory, 'mysql.log');
  const env = { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, TZ: 'UTC' };
  const binary = process.env.MAMAGE_TEST_MYSQLD || 'mysqld';
  const args = ['--no-defaults', '--skip-networking', '--mysqlx=OFF', '--skip-log-bin', '--secure-file-priv=NULL',
    '--innodb-buffer-pool-size=64M', '--datadir=' + join(directory, 'data'), '--log-error=' + logPath, '--socket=' + socketPath];
  let db, daemon, stopped;
  t.after(async () => {
    try {
      if (db) await db.end();
    } finally {
      if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
        daemon.kill();
        const exited = await Promise.race([stopped.then(() => true), delay(4000, false, { ref: false })]);
        if (!exited) daemon.kill('SIGKILL');
        await stopped;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  execFileSync(binary, [...args, '--initialize-insecure'], { env, timeout: 30000 });
  daemon = spawn(binary, args, { env, stdio: 'ignore' });
  let launchError;
  stopped = new Promise(resolve => {
    daemon.once('close', resolve);
    daemon.once('error', error => { launchError = error; resolve(); });
  });
  for (let attempt = 0; attempt < 120; attempt++) {
    if (launchError) throw launchError;
    if (daemon.exitCode !== null) break;
    try {
      db = await mysql.createConnection({ socketPath, user: 'root', connectTimeout: 1000,
        multipleStatements: true, supportBigNumbers: true, bigNumberStrings: true });
      break;
    } catch {
      await delay(150);
    }
  }
  if (!db) throw Error('Private MySQL failed to start: ' + readFileSync(logPath, 'utf8').slice(-2400));
  const [[server]] = await db.query('SELECT @@skip_networking AS offline, @@datadir AS dataDirectory, VERSION() AS version');
  assert.equal(Number(server.offline), 1);
  assert.equal(server.dataDirectory, join(directory, 'data') + '/');
  t.diagnostic('Socket-only MySQL ' + server.version);
  return db;
}

const legacySql = `SELECT b.id AS batchId, j.id AS jobId, j.status, b.created_at AS createdAt,
    NULLIF(JSON_UNQUOTE(JSON_EXTRACT(b.form_snapshot,'$.eventName')), '') AS title
  FROM ai_job_batches b
  JOIN ai_jobs j ON j.batch_id=b.id AND j.user_id=b.user_id AND j.unit_id <=> b.unit_id AND j.organization_id=b.organization_id
    AND j.channel_key='wechat_article'
  WHERE b.user_id=? AND b.unit_id <=> ? AND b.organization_id=? AND j.status IN ('pending','running','succeeded','failed')
    AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(j.options,'$.wechatDraftDiscarded')), '0') <> '1'
    AND NOT EXISTS (
      SELECT 1 FROM wechat_compositions d WHERE d.user_id=b.user_id AND d.unit_id <=> b.unit_id
        AND JSON_UNQUOTE(JSON_EXTRACT(d.source_document,'$.sourceJobId'))=CAST(j.id AS CHAR)
    )
  ORDER BY b.id DESC, j.id DESC LIMIT 20`;

test('recoverable drafts materialize scoped legacy archive keys once', { timeout: 65000 }, async t => {
  const db = await startMySql(t);
  await db.query(`
    CREATE DATABASE recovery_fixture CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
    USE recovery_fixture;
    CREATE TABLE digit(d INT PRIMARY KEY);
    INSERT INTO digit VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9);
    CREATE TABLE seq AS SELECT a.d+10*b.d+100*c.d+1000*e.d+10000*f.d+1 n
      FROM digit a CROSS JOIN digit b CROSS JOIN digit c CROSS JOIN digit e CROSS JOIN digit f;
    CREATE TABLE ai_job_batches(id BIGINT PRIMARY KEY, user_id BIGINT, unit_id INT UNSIGNED, organization_id INT UNSIGNED,
      client_request_id VARCHAR(64), created_at DATETIME DEFAULT CURRENT_TIMESTAMP, form_snapshot JSON,
      KEY idx_ai_job_batches_unit_created(unit_id,created_at), UNIQUE KEY uq_ai_news_batch_receipt(user_id,client_request_id));
    CREATE TABLE ai_jobs(id BIGINT PRIMARY KEY, user_id BIGINT, batch_id BIGINT, unit_id INT UNSIGNED, organization_id INT UNSIGNED,
      channel_key VARCHAR(32), status VARCHAR(32), options JSON, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      KEY user_id(user_id), KEY status(status), KEY idx_batch(batch_id), KEY idx_ai_jobs_unit_created(unit_id,created_at));
    CREATE TABLE wechat_compositions(id INT AUTO_INCREMENT PRIMARY KEY, user_id INT, unit_id INT UNSIGNED, org_id INT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, source_document MEDIUMTEXT,
      KEY idx_user(user_id,updated_at), KEY idx_wechat_compositions_org_unit(org_id,unit_id));
    INSERT INTO ai_job_batches (id,user_id,unit_id,organization_id,form_snapshot)
      SELECT n,IF(n<=900,7,100+MOD(n,400)),20,10,JSON_OBJECT('eventName','Synthetic news') FROM seq WHERE n<=20000;
    INSERT INTO ai_jobs (id,user_id,batch_id,unit_id,organization_id,channel_key,status,options)
      SELECT n,IF(n<=900,7,100+MOD(n,400)),n,20,10,'wechat_article','succeeded',JSON_OBJECT() FROM seq WHERE n<=20000;
    INSERT INTO wechat_compositions (user_id,unit_id,org_id,source_document)
      SELECT IF(n<=880,7,100+MOD(n,400)),20,10,JSON_OBJECT('sourceJobId',n+20,'body',REPEAT('synthetic',100))
      FROM seq WHERE n<=12000;
    ANALYZE TABLE ai_job_batches, ai_jobs, wechat_compositions;
  `);

  const scope = { userId: 7, unitId: 20, organizationId: 10 };
  async function run(requested = scope) {
    let statement;
    const rows = await listRecoverableWechatDrafts({
      query: async (...args) => {
        assert.equal(statement, undefined, 'recovery should make one database round-trip');
        statement = args;
        return db.query(...args);
      },
    }, requested);
    assert.ok(statement);
    return { rows, statement };
  }

  const { rows: result, statement } = await run();

  const legacyArgs = [legacySql, [7, 20, 10]];
  const [original] = await db.query(...legacyArgs);
  assert.deepEqual(result, original);
  assert.deepEqual(result.map(row => Number(row.jobId)), Array.from({ length: 20 }, (_, index) => 20 - index));

  async function explain([sql, params]) {
    const [[row]] = await db.query('EXPLAIN ANALYZE ' + sql, params);
    return row.EXPLAIN;
  }
  const legacyPlan = await explain(legacyArgs);
  const plan = await explain(statement);
  t.diagnostic('Legacy: ' + legacyPlan.split('\n')[0]);
  t.diagnostic('Optimized: ' + plan.split('\n')[0]);
  for (const line of plan.split('\n').filter(line => /Materialize|using <auto_key|on d using idx_user/.test(line))) {
    t.diagnostic(line.trim());
  }
  assert.match(plan, /Materialize[^\n]*archived_jobs[^\n]*rows=880 loops=1\)/);
  assert.match(plan, /(?:auto_key[^\n]*source_job_id|[Hh]ash[^\n]*source_job_id)/);
  assert.match(plan, /Index lookup on d using idx_user[^\n]*rows=880 loops=1\)/);
  const timings = [];
  for (let sample = 0; sample < 5; sample++) {
    const start = performance.now();
    assert.deepEqual((await run()).rows, original);
    timings.push(performance.now() - start);
  }
  const median = timings.sort((a, b) => a - b)[2];
  t.diagnostic(`900 jobs / 880 archived, median ${median.toFixed(1)} ms`);
  assert.ok(median < 100, `recovery exceeded 100 ms: ${median.toFixed(1)} ms`);

  await db.query(`
    UPDATE ai_jobs SET options=JSON_OBJECT('wechatDraftDiscarded', '1') WHERE id=16;
    UPDATE ai_jobs SET channel_key='press_release' WHERE id=17;
    UPDATE ai_jobs SET status='cancelled' WHERE id=18;
    UPDATE ai_jobs SET organization_id=11 WHERE id=19;
    INSERT INTO ai_job_batches (id,user_id,unit_id,organization_id,form_snapshot) VALUES
      (21001,7,NULL,10,JSON_OBJECT('eventName','')),
      (21002,7,NULL,10,NULL), (21003,7,NULL,10,NULL),
      (21004,7,NULL,11,NULL), (21005,8,NULL,10,NULL);
    INSERT INTO ai_jobs (id,user_id,batch_id,unit_id,organization_id,channel_key,status) VALUES
      (9007199254740993,7,21001,NULL,10,'wechat_article','failed'),
      (9007199254740994,7,21002,NULL,10,'wechat_article','pending'),
      (9007199254740995,7,21003,NULL,10,'wechat_article','succeeded'),
      (9007199254740996,7,21004,NULL,11,'wechat_article','succeeded'),
      (9007199254740997,8,21005,NULL,10,'wechat_article','succeeded');
    INSERT INTO wechat_compositions (user_id,unit_id,org_id,source_document) VALUES
      (7,20,NULL,JSON_OBJECT('sourceJobId','20')),
      (7,20,NULL,JSON_OBJECT('sourceJobId',20)),
      (7,20,10,JSON_OBJECT('sourceJobId','015')),
      (7,20,10,JSON_OBJECT('sourceJobId',CONCAT('14',REPEAT(' ',40)))),
      (7,20,10,JSON_OBJECT('sourceJobId',CONCAT('13',REPEAT(' ',40),'x'))),
      (7,21,10,JSON_OBJECT('sourceJobId',15)),
      (8,20,10,JSON_OBJECT('sourceJobId',15)),
      (7,20,10,JSON_OBJECT('sourceJobId',NULL)),
      (7,20,10,JSON_OBJECT('manual',true)),
      (7,20,10,NULL),
      (7,NULL,NULL,JSON_OBJECT('sourceJobId','9007199254740994')),
      (7,NULL,10,JSON_OBJECT('sourceJobId',9007199254740995)),
      (7,20,10,JSON_OBJECT('sourceJobId',9007199254740993));
  `);
  const [edited] = await db.query(...legacyArgs);
  assert.deepEqual((await run()).rows, edited);
  assert.deepEqual(edited.map(row => Number(row.jobId)), [15, ...Array.from({ length: 13 }, (_, index) => 13 - index)]);
  const [legacyUnit] = await db.query(legacySql, [7, null, 10]);
  assert.deepEqual((await run({ ...scope, unitId: null })).rows, legacyUnit);
  assert.deepEqual(legacyUnit.map(row => [row.jobId, row.status, row.title]), [['9007199254740993', 'failed', null]]);
  await db.query("INSERT INTO wechat_compositions (user_id,unit_id,org_id,source_document) VALUES (7,20,10,'legacy non-JSON')");
  assert.deepEqual((await run()).rows, edited);
});
