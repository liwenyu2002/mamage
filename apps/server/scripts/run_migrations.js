// scripts/run_migrations.js
// Safe, idempotent SQL migration runner for deployment.
//
// Behavior:
// - Loads .env and DB config via ../db
// - Ensures `schema_migrations` table exists
// - Runs SQL files under scripts/migrations in lexical order
// - Records applied file names, so each file runs once
//
// Usage:
//   node scripts/run_migrations.js

try {
  const path = require('path');
  require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
} catch (e) {}

const fs = require('fs');
const path = require('path');
const { pool } = require('../db');
const { acquireJobLock } = require('../lib/job_lock');

const { MIGRATIONS_DIR, listMigrationFiles } = require('../lib/migration_files');
const ACTIVITY_PROGRESS_MIGRATION = '20261226_014_activity_web_progress.sql';

function splitStatements(sqlText) {
  // Remove block comments first.
  let s = String(sqlText || '').replace(/\/\*[\s\S]*?\*\//g, '');
  // Remove line comments that start a line.
  s = s
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*--.*$/, '').replace(/^\s*#.*$/, ''))
    .join('\n');

  // Compound MySQL statements use an explicit DELIMITER, as in the mysql CLI.
  const sections = s.split(/^[ \t]*DELIMITER[ \t]+(\S+)[ \t]*$/gim);
  const statements = sections[0].split(/;\s*(?:\r?\n|$)/);
  for (let i = 1; i < sections.length; i += 2) {
    const delimiter = sections[i];
    statements.push(...sections[i + 1].split(delimiter === ';' ? /;\s*(?:\r?\n|$)/ : delimiter));
  }
  return statements
    .map((x) => x.trim())
    .filter(Boolean);
}

async function ensureMigrationsTable(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      filename VARCHAR(255) NOT NULL,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_schema_migrations_filename (filename)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);
}

async function listApplied(conn) {
  const [rows] = await conn.query('SELECT filename FROM schema_migrations');
  return new Set((rows || []).map((r) => r.filename));
}

async function activityProgressResumeOffset(conn, statements) {
  if (statements.length !== 4) throw Error('Unexpected 014 statement count');

  const incompatible = name => Error(`Incompatible 014 definition: ${name}`);
  const [columns] = await conn.query(`
    SELECT TABLE_NAME AS tableName, COLUMN_NAME AS name, COLUMN_TYPE AS type,
           IS_NULLABLE AS nullable, COLUMN_DEFAULT AS defaultValue, EXTRA AS extra
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND (
      (TABLE_NAME = 'photos' AND COLUMN_NAME = 'activity_media_version') OR
      (TABLE_NAME = 'activity_web_polls' AND COLUMN_NAME IN ('last_visual_at', 'last_visual_photo'))
    )`);
  for (const column of columns) {
    if (column.type !== 'bigint unsigned' || column.nullable !== 'NO'
        || String(column.defaultValue) !== '0' || column.extra !== '') {
      throw incompatible(`${column.tableName}.${column.name}`);
    }
  }

  const [index] = await conn.query(`
    SELECT SEQ_IN_INDEX AS position, COLUMN_NAME AS name, NON_UNIQUE AS nonUnique,
           COLLATION AS direction, SUB_PART AS prefixLength, INDEX_TYPE AS type, IS_VISIBLE AS visible
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'photos'
      AND INDEX_NAME = 'ix_photo_activity_media_version'
    ORDER BY SEQ_IN_INDEX`);
  const expectedKeys = ['project_id', 'activity_media_version'];
  if (index.length && (index.length !== expectedKeys.length || index.some((key, i) =>
    key.position !== i + 1 || key.name !== expectedKeys[i] || key.nonUnique !== 1
    || key.direction !== 'A' || key.prefixLength !== null || key.type !== 'BTREE' || key.visible !== 'YES'))) {
    throw incompatible('photos.ix_photo_activity_media_version');
  }

  const [triggers] = await conn.query(`
    SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tableName, EVENT_MANIPULATION AS event,
           ACTION_TIMING AS timing, ACTION_ORIENTATION AS orientation, ACTION_STATEMENT AS body
    FROM information_schema.TRIGGERS
    WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN ('activity_web_media_insert', 'activity_web_media_update')`);
  const triggerPresent = ['INSERT', 'UPDATE'].map((event, i) => {
    const name = 'activity_web_media_' + event.toLowerCase();
    const header = `CREATE TRIGGER ${name} BEFORE ${event} ON photos FOR EACH ROW\n`;
    const statement = statements[i + 2];
    if (!statement.startsWith(header)) throw Error(`Unexpected 014 statement for ${name}`);
    const trigger = triggers.find(row => row.name === name);
    if (!trigger) return false;
    if (trigger.tableName !== 'photos' || trigger.event !== event || trigger.timing !== 'BEFORE'
        || trigger.orientation !== 'ROW' || trigger.body.trim() !== statement.slice(header.length).trim()) {
      throw incompatible(name);
    }
    return true;
  });

  const photoColumn = columns.some(column => column.tableName === 'photos');
  const pollColumnCount = columns.filter(column => column.tableName === 'activity_web_polls').length;
  if (photoColumn !== Boolean(index.length) || pollColumnCount === 1) {
    throw Error('Incomplete 014 ALTER TABLE: expected all or none of the objects in each statement');
  }
  // MySQL commits each DDL separately. Only an exact, ordered prefix can be resumed.
  const applied = [photoColumn, pollColumnCount === 2, ...triggerPresent];
  const firstMissing = applied.indexOf(false);
  if (firstMissing === -1) return applied.length;
  if (applied.slice(firstMissing).some(Boolean)) throw Error('Out-of-order 014 schema objects');
  return firstMissing;
}

async function applyOne(conn, filename) {
  const fullPath = path.join(MIGRATIONS_DIR, filename);
  const sql = fs.readFileSync(fullPath, 'utf8');
  const statements = splitStatements(sql);
  try {
    await conn.beginTransaction();
    const offset = filename === ACTIVITY_PROGRESS_MIGRATION ? await activityProgressResumeOffset(conn, statements) : 0;
    for (const stmt of statements.slice(offset)) {
      await conn.query(stmt);
    }
    await conn.query('INSERT INTO schema_migrations (filename) VALUES (?)', [filename]);
    await conn.commit();
    console.log(`[migrate] applied: ${filename} (${statements.length} statements)`);
  } catch (err) {
    await conn.rollback();
    throw new Error(`migration failed (${filename}): ${err && err.message ? err.message : err}`);
  }
}

async function main() {
  let lock;
  try {
    const [[{ database }]] = await pool.query('SELECT DATABASE() AS `database`');
    lock = await acquireJobLock(pool, 'schema-migrations:' + database, 30);
    if (!lock) throw Error('Another migration runner still holds the database lock');
    const conn = lock.connection;
    await ensureMigrationsTable(conn);
    const files = listMigrationFiles();
    const applied = await listApplied(conn);

    if (files.length === 0) {
      console.log('[migrate] no migration files found');
      return;
    }

    let appliedCount = 0;
    for (const file of files) {
      if (applied.has(file)) {
        console.log(`[migrate] already applied: ${file}`);
        continue;
      }
      await applyOne(conn, file);
      appliedCount += 1;
    }

    console.log(`[migrate] done. newly applied: ${appliedCount}, total files: ${files.length}`);
  } finally {
    try {
      await lock?.release();
    } finally {
      await pool.end();
    }
  }
}

if (require.main === module) main().catch((err) => {
  console.error('[migrate] failed:', err && err.stack ? err.stack : err);
  process.exit(1);
});
module.exports = { listMigrationFiles, splitStatements };

