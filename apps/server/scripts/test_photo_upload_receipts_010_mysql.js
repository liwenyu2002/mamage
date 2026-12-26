const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { test } = require('node:test');
const mysql = require('mysql2/promise');
const { mysqlFixtureOptions } = require('../../../scripts/verify-workspace-db.cjs');
const { listMigrationFiles } = require('../lib/migration_files');
const {
  claimPhotoUpload, findPhotoUploadReceipt, finishPhotoUpload, releasePhotoUpload, insertPhotoFull,
} = require('../lib/queries/upload');

const filename = '20261226_010_photo_upload_receipts.sql';
const runMigration = () => promisify(execFile)(process.execPath, [require.resolve('./run_migrations')], { timeout: 15000 });
const access = { projectId: 9, orgId: 2, userId: 7 };
const photo = {
  projectId: access.projectId, orgId: access.orgId, photographerId: access.userId, unitId: 3,
  relPath: '/uploads/fixture.jpg', thumbRel: '/uploads/fixture-thumb.jpg', title: 'Fixture',
  description: '', type: 'normal', originalFilename: 'fixture.jpg',
};
const attempt = (scopeKey, requestHash = 'a'.repeat(64)) => ({ scopeKey, requestHash, leaseToken: randomUUID() });

test('010 migration and upload receipts on isolated MySQL', async t => {
  const options = mysqlFixtureOptions();
  const db = await mysql.createConnection(options);
  t.after(() => db.end());
  const writer = await mysql.createConnection(options);
  t.after(() => writer.end());
  await db.query(`
    CREATE TABLE schema_migrations (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, filename VARCHAR(255) NOT NULL UNIQUE,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE photos (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, uuid CHAR(36), project_id INT,
      timeline_section_id INT, url VARCHAR(100), thumb_url VARCHAR(100), playback_url VARCHAR(100), title VARCHAR(50),
      description TEXT, tags JSON, ai_status VARCHAR(20), ai_error TEXT, type VARCHAR(20), photographer_id INT,
      organization_id INT, unit_id INT, original_filename VARCHAR(100)) ENGINE=InnoDB;
  `);
  const baseline = listMigrationFiles();
  assert.ok(baseline.includes(filename));
  await db.query('INSERT INTO schema_migrations (filename) VALUES ?', [baseline.filter(file => file !== filename).map(file => [file])]);
  const receipt = (scopeKey, overrides) => findPhotoUploadReceipt(db, { scopeKey, ...access, ...overrides });
  const sameUpload = attempt('1'.repeat(64));
  let savedPhotoId;

  await t.test('the real migration runner creates the 010 schema and records it once', async () => {
    assert.match((await runMigration()).stdout, /newly applied: 1,/);
    const [columns] = await db.query(`
      SELECT column_name AS name, column_type AS type, collation_name AS collation, is_nullable AS nullable
      FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'photo_upload_receipts'
      ORDER BY ordinal_position`);
    assert.deepEqual(columns.map(row => [row.name, row.type, row.collation, row.nullable]), [
      ['scope_key', 'char(64)', 'ascii_bin', 'NO'], ['request_hash', 'char(64)', 'ascii_bin', 'NO'],
      ['lease_token', 'char(36)', 'ascii_bin', 'YES'], ['lease_until', 'datetime(6)', null, 'YES'],
      ['photo_id', 'bigint unsigned', null, 'YES'],
    ]);
    const [keys] = await db.query("SHOW INDEX FROM photo_upload_receipts WHERE Key_name = 'PRIMARY'");
    assert.deepEqual(keys.map(row => [row.Column_name, row.Non_unique]), [['scope_key', 0]]);
    assert.match((await runMigration()).stdout, /newly applied: 0,/);
  });

  await t.test('photo and receipt commit together and replay stays bound to its data and access scope', async () => {
    assert.equal(await claimPhotoUpload(db, sameUpload), true);
    assert.equal(await claimPhotoUpload(db, attempt(sameUpload.scopeKey, 'b'.repeat(64))), false);
    await writer.beginTransaction();
    try {
      const { insertId } = await insertPhotoFull(writer, photo);
      assert.equal(await finishPhotoUpload(writer, sameUpload, insertId), true);
      assert.equal((await receipt(sameUpload.scopeKey)).photoId, null, 'receipt is invisible before the photo commits');
      const [[uncommitted]] = await db.query('SELECT COUNT(*) AS total FROM photos WHERE id = ?', [insertId]);
      assert.equal(uncommitted.total, 0);
      await writer.commit();
      savedPhotoId = insertId;
    } catch (error) {
      await writer.rollback();
      throw error;
    }
    assert.equal(await claimPhotoUpload(db, attempt(sameUpload.scopeKey)), false);
    const replay = await receipt(sameUpload.scopeKey);
    assert.equal(replay.requestHash, sameUpload.requestHash);
    assert.equal(replay.photoId, savedPhotoId);
    assert.equal(replay.id, savedPhotoId);
    assert.equal(replay.originalFilename, photo.originalFilename);
    for (const denied of [{ projectId: 10 }, { orgId: 3 }, { userId: 8 }]) {
      assert.equal((await receipt(sameUpload.scopeKey, denied)).id, null);
    }
  });

  await t.test('retry after a lost migration ledger entry preserves completed uploads, even after deleting the photo', async () => {
    await db.query('DELETE FROM schema_migrations WHERE filename = ?', [filename]);
    assert.match((await runMigration()).stdout, /newly applied: 1,/);
    const [[ledger]] = await db.query('SELECT COUNT(*) AS total FROM schema_migrations WHERE filename = ?', [filename]);
    assert.equal(ledger.total, 1);
    assert.equal((await receipt(sameUpload.scopeKey)).id, savedPhotoId);
    await db.query('DELETE FROM photos WHERE id = ?', [savedPhotoId]);
    const replay = await receipt(sameUpload.scopeKey);
    assert.equal(replay.photoId, savedPhotoId);
    assert.equal(replay.id, null);
    assert.equal(await claimPhotoUpload(db, attempt(sameUpload.scopeKey)), false);
  });

  await t.test('two MySQL connections compete for one lease and stale attempts cannot finish or release its successor', async () => {
    assert.notEqual(db.threadId, writer.threadId);
    const scopeKey = '2'.repeat(64);
    const claims = [attempt(scopeKey), attempt(scopeKey)];
    const results = await Promise.all([claimPhotoUpload(db, claims[0]), claimPhotoUpload(writer, claims[1])]);
    assert.equal(results.filter(Boolean).length, 1);
    const winner = claims[results.indexOf(true)];
    const [[claimed]] = await db.query(
      'SELECT lease_token, lease_until > CURRENT_TIMESTAMP(6) AS live FROM photo_upload_receipts WHERE scope_key = ?', [scopeKey]);
    assert.deepEqual(claimed, { lease_token: winner.leaseToken, live: 1 });

    await db.query('UPDATE photo_upload_receipts SET lease_until = CURRENT_TIMESTAMP(6) WHERE scope_key = ?', [scopeKey]);
    assert.equal(await claimPhotoUpload(writer, attempt(scopeKey, 'b'.repeat(64))), false);
    const takeover = attempt(scopeKey);
    assert.equal(await claimPhotoUpload(writer, takeover), true);
    await releasePhotoUpload(db, winner);
    const [[current]] = await db.query('SELECT lease_token FROM photo_upload_receipts WHERE scope_key = ?', [scopeKey]);
    assert.equal(current.lease_token, takeover.leaseToken);

    await writer.beginTransaction();
    try {
      const { insertId } = await insertPhotoFull(writer, photo);
      assert.equal(await finishPhotoUpload(db, winner, insertId), false);
      assert.equal(await finishPhotoUpload(writer, takeover, insertId), true);
      await writer.commit();
      assert.equal((await receipt(scopeKey)).id, insertId);
    } catch (error) {
      await writer.rollback();
      throw error;
    }
    const [[count]] = await db.query('SELECT COUNT(*) AS total FROM photo_upload_receipts WHERE scope_key = ?', [scopeKey]);
    assert.equal(count.total, 1);
  });
});
