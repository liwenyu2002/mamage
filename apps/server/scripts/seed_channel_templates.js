// Run after migrations. This initializes a fresh table and preserves any existing configuration.
// Pass --check to read persisted channel status without local fallback or writes.
const { BUILTIN_TEMPLATES } = require('../lib/channel_templates');
const { acquireJobLock } = require('../lib/job_lock');

async function checkChannelTemplates(pool) {
  const [rows] = await pool.query(
    'SELECT channel_key, version, is_active FROM channel_templates ORDER BY channel_key, version DESC');
  const latestByKey = new Map();
  for (const row of rows) {
    if (!latestByKey.has(row.channel_key)) latestByKey.set(row.channel_key, row);
  }
  const enabledKeys = [...latestByKey.values()].filter(row => Number(row.is_active) === 1).map(row => row.channel_key);
  return { status: enabledKeys.length ? 'active' : rows.length ? 'all_disabled' : 'empty',
    totalRows: rows.length, enabledKeys };
}

async function seedChannelTemplates(pool) {
  const [[{ database_name: databaseName }]] = await pool.query('SELECT DATABASE() AS database_name');
  if (!databaseName) throw new Error('No database selected for channel initialization');
  const lock = await acquireJobLock(pool, `channel-templates-seed:${databaseName}`, 30);
  if (!lock) throw new Error('Channel template initialization lock timed out');

  const { connection } = lock;
  try {
    // The advisory lock serializes initializers. The locking read at REPEATABLE READ
    // also locks the empty primary-key range against inserts from other writers.
    await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await connection.beginTransaction();
    try {
      const [rows] = await connection.query('SELECT id FROM channel_templates ORDER BY id LIMIT 1 FOR UPDATE');
      let inserted = 0;
      if (!rows.length) {
        const values = BUILTIN_TEMPLATES.map(template => [
          template.channel_key, template.name, template.version, JSON.stringify(template.output_schema),
          JSON.stringify(template.prompt_fragments), template.render_target, template.default_max_tokens, template.is_active,
        ]);
        const [result] = await connection.query(
          `INSERT INTO channel_templates
             (channel_key, name, version, output_schema, prompt_fragments, render_target, default_max_tokens, is_active)
           VALUES ?`, [values]);
        inserted = result.affectedRows;
      }
      await connection.commit();
      return inserted;
    } catch (error) {
      try { await connection.rollback(); }
      catch { connection.destroy(); }
      throw error;
    }
  } finally {
    await lock.release();
  }
}

async function main(args) {
  const check = args.length === 1 && args[0] === '--check';
  if (args.length && !check) throw new Error('Usage: node scripts/seed_channel_templates.js [--check]');
  require('dotenv').config({ path: require('node:path').resolve(__dirname, '..', '.env') });
  const { pool } = require('../db');
  try {
    if (check) console.log(JSON.stringify(await checkChannelTemplates(pool)));
    else console.log(`[seed_channel_templates] inserted: ${await seedChannelTemplates(pool)}`);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    console.error('[seed_channel_templates] failed:', error.code || error.message);
    process.exitCode = 1;
  });
}

module.exports = { checkChannelTemplates, seedChannelTemplates };
