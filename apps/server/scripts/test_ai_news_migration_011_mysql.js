const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { test } = require('node:test');
const { promisify } = require('node:util');
const mysql = require('mysql2/promise');
const { mysqlFixtureOptions } = require('../../../scripts/verify-workspace-db.cjs');
const { listMigrationFiles } = require('../lib/migration_files');
const { findNewsJobReceipt, insertNewsJobReceipt } = require('../lib/queries/ai_news');

const filename = '20261226_011_ai_news_dispatch_and_receipts.sql';
const execute = promisify(execFile);
const runMigration = () => execute(process.execPath, [require.resolve('./run_migrations')], { timeout: 15000 });

test('011 preserves dispatch state and enforces receipt uniqueness after a migration replay', async t => {
  const options = mysqlFixtureOptions();
  const db = await mysql.createConnection(options);
  t.after(() => db.end());
  const writer = await mysql.createConnection(options);
  t.after(() => writer.end());

  await db.query(`
    CREATE TABLE ai_jobs (id BIGINT UNSIGNED PRIMARY KEY);
    INSERT INTO ai_jobs VALUES (11);
    CREATE TABLE schema_migrations (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, filename VARCHAR(255) NOT NULL UNIQUE,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP);
  `);
  const files = listMigrationFiles();
  assert.ok(files.includes(filename));
  await db.query('INSERT INTO schema_migrations (filename) VALUES ?', [files.filter(file => file !== filename).map(file => [file])]);
  assert.match((await runMigration()).stdout, /newly applied: 1,/);
  const readDispatch = async () => {
    const [[state]] = await db.query(
      "SELECT DATE_FORMAT(dispatch_started_at, '%Y-%m-%d %H:%i:%s') AS started, failure_code AS failure FROM ai_jobs WHERE id = 11");
    return state;
  };
  assert.deepEqual(await readDispatch(), { started: null, failure: null });
  const dispatch = { started: '2026-01-02 03:04:05', failure: 'dispatch_uncertain' };
  await db.query('UPDATE ai_jobs SET dispatch_started_at = ?, failure_code = ? WHERE id = 11', [dispatch.started, dispatch.failure]);

  const receipt = { userId: 7, operation: 'generate', requestKey: 'Case', organizationId: 2, unitId: null,
    requestHash: 'a'.repeat(64), jobId: 11 };
  const attempts = [receipt, { ...receipt, organizationId: 3, unitId: 4, requestHash: 'b'.repeat(64), jobId: 12 }];
  const results = await Promise.allSettled([
    insertNewsJobReceipt(db, attempts[0]),
    insertNewsJobReceipt(writer, attempts[1]),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'ER_DUP_ENTRY');
  const winner = attempts[results.findIndex(result => result.status === 'fulfilled')];
  const saved = { user_id: winner.userId, organization_id: winner.organizationId, unit_id: winner.unitId,
    request_hash: winner.requestHash, job_id: winner.jobId };
  assert.deepEqual(await findNewsJobReceipt(db, receipt), saved);

  await insertNewsJobReceipt(db, { ...receipt, userId: 8 });
  await insertNewsJobReceipt(db, { ...receipt, operation: 'retry' });
  await insertNewsJobReceipt(db, { ...receipt, requestKey: 'case' });

  assert.match((await runMigration()).stdout, /newly applied: 0,/);
  await db.query('DELETE FROM schema_migrations WHERE filename = ?', [filename]);
  assert.match((await runMigration()).stdout, /newly applied: 1,/);
  assert.deepEqual(await readDispatch(), dispatch);
  assert.deepEqual(await findNewsJobReceipt(db, receipt), saved);
  await assert.rejects(insertNewsJobReceipt(writer, receipt), { code: 'ER_DUP_ENTRY' });
  const [[receipts]] = await db.query('SELECT COUNT(*) AS total FROM ai_news_job_receipts');
  const [[ledger]] = await db.query('SELECT COUNT(*) AS total FROM schema_migrations WHERE filename = ?', [filename]);
  assert.equal(receipts.total, 4);
  assert.equal(ledger.total, 1);
});
