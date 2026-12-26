const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { test } = require('node:test');
const mysql = require('mysql2/promise');
const { mysqlFixtureOptions } = require('../../../scripts/verify-workspace-db.cjs');
const { listMigrationFiles } = require('../lib/migration_files');

const filename = '20261226_009_ai_news_receipts_and_scope.sql';
const baseline = listMigrationFiles().filter(file => file !== filename);
const execute = promisify(execFile);
const runMigration = () => execute(process.execPath, [require.resolve('./run_migrations')], { timeout: 15000 });

async function fixture(t) {
  const db = await mysql.createConnection(mysqlFixtureOptions());
  t.after(() => db.end());
  await db.query(`
    DROP TABLE IF EXISTS ai_job_batches, ai_jobs, organization_units, users, schema_migrations;
    CREATE TABLE organization_units (id INT UNSIGNED PRIMARY KEY, organization_id INT UNSIGNED NOT NULL);
    CREATE TABLE users (id BIGINT PRIMARY KEY, organization_id INT UNSIGNED NOT NULL);
    CREATE TABLE ai_job_batches (id BIGINT PRIMARY KEY, user_id BIGINT, unit_id INT UNSIGNED, form_snapshot JSON);
    CREATE TABLE ai_jobs (id BIGINT PRIMARY KEY, user_id BIGINT, unit_id INT UNSIGNED, batch_id BIGINT, prompt_text TEXT);
    CREATE TABLE schema_migrations (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, filename VARCHAR(255) NOT NULL UNIQUE,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO organization_units VALUES (31,3),(41,4);
    INSERT INTO users VALUES (7,4);
    INSERT INTO ai_job_batches VALUES (1,7,31,JSON_OBJECT('draft','historical org 3')),
      (2,7,NULL,JSON_OBJECT('draft','unassigned')),(3,7,999,JSON_OBJECT('draft','unknown unit'));
    INSERT INTO ai_jobs VALUES (11,7,31,1,'historical org 3'),
      (12,7,NULL,2,'unassigned'),(13,7,999,3,'unknown unit'),(14,7,41,NULL,'historical org 4');
  `);
  await db.query('INSERT INTO schema_migrations (filename) VALUES ?', [baseline.map(file => [file])]);
  return db;
}

async function receiptCount(db) {
  const [[row]] = await db.query('SELECT COUNT(*) AS count FROM schema_migrations WHERE filename = ?', [filename]);
  return row.count;
}

async function assertHistoricalScope(db) {
  const [batches] = await db.query('SELECT id, organization_id FROM ai_job_batches WHERE id <= 3 ORDER BY id');
  const [jobs] = await db.query('SELECT id, organization_id FROM ai_jobs WHERE id <= 14 ORDER BY id');
  assert.deepEqual(batches.map(row => [row.id, row.organization_id]), [[1, 3], [2, null], [3, null]]);
  assert.deepEqual(jobs.map(row => [row.id, row.organization_id]), [[11, 3], [12, null], [13, null], [14, 4]]);
  const [visible] = await db.query(`SELECT b.id FROM ai_job_batches b
    JOIN users u ON u.id = b.user_id AND u.organization_id = b.organization_id WHERE b.id <= 3`);
  assert.deepEqual(visible, [], 'current owner organization must not inherit historical drafts');
}

test('009 adds the scope and receipt schema, then skips an already recorded migration', async t => {
  const db = await fixture(t);
  assert.match((await runMigration()).stdout, /newly applied: 1,/);
  await assertHistoricalScope(db);
  await db.query("UPDATE ai_job_batches SET client_request_id = 'Case' WHERE id = 1");
  await db.query("UPDATE ai_job_batches SET client_request_id = 'case' WHERE id = 2");
  await assert.rejects(db.query("UPDATE ai_job_batches SET client_request_id = 'Case' WHERE id = 3"), { code: 'ER_DUP_ENTRY' });
  const [[job]] = await db.query('SELECT retry_count FROM ai_jobs WHERE id = 11');
  assert.equal(job.retry_count, 0);
  assert.match((await runMigration()).stdout, /newly applied: 0,/);
  assert.equal(await receiptCount(db), 1);
});

test('009 resumes after committed DDL, partial backfill or a lost migration receipt', async t => {
  const db = await fixture(t);
  await db.query(`
    ALTER TABLE ai_job_batches ADD COLUMN organization_id INT UNSIGNED NULL,
      ADD COLUMN client_request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
      ADD COLUMN request_hash CHAR(64) CHARACTER SET ascii NULL,
      ADD UNIQUE KEY uq_ai_news_batch_receipt (user_id, client_request_id);
    ALTER TABLE ai_jobs ADD COLUMN retry_count INT UNSIGNED NOT NULL DEFAULT 0;
    UPDATE ai_job_batches SET organization_id = 3 WHERE id = 1;
    UPDATE ai_jobs SET retry_count = 2 WHERE id = 11;
  `);
  await runMigration();
  await assertHistoricalScope(db);

  // Preserve existing new-format records even when a verified legacy workspace has no unit.
  await db.query(`INSERT INTO ai_job_batches (id,user_id,unit_id,organization_id,client_request_id,request_hash)
    VALUES (5,7,NULL,4,'existing',REPEAT('a',64));
    DELETE FROM schema_migrations WHERE filename = ?`, [filename]);
  assert.match((await runMigration()).stdout, /newly applied: 1,/);
  await assertHistoricalScope(db);
  const [[existing]] = await db.query('SELECT organization_id, client_request_id, request_hash FROM ai_job_batches WHERE id = 5');
  assert.deepEqual(existing, { organization_id: 4, client_request_id: 'existing', request_hash: 'a'.repeat(64) });
  const [[job]] = await db.query('SELECT retry_count FROM ai_jobs WHERE id = 11');
  assert.equal(job.retry_count, 2);
  assert.equal(await receiptCount(db), 1);
});

