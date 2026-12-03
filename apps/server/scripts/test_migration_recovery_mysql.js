const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

if (process.env.DB_HOST !== '127.0.0.1' || !process.env.DB_NAME?.endsWith('_workspace_test')) {
  throw Error('Use the disposable workspace database');
}
const { pool } = require('../db');
const files = ['20261202_001_photo_metadata_sources.sql', '20261203_003_wechat_archive_revision.sql', '20261203_005_photo_copy_origin.sql'];
const execute = promisify(execFile);
const runMigrations = () => execute(process.execPath, [require.resolve('./run_migrations')], {
  timeout: 30000, env: { ...process.env, DB_CONNECTION_LIMIT: '1' },
});

async function main() {
  const [photo] = await pool.query("INSERT INTO photos (uuid,organization_id,url,description_source,tags_source,copy_origin_id) VALUES(UUID(),1,'/fixture.jpg','editor','ai',42)");
  const [draft] = await pool.query("INSERT INTO wechat_compositions (user_id,name,doc,edit_revision,preview_meta,is_backup) VALUES(1,'fixture','{}',7,JSON_OBJECT('cover',42),1)");
  try {
    // MySQL already committed the ALTERs when the process lost its ledger writes.
    await pool.query('DELETE FROM schema_migrations WHERE filename IN (?)', [files]);
    const runners = await Promise.all([runMigrations(), runMigrations()]);
    const counts = runners.map(({stdout}) => Number(stdout.match(/newly applied: (\d+),/)[1])).sort();
    assert.deepEqual(counts, [0, 3], 'One runner recovers all receipts and the other observes its result');
    const [receipts] = await pool.query('SELECT filename FROM schema_migrations WHERE filename IN (?) ORDER BY filename', [files]);
    assert.deepEqual(receipts.map(row => row.filename), files);
    const [[source]] = await pool.query('SELECT description_source,tags_source,copy_origin_id FROM photos WHERE id=?', [photo.insertId]);
    assert.deepEqual(source, { description_source: 'editor', tags_source: 'ai', copy_origin_id: 42 });
    const [[saved]] = await pool.query('SELECT edit_revision,preview_meta,is_backup FROM wechat_compositions WHERE id=?', [draft.insertId]);
    assert.deepEqual(saved, { edit_revision: 7, preview_meta: { cover: 42 }, is_backup: 1 });

    await pool.query('DELETE FROM schema_migrations WHERE filename=?', [files[2]]);
    await pool.query('ALTER TABLE photos MODIFY copy_origin_id INT NULL');
    await assert.rejects(runMigrations, /migration failed.*20261203_005/);
    const [mismatch] = await pool.query('SELECT filename FROM schema_migrations WHERE filename=?', [files[2]]);
    assert.equal(mismatch.length, 0, 'A mismatched existing definition is never certified');
    await pool.query('ALTER TABLE photos MODIFY copy_origin_id INT UNSIGNED NULL');
    await runMigrations();
    console.log('Migration recovery retained photo and draft values and refused an incompatible column');
  } finally {
    await pool.query('DELETE FROM wechat_compositions WHERE id=?', [draft.insertId]);
    await pool.query('DELETE FROM photos WHERE id=?', [photo.insertId]);
  }
}
main().catch(error => { console.error(error.stderr || error.message); process.exitCode = 1; })
  .finally(() => pool.end());
