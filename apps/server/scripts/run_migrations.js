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

async function applyOne(conn, filename) {
  const fullPath = path.join(MIGRATIONS_DIR, filename);
  const sql = fs.readFileSync(fullPath, 'utf8');
  const statements = splitStatements(sql);
  try {
    await conn.beginTransaction();
    for (const stmt of statements) {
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

