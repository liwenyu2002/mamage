const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { setTimeout: sleep } = require('node:timers/promises');
const { test } = require('node:test');
const { bootstrapDatabase } = require('./database-bootstrap.cjs');

const server = path.resolve(__dirname, '../../apps/server');
const mysql = createRequire(path.join(server, 'package.json'))('mysql2/promise');
const hasMySql = spawnSync('mysqld', ['--no-defaults', '--version'], { stdio: 'ignore' }).status === 0;

async function fixture(t) {
  const dir = fs.mkdtempSync('/tmp/mamage-bootstrap-');
  const socketPath = path.join(dir, 'db.sock');
  const log = path.join(dir, 'mysql.log');
  const args = ['--no-defaults', '--datadir=' + path.join(dir, 'mysql'), '--log-error=' + log,
    '--skip-networking', '--mysqlx=OFF', '--skip-log-bin', '--socket=' + socketPath];
  const env = { PATH: process.env.PATH, HOME: dir, TZ: 'UTC' };
  let db, daemon, stopped;
  t.after(async () => {
    try {
      if (db) await db.end();
    } finally {
      if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) {
        daemon.kill('SIGTERM');
        const timeout = setTimeout(() => daemon.kill('SIGKILL'), 5000);
        await stopped;
        clearTimeout(timeout);
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const init = spawnSync('mysqld', [...args, '--initialize-insecure'], { env, timeout: 15000 });
  assert.equal(init.status, 0, init.error?.message || init.stderr.toString());
  daemon = spawn('mysqld', args, { env, stdio: 'ignore' });
  stopped = new Promise(resolve => { daemon.once('exit', resolve); daemon.once('error', resolve); });
  for (let i = 0; i < 80 && daemon.pid && daemon.exitCode === null; i++) {
    try { db = await mysql.createConnection({ socketPath, user: 'root', multipleStatements: true, connectTimeout: 500 }); break; }
    catch { await sleep(100); }
  }
  assert.ok(db, 'Private fixture was not ready');
  const [[instance]] = await db.query('SELECT @@skip_networking AS offline, @@datadir AS directory');
  assert.equal(Number(instance.offline), 1);
  assert.equal(path.resolve(instance.directory), path.join(dir, 'mysql'));
  return db;
}

test('development database bootstrap resumes only safe partial imports', {
  skip: hasMySql ? false : 'Requires local mysqld for the socket-only fixture', timeout: 60000,
}, async t => {
  const db = await fixture(t);
  const schema = fs.readFileSync(path.join(server, 'db/mamage_schema_only.sql'), 'utf8');
  const roleTable = schema.match(/^CREATE TABLE `role_permissions` \([\s\S]*?^\) ENGINE=[^\n]+;$/m)[0];
  const seed = fs.readFileSync(path.join(server, 'db/role_permissions_seed.sql'), 'utf8')
    .match(/^INSERT INTO `role_permissions` VALUES .+;$/gm);
  const allTables = async () => (await db.query('SHOW TABLES'))[0].map(row => Object.values(row)[0]).sort();
  const roles = async () => (await db.query('SELECT id,role,permission,created_at FROM role_permissions ORDER BY id'))[0];
  const create = async id => {
    const name = 'mamage_dev_' + id;
    await db.query('CREATE DATABASE ??', [name]);
    await db.changeUser({ database: name });
    return name;
  };

  await bootstrapDatabase(db, 'mamage_dev_empty', 'empty');
  const expectedTables = await allTables();
  const expectedRoles = await roles();
  assert.equal(expectedTables.length, 14);
  assert.equal(expectedRoles.length, seed.length);

  await t.test('a database created just before an interruption is bootstrapped', async () => {
    const id = '20261227000000001';
    const name = await create(id);
    await bootstrapDatabase(db, name, id);
    assert.deepEqual(await allTables(), expectedTables);
    assert.deepEqual(await roles(), expectedRoles);
  });

  await t.test('a mid-DDL failure resumes without replacing tables already created', async () => {
    const id = '20261227000000002';
    const name = 'mamage_dev_' + id;
    const interrupted = {
      changeUser: options => db.changeUser(options),
      query(sql, params) {
        if (/^CREATE TABLE `photos`/.test(sql)) throw Object.assign(Error('fixture interruption'), { code: 'TEST_DDL_INTERRUPTED' });
        return db.query(sql, params);
      },
    };
    await assert.rejects(bootstrapDatabase(interrupted, name, id), /TEST_DDL_INTERRUPTED.*已保留现有数据/);
    assert.ok((await allTables()).includes('organizations'));
    assert.ok(!(await allTables()).includes('photos'));
    await db.query('ALTER TABLE organizations COMMENT = "retained existing table"');
    await bootstrapDatabase(db, name, id);
    const [table] = await db.query('SHOW CREATE TABLE organizations');
    assert.match(table[0]['Create Table'], /retained existing table/);
    assert.deepEqual(await allTables(), expectedTables);
    assert.deepEqual(await roles(), expectedRoles);
  });

  await t.test('known legacy seed rows and a core-only migration receipt are preserved', async () => {
    const id = '20261227000000003';
    const name = await create(id);
    await db.query(roleTable);
    await db.query(seed[0]);
    await db.query('CREATE TABLE schema_migrations (filename VARCHAR(255) PRIMARY KEY)');
    await db.query(fs.readFileSync(path.join(server, 'scripts/migrations/20260310_001_core_compat.sql'), 'utf8'));
    await db.query("INSERT INTO schema_migrations VALUES ('20260310_001_core_compat.sql')");
    const [legacyTable] = await db.query('SHOW CREATE TABLE share_links');
    const [saved] = await roles();
    await bootstrapDatabase(db, name, id);
    assert.deepEqual(await roles(), expectedRoles);
    assert.deepEqual((await roles())[0], saved);
    assert.deepEqual((await db.query('SELECT filename FROM schema_migrations'))[0],
      [{ filename: '20260310_001_core_compat.sql' }]);
    assert.deepEqual((await db.query('SHOW CREATE TABLE share_links'))[0], legacyTable);
  });

  await t.test('incomplete databases with business rows or modified permissions are preserved and rejected', async () => {
    const id = '20261227000000004';
    const name = await create(id);
    await db.query("CREATE TABLE photos (id INT PRIMARY KEY, title TEXT); INSERT INTO photos VALUES (1,'user edit')");
    await assert.rejects(bootstrapDatabase(db, name, id), /photos 已有数据.*请先备份此库/);
    assert.deepEqual(await allTables(), ['photos']);
    assert.deepEqual((await db.query('SELECT * FROM photos'))[0], [{ id: 1, title: 'user edit' }]);

    const permId = '20261227000000005';
    const permName = await create(permId);
    await db.query(roleTable);
    await db.query("INSERT INTO role_permissions(id,role,permission) VALUES (1,'admin','fixture.custom')");
    await assert.rejects(bootstrapDatabase(db, permName, permId), /权限表包含与初始种子不同的记录/);
    assert.deepEqual(await allTables(), ['role_permissions']);
    assert.equal((await roles())[0].permission, 'fixture.custom');
  });

  await t.test('initialized databases retain local edits and a mismatched profile is rejected', async () => {
    const id = '20261227000000006';
    const name = 'mamage_dev_' + id;
    await bootstrapDatabase(db, name, id);
    await db.query('CREATE TABLE dev_seed (id VARCHAR(24) PRIMARY KEY)');
    await db.query('INSERT INTO dev_seed VALUES (?)', [id]);
    await db.query('DELETE FROM role_permissions WHERE id=1');
    await db.query("INSERT INTO organizations (id,name) VALUES (1,'user edit')");
    await bootstrapDatabase(db, name, id);
    assert.equal((await roles()).length, expectedRoles.length - 1);
    await db.query("UPDATE dev_seed SET id='empty'");
    await assert.rejects(bootstrapDatabase(db, name, id), /副本编号与库内记录不一致/);
    assert.deepEqual((await db.query('SELECT name FROM organizations'))[0], [{ name: 'user edit' }]);
  });
});
