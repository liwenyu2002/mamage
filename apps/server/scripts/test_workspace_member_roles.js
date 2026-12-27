const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');

function mock(name, exports) {
  const path = require.resolve(name);
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
}

test('workspace membership and account switching', async t => {
  const sql = new DatabaseSync(':memory:');
  sql.function('NOW', () => '2026-12-27');
  sql.function('FIELD', { varargs: true }, (value, ...values) => values.indexOf(value) + 1);
  sql.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT, email TEXT, role TEXT, organization_id INTEGER,
      active_unit_id INTEGER, view_organization_photos INTEGER DEFAULT 1);
    CREATE TABLE organization_units(id INTEGER PRIMARY KEY, organization_id INTEGER, archived_at TEXT);
    CREATE TABLE organization_unit_memberships(unit_id INTEGER, user_id INTEGER, role TEXT, created_at TEXT, removed_at TEXT,
      PRIMARY KEY(unit_id,user_id));
    CREATE TABLE organization_admin_grants(organization_id INTEGER, user_id INTEGER);
    CREATE TABLE organization_access_audit(organization_id, unit_id, user_id, action, resource_type, resource_id, details);
    INSERT INTO organization_units VALUES (7,2,NULL),(8,2,NULL),(9,3,NULL);
    INSERT INTO users(id,name,role,organization_id,active_unit_id) VALUES
      (1,'Manager','admin',2,7),(2,'Member','visitor',2,7),(3,'Co-manager','admin',2,7),
      (4,'Superadmin','superadmin',2,7),(5,'Outsider','visitor',3,9),
      (6,'Former member','visitor',2,7),(7,'New applicant','visitor',2,NULL),
      (8,'Other member','visitor',2,8);
    INSERT INTO organization_admin_grants VALUES (2,4);
    INSERT INTO organization_unit_memberships VALUES
      (7,1,'manager','2026',NULL),(7,2,'viewer','2026',NULL),(7,3,'manager','2026',NULL),
      (7,4,'editor','2026',NULL),(7,6,'editor','2026','2026'),
      (8,2,'viewer','2026',NULL),(8,8,'viewer','2026',NULL),(9,5,'viewer','2026',NULL);`);
  const locks = [];
  const query = async (source, params = []) => {
    if (sql.isTransaction && /FOR UPDATE|^UPDATE/.test(source)) {
      if (/\b(?:FROM|UPDATE) users\b/.test(source)) locks.push('user');
      if (source.includes('organization_unit_memberships')) locks.push('membership');
    }
    const statement = sql.prepare(source.replace(/\s+FOR UPDATE/g, '').replace(/<=>/g, 'IS'));
    if (/^SELECT/i.test(source.trim())) return [statement.all(...params)];
    return [{ affectedRows: statement.run(...params).changes }];
  };
  // SQLite has one connection. Both requests can read the snapshot before queuing their writes.
  let available = Promise.resolve();
  mock('../db', { pool: { query, async getConnection() {
    const previous = available;
    const { promise, resolve } = Promise.withResolvers();
    available = promise;
    await previous;
    return {
      query, beginTransaction: async () => sql.exec('BEGIN'), commit: async () => sql.exec('COMMIT'),
      rollback: async () => { if (sql.isTransaction) sql.exec('ROLLBACK'); }, release: resolve,
    };
  } } });
  mock('../lib/permissions', { requirePermission: permission => (req, res, next) => {
    assert.equal(permission, 'photos.view');
    const user = sql.prepare('SELECT * FROM users WHERE id=?').get(Number(req.get('x-test-user')));
    if (!user) return res.sendStatus(401);
    req.user = user;
    return next();
  } });
  const original = process.env.ORGANIZATION_UNITS_ACTIVE;
  process.env.ORGANIZATION_UNITS_ACTIVE = '1';
  let server;
  try {
    const app = express();
    app.use(express.json());
    const router = require('../routes/workspaces');
    app.use('/api/workspaces', router);
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/workspaces`;
    const request = (actor, path, role, method = role == null ? 'GET' : 'PUT') => fetch(base + path, {
      method, headers: { 'x-test-user': String(actor), 'content-type': 'application/json' },
      ...(role == null ? {} : { body: JSON.stringify({ role }) }),
    });
    const before = await request(1, '/7/members');
    assert.equal(before.status, 200);
    const members = await before.json();
    assert.deepEqual(members.filter(member => member.canChangeRole).map(member => member.id), [2]);
    assert.ok(members.every(member => !member.canRemove));
    const updated = await request(1, '/7/members/2', 'editor');
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).role, 'editor');
    const readRole = (unit, user) => sql.prepare('SELECT role FROM organization_unit_memberships WHERE unit_id=? AND user_id=?').get(unit, user)?.role;
    assert.equal(readRole(7, 2), 'editor');
    assert.equal(readRole(8, 2), 'viewer');
    assert.equal(sql.prepare('SELECT role FROM users WHERE id=2').get().role, 'visitor', 'The school account role is independent');
    for (const path of ['/7/members/1', '/7/members/3', '/7/members/4', '/7/members/6', '/7/members/7', '/8/members/8', '/9/members/5']) {
      assert.equal((await request(1, path, 'viewer')).status, 403, path);
    }
    assert.equal((await request(1, '/7/members/2', 'manager')).status, 403);
    assert.equal((await request(1, '/7/members/2', null, 'DELETE')).status, 403);
    assert.equal((await request(2, '/7/members/1', 'viewer')).status, 403);
    assert.equal((await request(8, '/7/members')).status, 403);
    assert.equal((await request(1, '/7/members/2', 'viewer')).status, 200);
    assert.equal(readRole(7, 2), 'viewer');
    assert.deepEqual(sql.prepare('SELECT action FROM organization_access_audit').all().map(row => row.action),
      ['membership.role.configure', 'membership.role.configure']);

    // Run the route with controllable disconnects and no socket timing.
    const active = router.stack.find(layer => layer.route?.path === '/active' && layer.route.methods.post).route;
    const current = () => sql.prepare('SELECT active_unit_id FROM users WHERE id=2').get().active_unit_id;
    function switchTo(unitId, header, actor = 2) {
      const headers = { 'x-test-user': String(actor), 'x-mamage-unit-id': header };
      const req = { body: { unitId }, get: name => headers[name] };
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
      const run = index => active.stack[index].handle(req, res, () => run(index + 1));
      return { req, res, done: run(0) };
    }
    await t.test('cancelled requests do not write after resolving the workspace', async () => {
      const changes = () => sql.prepare('SELECT total_changes() AS n').get().n;
      const before = changes();
      const aborted = switchTo(8);
      aborted.req.aborted = true;
      const closed = switchTo(8);
      closed.res.destroyed = true;
      await Promise.all([aborted.done, closed.done]);
      assert.equal(changes(), before);
      assert.equal(current(), 7);
    });
    await t.test('a disconnect during the conditional update rolls back before commit', async t => {
      const dao = require('../lib/queries/workspaces');
      const update = dao.setActiveUnit;
      t.mock.method(dao, 'setActiveUnit', async (...args) => {
        const matched = await update(...args);
        pending.res.destroyed = true;
        return matched;
      });
      const pending = switchTo(8);
      await pending.done;
      assert.equal(dao.setActiveUnit.mock.callCount(), 1);
      assert.equal(current(), 7);
      assert.equal(pending.res.body, undefined);
    });
    await t.test('a failed rollback discards the connection once without returning it to the pool', async t => {
      const { pool } = require('../db');
      const calls = [];
      let pending;
      t.mock.method(pool, 'getConnection', async () => ({
        query: async (source, params) => {
          const result = await query(source, params);
          if (source.startsWith('UPDATE')) pending.res.destroyed = true;
          return result;
        },
        beginTransaction: async () => sql.exec('BEGIN'),
        rollback: async () => { calls.push('rollback'); throw new Error('simulated rollback failure'); },
        destroy() { calls.push('destroy'); sql.exec('ROLLBACK'); },
        release() { calls.push('release'); },
      }));
      try {
        const invalid = switchTo('invalid');
        await invalid.done;
        assert.equal(invalid.res.statusCode, 400);
        assert.equal(pool.getConnection.mock.callCount(), 0);
        pending = switchTo(8);
        await pending.done;
        assert.deepEqual(calls, ['rollback', 'destroy']);
        assert.equal(current(), 7);
      } finally {
        if (sql.isTransaction) sql.exec('ROLLBACK');
      }
    });
    await t.test('concurrent switches compare the account snapshot, including null, and allow identical retries', async () => {
      sql.exec('UPDATE users SET active_unit_id=7 WHERE id=2');
      const first = switchTo(8, 'legacy');
      const second = switchTo(null);
      await Promise.all([first.done, second.done]);
      assert.deepEqual([first.req.accountActiveUnitId, second.req.accountActiveUnitId], [7, 7]);
      const [winner, conflict] = [first.res, second.res].sort((a, b) => a.statusCode - b.statusCode);
      assert.deepEqual([winner.statusCode, conflict.statusCode], [200, 409]);
      assert.equal(conflict.body.error, 'ACTIVE_UNIT_CHANGED');
      assert.match(conflict.body.message, /工作空间/);
      assert.equal(current(), winner.body.activeUnitId);

      const legacy = switchTo(null);
      await legacy.done;
      assert.equal(legacy.res.statusCode, 200);
      assert.equal(current(), null);
      const retries = [switchTo(7, '8'), switchTo(7, '8')];
      await Promise.all(retries.map(r => r.done));
      for (const { req, res } of retries) {
        assert.equal(req.accountActiveUnitId, null);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body, { activeUnitId: 7 });
      }
      assert.equal(current(), 7);
      const denied = switchTo(9);
      await denied.done;
      assert.equal(denied.res.statusCode, 403);
      assert.equal(current(), 7);

      // A stale preference can fall back to legacy without changing the account row.
      sql.exec('UPDATE users SET active_unit_id=9 WHERE id=2');
      const forbiddenRetry = switchTo(9);
      await forbiddenRetry.done;
      assert.equal(forbiddenRetry.res.statusCode, 403);
      const recovered = switchTo(8);
      await recovered.done;
      assert.equal(recovered.req.workspace.unitId, null);
      assert.equal(recovered.res.statusCode, 200);
      assert.equal(current(), 8);
    });
    await t.test('switching rechecks the same college grant after the request snapshot', async t => {
      const { pool } = require('../db');
      const connect = pool.getConnection.bind(pool);
      sql.exec('INSERT INTO organization_admin_grants VALUES (2,3),(3,3)');
      t.mock.method(pool, 'getConnection', async () => {
        sql.exec('DELETE FROM organization_admin_grants WHERE organization_id=2 AND user_id=3');
        return connect();
      }, { times: 2 });
      const stale = switchTo(8, undefined, 3);
      await stale.done;
      assert.equal(stale.req.workspace.collegeAdmin, true);
      assert.equal(stale.res.statusCode, 403);
      assert.equal(sql.prepare('SELECT active_unit_id FROM users WHERE id=3').get().active_unit_id, 7);
      sql.exec('INSERT INTO organization_admin_grants VALUES (2,3)');
      const member = switchTo(7, undefined, 3);
      await member.done;
      assert.equal(member.req.workspace.collegeAdmin, true);
      assert.equal(member.res.statusCode, 200);
      sql.exec('INSERT INTO organization_admin_grants VALUES (2,3)');
      const admin = switchTo(8, undefined, 3);
      await admin.done;
      assert.equal(admin.res.statusCode, 200);
    });
    await t.test('switching and removing a member lock the account before the membership', async () => {
      locks.length = 0;
      const selected = switchTo(7);
      await selected.done;
      assert.equal(selected.res.statusCode, 200);
      assert.deepEqual(locks.slice(0, 2), ['user', 'membership']);
      locks.length = 0;
      assert.equal((await request(4, '/7/members/2', null, 'DELETE')).status, 200);
      assert.deepEqual(locks.slice(0, 2), ['user', 'membership']);
      assert.equal(current(), null);
      const removed = switchTo(7);
      await removed.done;
      assert.equal(removed.res.statusCode, 403);
      assert.equal(current(), null);
    });
  } finally {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    if (original === undefined) delete process.env.ORGANIZATION_UNITS_ACTIVE;
    else process.env.ORGANIZATION_UNITS_ACTIVE = original;
    sql.close();
  }
});