test('009 rejects drift in column types, defaults and the receipt index before applying DDL', async t => {
  const db = await fixture(t);
  const cases = [
    ['ai_job_batches', 'organization_id', 'ADD COLUMN organization_id INT NULL',
      /009_incompatible_ai_job_batches_organization_id/],
    ['ai_job_batches', 'client_request_id', 'ADD COLUMN client_request_id VARCHAR(64) CHARACTER SET ascii NULL',
      /009_incompatible_ai_job_batches_client_request_id/],
    ['ai_job_batches', 'request_hash', 'ADD COLUMN request_hash VARCHAR(64) CHARACTER SET ascii NULL',
      /009_incompatible_ai_job_batches_request_hash/],
    ['ai_jobs', 'organization_id', 'ADD COLUMN organization_id BIGINT UNSIGNED NULL',
      /009_incompatible_ai_jobs_organization_id/],
    ['ai_jobs', 'retry_count', 'ADD COLUMN retry_count INT UNSIGNED NOT NULL DEFAULT 1',
      /009_incompatible_ai_jobs_retry_count/],
    ['ai_job_batches', null, 'ADD UNIQUE KEY uq_ai_news_batch_receipt (client_request_id, user_id)',
      /009_incompatible_uq_ai_news_batch_receipt/],
  ];
  for (const [table, column, alter, error] of cases) {
    if (!column) await db.query('ALTER TABLE ai_job_batches ADD COLUMN client_request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL');
    await db.query(`ALTER TABLE ${table} ${alter}`);
    await assert.rejects(runMigration, failure => error.test(failure.stderr));
    assert.equal(await receiptCount(db), 0);
    const [columns] = await db.query(`SELECT table_name AS tableName, column_name AS columnName FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name IN ('ai_job_batches','ai_jobs')
      AND column_name IN ('organization_id','client_request_id','request_hash','retry_count')`);
    assert.deepEqual(columns.map(row => [row.tableName, row.columnName]), [[table, column || 'client_request_id']]);
    if (column) await db.query(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    else await db.query('ALTER TABLE ai_job_batches DROP KEY uq_ai_news_batch_receipt, DROP COLUMN client_request_id');
  }
});

test('009 refuses contradictory existing organization values before either backfill', async t => {
  const db = await fixture(t);
  await db.query(`ALTER TABLE ai_job_batches ADD COLUMN organization_id INT UNSIGNED NULL;
    ALTER TABLE ai_jobs ADD COLUMN organization_id INT UNSIGNED NULL;
    UPDATE ai_job_batches SET organization_id = 4 WHERE id = 1`);
  await assert.rejects(runMigration, failure => /009_conflicting_ai_job_batches_organization_id/.test(failure.stderr));
  assert.equal(await receiptCount(db), 0);

  await db.query('UPDATE ai_job_batches SET organization_id = NULL; UPDATE ai_jobs SET organization_id = 4 WHERE id = 11');
  await assert.rejects(runMigration, failure => /009_conflicting_ai_jobs_organization_id/.test(failure.stderr));
  assert.equal(await receiptCount(db), 0);
  const [[batch]] = await db.query('SELECT organization_id FROM ai_job_batches WHERE id = 1');
  const [[otherJob]] = await db.query('SELECT organization_id FROM ai_jobs WHERE id = 14');
  assert.equal(batch.organization_id, null);
  assert.equal(otherJob.organization_id, null);

  await db.query('UPDATE ai_jobs SET organization_id = NULL WHERE id = 11');
  await runMigration();
  await assertHistoricalScope(db);
});

test('009 rolls back the first backfill if updating the second table fails', async t => {
  const db = await fixture(t);
  await db.query(`ALTER TABLE ai_jobs ADD COLUMN organization_id INT UNSIGNED NULL,
    ADD CONSTRAINT reject_news009_fixture_scope CHECK (organization_id IS NULL OR organization_id <> 3)`);
  await assert.rejects(runMigration, failure => /reject_news009_fixture_scope/.test(failure.stderr));
  assert.equal(await receiptCount(db), 0);
  const [[batch]] = await db.query('SELECT organization_id FROM ai_job_batches WHERE id = 1');
  const [[job]] = await db.query('SELECT organization_id FROM ai_jobs WHERE id = 11');
  assert.equal(batch.organization_id, null);
  assert.equal(job.organization_id, null);

  await db.query('ALTER TABLE ai_jobs DROP CHECK reject_news009_fixture_scope');
  await runMigration();
  await assertHistoricalScope(db);
  assert.equal(await receiptCount(db), 1);
});
