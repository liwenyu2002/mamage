const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

if (process.env.DB_HOST !== '127.0.0.1' || !process.env.DB_NAME?.endsWith('_workspace_test')) {
  throw Error('Use the disposable workspace database');
}
const { pool } = require('../db');
const files = ['20261202_001_photo_metadata_sources.sql', '20261203_003_wechat_archive_revision.sql', '20261203_005_photo_copy_origin.sql'];
const execute = promisify(execFile);
const runMigrations = (...args) => execute(process.execPath, [require.resolve('./run_migrations'), ...args], {
  timeout: 30000, env: { ...process.env, DB_CONNECTION_LIMIT: '1' },
});

async function verifyVideoPublicationsUpgrade() {
  const { videoPublications015, videoPublicationsState } = require('./video-publications-schema.cjs');
  const ddl = readFileSync(path.join(__dirname, 'migrations', videoPublications015), 'utf8');
  const forget = () => pool.query('DELETE FROM schema_migrations WHERE filename = ?', [videoPublications015]);
  const state = async () => (await pool.query(videoPublicationsState))[0][0].state;
  const [project] = await pool.query("INSERT INTO video_projects (user_id,name,project_json) VALUES (1,'015 fixture','{}')");
  try {
    assert.equal(await state(), 'verified', 'fresh bootstrap includes 015');
    await pool.query('DROP TABLE video_publications');
    await forget();
    assert.equal(await state(), 'not-installed');
    assert.match((await runMigrations('--verify-schema')).stdout, /015\): not-installed/);
    assert.match((await runMigrations()).stdout, /newly applied: 1,/);
    const id = project.insertId;
    await pool.query("INSERT INTO video_publications (project_id,platform,revision,draft_json) VALUES (?,'wechat',1,'draft')", [id]);
    await pool.query('INSERT INTO video_publications (project_id,render_job_id,platform,revision,draft_json) VALUES ?', [
      [[id,7,'wechat',2,'export'], [id,0,'WECHAT',1,'distinct platform']],
    ]);
    await assert.rejects(pool.query("INSERT INTO video_publications (project_id,platform,revision,draft_json) VALUES (?,'wechat',1,'duplicate')", [id]),
      { code: 'ER_DUP_ENTRY' });
    await assert.rejects(pool.query("INSERT INTO video_publications (project_id,platform,revision,draft_json) VALUES (0,'wechat',1,'orphan')"),
      { code: 'ER_NO_REFERENCED_ROW_2' });
    await forget();
    assert.equal(await state(), 'incomplete');
    await assert.rejects(runMigrations('--verify-schema'), /015_video_publications/);
    assert.match((await runMigrations()).stdout, /newly applied: 1,/);
    const [rows] = await pool.query('SELECT render_job_id,platform,draft_json FROM video_publications WHERE project_id=? ORDER BY render_job_id,platform', [id]);
    assert.deepEqual(rows.map(row => [Number(row.render_job_id),row.platform,row.draft_json]), [[0,'WECHAT','distinct platform'],[0,'wechat','draft'],[7,'wechat','export']]);
    await pool.query('DELETE FROM video_projects WHERE id=?', [id]);
    const [[{ count }]] = await pool.query('SELECT COUNT(*) AS count FROM video_publications WHERE project_id=?', [id]);
    assert.equal(count, 0);

    await pool.query('ALTER TABLE video_publications DROP FOREIGN KEY fk_video_publications_project');
    await assert.rejects(runMigrations('--verify-schema'), /015_video_publications/);
    await forget();
    await assert.rejects(runMigrations(), /Incompatible migration schema: video_publications/);
    assert.equal(await state(), 'incomplete');
    await pool.query('DROP TABLE video_publications');
    await pool.query(ddl);
    await runMigrations();
    assert.equal(await state(), 'verified');
    console.log('015 fresh install, old project upgrade, receipt recovery and cascades passed');
  } finally {
    await pool.query('DELETE FROM video_projects WHERE id=?', [project.insertId]);
  }
}

