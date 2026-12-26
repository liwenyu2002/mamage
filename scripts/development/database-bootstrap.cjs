const fs = require('node:fs');
const path = require('node:path');

const dbFiles = path.resolve(__dirname, '../../apps/server/db');
const coreReceipt = '20260310_001_core_compat.sql';

class BootstrapError extends Error {
  constructor(name, detail, cause) {
    super(`开发库 ${name} 初始化不完整（${detail}）。已保留现有数据。请先备份此库，再切换到已有健康副本，或将已验证的备份恢复到另一独立开发库。勿在此库重放原始建表 SQL。`, { cause });
  }
}

async function restorePermissionSeed(db, name) {
  const sql = fs.readFileSync(path.join(dbFiles, 'role_permissions_seed.sql'), 'utf8');
  const inserts = sql.match(/^INSERT INTO `role_permissions` VALUES .+;\r?$/gm);
  if (!inserts?.length) throw new BootstrapError(name, '找不到权限种子');
  const [[settings]] = await db.query('SELECT @@SESSION.time_zone AS zone');
  await db.query('CREATE TEMPORARY TABLE dev_expected_role_permissions LIKE role_permissions');
  try {
    // The dump uses UTC. Load only its data statements, with no locks or replacements.
    await db.query("SET SESSION time_zone='+00:00'");
    await db.query(inserts.map(stmt => stmt.replace('`role_permissions`', 'dev_expected_role_permissions')).join('\n'));
    const [conflicts] = await db.query(`
      SELECT 1 FROM role_permissions r
      LEFT JOIN dev_expected_role_permissions s
        ON s.id=r.id AND BINARY s.role=BINARY r.role AND BINARY s.permission=BINARY r.permission
        AND s.created_at <=> r.created_at
      WHERE s.id IS NULL LIMIT 1`);
    if (conflicts.length) throw new BootstrapError(name, '权限表包含与初始种子不同的记录');
    await db.query(`
      INSERT INTO role_permissions (id,role,permission,created_at)
      SELECT s.id,s.role,s.permission,s.created_at FROM dev_expected_role_permissions s
      LEFT JOIN role_permissions r ON r.id=s.id WHERE r.id IS NULL`);
  } finally {
    await db.query('DROP TEMPORARY TABLE dev_expected_role_permissions');
    await db.query('SET SESSION time_zone = ?', [settings.zone]);
  }
}

async function completeBootstrap(db, name, profileId) {
  const sql = fs.readFileSync(path.join(dbFiles, 'mamage_schema_only.sql'), 'utf8');
  // Import only complete CREATE statements. The source dump also has DROP
  // statements and is never replayed against a development database.
  const base = new Map(Array.from(sql.matchAll(/^CREATE TABLE `([a-z0-9_]+)` \([\s\S]*?^\) ENGINE=[^\r\n]+;\r?$/gm),
    ([ddl, table]) => [table, ddl]));
  if (!base.size || base.size !== (sql.match(/^CREATE TABLE /gm) || []).length) {
    throw new BootstrapError(name, '无法识别基础建表语句');
  }
  await db.query('CREATE DATABASE IF NOT EXISTS ?? CHARACTER SET utf8mb4', [name]);
  await db.changeUser({ database: name });
  const [objects] = await db.query(`
    SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()`);
  const found = new Map(objects.map(table => [table.name, table.type]));
  const missing = [...base.keys()].filter(table => !found.has(table));

  const unexpected = objects.find(table => !base.has(table.name) && table.name !== 'schema_migrations');
  const wrongType = objects.find(table => (base.has(table.name) || ['schema_migrations', 'dev_seed'].includes(table.name))
    && table.type !== 'BASE TABLE');
  if (wrongType) throw new BootstrapError(name, `${wrongType.name} 不是普通表`);
  const [seeded] = found.has('dev_seed') ? await db.query('SELECT id FROM dev_seed LIMIT 2') : [[]];
  if (seeded.length && (seeded.length !== 1 || seeded[0].id !== profileId)) {
    throw new BootstrapError(name, '副本编号与库内记录不一致');
  }

  // Older runners could create these compatibility tables and write this
  // receipt even when the initial schema dump had never been imported.
  const [laterReceipts] = found.has('schema_migrations')
    ? await db.query('SELECT 1 FROM schema_migrations WHERE filename <> ? LIMIT 1', [coreReceipt])
    : [[]];
  if (unexpected || laterReceipts.length) {
    if (missing.length) throw new BootstrapError(name, `缺少基础表 ${missing.join('、')}，同时存在后续迁移或其他对象`);
    if (!laterReceipts.length && !seeded.length) throw new BootstrapError(name, `存在无法识别的初始化对象 ${unexpected.name}`);
    return;
  }
  for (const table of base.keys()) {
    if (table === 'role_permissions' || !found.has(table)) continue;
    const [rows] = await db.query('SELECT 1 FROM ?? LIMIT 1', [table]);
    if (rows.length) throw new BootstrapError(name, `没有完成初始化的记录，且 ${table} 已有数据`);
  }

  if (found.has('role_permissions')) await restorePermissionSeed(db, name);
  if (missing.length) {
    const [[settings]] = await db.query('SELECT @@SESSION.foreign_key_checks AS checks');
    await db.query('SET SESSION foreign_key_checks = 0');
    try {
      for (const table of missing) await db.query(base.get(table));
    } finally {
      await db.query('SET SESSION foreign_key_checks = ?', [settings.checks]);
    }
  }
  if (!found.has('role_permissions')) await restorePermissionSeed(db, name);
}

async function bootstrapDatabase(db, name, profileId) {
  if (name !== 'mamage_dev_' + profileId || !/^(?:empty|\d{17})$/.test(profileId)) throw Error('Invalid development database');
  try {
    await completeBootstrap(db, name, profileId);
  } catch (error) {
    if (error instanceof BootstrapError) throw error;
    throw new BootstrapError(name, error.code || error.message, error);
  }
}

module.exports = { bootstrapDatabase };