async function verifyMigrationSchemaContracts() {
  const cases = [
    {
      filename: '20261226_009_ai_news_receipts_and_scope.sql',
      corrupt: 'ALTER TABLE ai_jobs MODIFY retry_count INT UNSIGNED NOT NULL DEFAULT 1',
      repair: 'ALTER TABLE ai_jobs MODIFY retry_count INT UNSIGNED NOT NULL DEFAULT 0',
      appliedError: /ai_jobs\.retry_count/, pendingError: /009_incompatible_ai_jobs_retry_count/,
    },
    {
      filename: '20261226_010_photo_upload_receipts.sql',
      corrupt: 'ALTER TABLE photo_upload_receipts MODIFY lease_until DATETIME NULL',
      repair: 'ALTER TABLE photo_upload_receipts MODIFY lease_until DATETIME(6) NULL',
      appliedError: /photo_upload_receipts\.lease_until/,
    },
    {
      filename: '20261226_011_ai_news_dispatch_and_receipts.sql',
      corrupt: 'ALTER TABLE ai_jobs MODIFY failure_code VARCHAR(1) NULL',
      repair: 'ALTER TABLE ai_jobs MODIFY failure_code VARCHAR(32) NULL',
      appliedError: /ai_jobs\.failure_code/,
    },
    {
      filename: '20261226_011_ai_news_dispatch_and_receipts.sql',
      corrupt: 'ALTER TABLE ai_news_job_receipts DROP PRIMARY KEY, ADD PRIMARY KEY (user_id, request_key)',
      repair: 'ALTER TABLE ai_news_job_receipts DROP PRIMARY KEY, ADD PRIMARY KEY (user_id, operation, request_key)',
      appliedError: /ai_news_job_receipts\.PRIMARY/,
    },
    {
      filename: '20261226_012_activity_article_images.sql',
      corrupt: 'ALTER TABLE activity_article_archive_images DROP FOREIGN KEY fk_activity_archive_image',
      repair: `ALTER TABLE activity_article_archive_images ADD CONSTRAINT fk_activity_archive_image
        FOREIGN KEY (asset_id) REFERENCES activity_article_archives(asset_id) ON DELETE CASCADE`,
      appliedError: /activity_article_archive_images\.fk_activity_archive_image/,
    },
    {
      filename: '20261229_018_library_transfer_audit.sql',
      corrupt: 'ALTER TABLE library_transfer_audit DROP INDEX ix_library_org',
      repair: 'ALTER TABLE library_transfer_audit ADD KEY ix_library_org (organization_id, operation, started_at)',
      appliedError: /library_transfer_audit\.ix_library_org/,
    },
  ];
  assert.match((await runMigrations('--verify-schema')).stdout, /verified: 009–012 and 014/);
  for (const { filename, corrupt, repair, appliedError, pendingError = appliedError } of cases) {
    await pool.query(corrupt);
    try {
      await assert.rejects(runMigrations('--verify-schema'), error => appliedError.test(error.stderr));
      const [oldReceipt] = await pool.query('SELECT filename FROM schema_migrations WHERE filename = ?', [filename]);
      assert.equal(oldReceipt.length, 1);
      await pool.query('DELETE FROM schema_migrations WHERE filename = ?', [filename]);
      await assert.rejects(runMigrations(), error => pendingError.test(error.stderr));
      const [falseReceipt] = await pool.query('SELECT filename FROM schema_migrations WHERE filename = ?', [filename]);
      assert.equal(falseReceipt.length, 0);
    } finally {
      await pool.query(repair);
    }
    assert.match((await runMigrations()).stdout, /newly applied: 1,/);
  }
  assert.match((await runMigrations('--verify-schema')).stdout, /verified: 009–012 and 014/);
  console.log('009–012 refuse incompatible existing objects with or without migration receipts');
}

async function verifyActivityProgressRecovery() {
  const filename = '20261226_014_activity_web_progress.sql';
  const { splitStatements } = require('./run_migrations');
  const statements = splitStatements(readFileSync(path.join(__dirname, 'migrations', filename), 'utf8'));
  assert.equal(statements.length, 4);
  const [project] = await pool.query("INSERT INTO projects (uuid,name,organization_id) VALUES(UUID(),'014 fixture',1)");
  const projectId = project.insertId;
  const baseVersion = 4_000_000_000_000;
  const forgetReceipt = () => pool.query('DELETE FROM schema_migrations WHERE filename = ?', [filename]);
  async function assertReceipt(expected) {
    const [rows] = await pool.query('SELECT filename FROM schema_migrations WHERE filename = ?', [filename]);
    assert.equal(rows.length, expected);
  }
  async function lastPhotoVersion(id) {
    const [[row]] = await pool.query('SELECT activity_media_version AS version FROM photos WHERE id = ?', [id]);
    return Number(row.version);
  }
  async function rejectSchema(expected) {
    await forgetReceipt();
    await assert.rejects(runMigrations, error => {
      assert.match(error.stderr, /migration failed \(20261226_014/);
      assert.match(error.stderr, expected);
      return true;
    });
    await assertReceipt(0);
  }
  try {
    for (let offset = 0; offset <= statements.length; offset++) {
      await forgetReceipt();
      await pool.query('DROP TRIGGER activity_web_media_update');
      await pool.query('DROP TRIGGER activity_web_media_insert');
      await pool.query('ALTER TABLE activity_web_polls DROP COLUMN last_visual_at, DROP COLUMN last_visual_photo');
      await pool.query('ALTER TABLE photos DROP INDEX ix_photo_activity_media_version, DROP COLUMN activity_media_version');
      for (const statement of statements.slice(0, offset)) await pool.query(statement);
      const [photo] = await pool.query(
        "INSERT INTO photos (uuid,project_id,organization_id,url) VALUES(UUID(),?,1,'/before.jpg')", [projectId]);
      await pool.query(`INSERT INTO activity_web_polls
        (scope_key,project_id,event_id,fingerprint,next_run,quota_day,quota_used)
        VALUES ('014',?,0,REPEAT('a',64),42,'2026-01-01',7)`, [projectId]);
      if (offset >= 1) {
        await pool.query('UPDATE photos SET activity_media_version = ? WHERE id = ?', [baseVersion, photo.insertId]);
      }
      if (offset >= 2) {
        await pool.query("UPDATE activity_web_polls SET last_visual_at = 30, last_visual_photo = 11 WHERE scope_key = '014'");
      }
      try {
        assert.match((await runMigrations()).stdout, /newly applied: 1,/);
        await assertReceipt(1);
        const savedVersion = offset ? baseVersion : 0;
        assert.equal(await lastPhotoVersion(photo.insertId), savedVersion);
        const [[poll]] = await pool.query(`SELECT next_run,quota_used,last_visual_at,last_visual_photo
          FROM activity_web_polls WHERE scope_key = '014'`);
        assert.deepEqual(Object.values(poll).map(Number), [42, 7, offset >= 2 ? 30 : 0, offset >= 2 ? 11 : 0]);
        await pool.query("UPDATE photos SET title='metadata only' WHERE id=?", [photo.insertId]);
        assert.equal(await lastPhotoVersion(photo.insertId), savedVersion);
        await pool.query("UPDATE photos SET url='/BEFORE.jpg' WHERE id=?", [photo.insertId]);
        assert.ok(await lastPhotoVersion(photo.insertId) > savedVersion);
        const [inserted] = await pool.query(
          "INSERT INTO photos (uuid,project_id,organization_id,url) VALUES(UUID(),?,1,'/after.jpg')", [projectId]);
        assert.ok(await lastPhotoVersion(inserted.insertId) > 0);
      } finally {
        await pool.query('DELETE FROM photos WHERE project_id = ?', [projectId]);
        await pool.query('DELETE FROM activity_web_polls WHERE project_id = ?', [projectId]);
      }
    }

    await pool.query('ALTER TABLE activity_web_polls ALTER last_visual_at SET DEFAULT 19');
    await rejectSchema(/Incompatible 014 definition: activity_web_polls\.last_visual_at/);
    await pool.query('ALTER TABLE activity_web_polls ALTER last_visual_at SET DEFAULT 0');

    await pool.query('ALTER TABLE activity_web_polls DROP COLUMN last_visual_photo');
    await rejectSchema(/Incomplete 014 ALTER TABLE/);
    await pool.query('ALTER TABLE activity_web_polls ADD COLUMN last_visual_photo BIGINT UNSIGNED NOT NULL DEFAULT 0');

    await pool.query('ALTER TABLE photos ALTER INDEX ix_photo_activity_media_version INVISIBLE');
    await rejectSchema(/Incompatible 014 definition: photos\.ix_photo_activity_media_version/);
    await pool.query('ALTER TABLE photos ALTER INDEX ix_photo_activity_media_version VISIBLE');

    await pool.query('DROP TRIGGER activity_web_media_insert');
    await pool.query('CREATE TRIGGER activity_web_media_insert BEFORE INSERT ON photos FOR EACH ROW SET NEW.activity_media_version = 0');
    await rejectSchema(/Incompatible 014 definition: activity_web_media_insert/);
    await pool.query('DROP TRIGGER activity_web_media_insert');
    await rejectSchema(/Out-of-order 014 schema objects/);
    await pool.query(statements[2]);

    assert.match((await runMigrations()).stdout, /newly applied: 1,/);
    assert.match((await runMigrations()).stdout, /newly applied: 0,/);
    await assertReceipt(1);
    console.log('014 recovered all four interrupted prefixes and rejected incompatible schema objects');
  } finally {
    await pool.query('DELETE FROM photos WHERE project_id = ?', [projectId]);
    await pool.query('DELETE FROM projects WHERE id = ?', [projectId]);
  }
}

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
  await verifyActivityProgressRecovery();
  await verifyMigrationSchemaContracts();
  await verifyVideoPublicationsUpgrade();
}
main().catch(error => { console.error(error.stderr || error.message); process.exitCode = 1; })
  .finally(() => pool.end());
