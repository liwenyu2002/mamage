const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const routeFile = path.join(__dirname, '../routes/similarity_groups.js');
const routeRequire = createRequire(routeFile);

function fixture({ auth = true, demo = false, permission = true, projectAllowed = true,
  enabled = true, ownPhotosOnly = false, projectUnit = '3', projectFound = true } = {}) {
  const calls = [];
  let accessChecks = 0;
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('FROM projects')) return [projectFound ? [{ unit_id: projectUnit }] : []];
      return [[{ id: 21, photo_id: 11, embedding: [1, 0] }, { id: 22, photo_id: 12, embedding: [1, 0] }]];
    },
  };
  const mocks = {
    '../db': { pool },
    '../lib/request_user': { populateReqUserFromAuthIfPresent: async () => {} },
    '../lib/permissions': {
      requirePermission: name => (_req, res, next) => {
        assert.equal(name, 'photos.view');
        return permission ? next() : res.status(403).json({ error: 'forbidden' });
      },
      hasPermissionForUserId: async (id, name) => {
        assert.equal(id, 17);
        assert.equal(name, 'photos.view');
        return permission;
      },
    },
    '../lib/workspace_access': {
      resolveWorkspace: async () => ({ enabled, orgId: 2, unitId: 9, userId: 17, ownPhotosOnly }),
      requireProjectAccess: async (_req, id, action) => {
        accessChecks++;
        assert.equal(id, 1);
        assert.equal(action, 'read');
        if (!projectAllowed) throw Object.assign(new Error('PROJECT_NOT_FOUND'), { status: 404 });
        return { unit_id: projectUnit };
      },
      sendWorkspaceError: (res, error) => {
        if (error.message !== 'PROJECT_NOT_FOUND') return false;
        res.status(404).json({ error: error.message });
        return true;
      },
    },
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', fs.readFileSync(routeFile, 'utf8'))(
    name => mocks[name] || routeRequire(name), mod, mod.exports
  );

  async function get(route, query = {}) {
    const req = {
      query: { projectId: '1', ...(demo ? { demo: '1' } : {}), ...query },
      user: auth ? { id: 17, organization_id: 2 } : undefined,
    };
    const res = {
      statusCode: 200, headers: {},
      status(code) { this.statusCode = code; return this; },
      set(name, value) { this.headers[name] = value; return this; },
      json(body) { this.body = body; return this; },
    };
    const { stack } = mod.exports.stack.find(layer => layer.route?.path === route).route;
    const run = index => stack[index].handle(req, res, () => run(index + 1));
    await run(0);
    return res;
  }
  return { get, calls, get accessChecks() { return accessChecks; } };
}

test('groups and pairs bind the authorized project unit and own-photo filter using the same read', async () => {
  const app = fixture({ ownPhotosOnly: true });
  const modelName = "fixture' OR 1 = 1";
  assert.deepEqual((await app.get('/groups', { modelName })).body, { modelName, groups: [[11, 12]] });
  assert.deepEqual((await app.get('/pairs', { modelName })).body, { modelName, pairs: [{ a: 11, b: 12, score: 1 }] });
  assert.equal(app.accessChecks, 2);
  assert.equal(app.calls.length, 2);
  assert.deepEqual(app.calls[0], app.calls[1]);
  const { sql, params } = app.calls[0];
  assert.match(sql, /p\.project_id = \? AND e\.model_name = \? AND p\.organization_id <=> \?/);
  assert.match(sql, /p\.unit_id = \?/);
  assert.match(sql, /p\.photographer_id = \?/);
  assert.ok(!sql.includes(modelName));
  assert.deepEqual(params, [1, modelName, 2, 3, 17]);
});

test('legacy albums still return their groups, excluding numbered units and unauthorized albums', async () => {
  const reader = fixture({ enabled: false, projectUnit: null, ownPhotosOnly: true });
  assert.deepEqual((await reader.get('/groups')).body.groups, [[11, 12]]);
  assert.deepEqual((await reader.get('/pairs')).body.pairs, [{ a: 11, b: 12, score: 1 }]);
  assert.deepEqual((await reader.get('/groups/simple')).body.groups, [[11, 12]]);
  assert.equal(reader.accessChecks, 3);
  for (const query of reader.calls.slice(0, 2)) {
    assert.match(query.sql, /p\.unit_id IS NULL/);
    assert.match(query.sql, /p\.photographer_id = \?/);
    assert.deepEqual(query.params, [1, 'resnet50', 2, 17]);
  }
  for (const query of reader.calls.slice(2)) {
    assert.match(query.sql, /p\.unit_id <=> \?/);
    assert.match(query.sql, /p\.photographer_id = \?/);
    assert.deepEqual(query.params.slice(0, 5), [1, 2, 'resnet50', null, 17]);
  }

  const hidden = fixture({ enabled: false, projectAllowed: false });
  assert.equal((await hidden.get('/groups/simple')).statusCode, 404);
  assert.equal(hidden.accessChecks, 1);
  assert.deepEqual(hidden.calls, []);
});

test('permission and project denial prevent embedding reads', async () => {
  const forbidden = fixture({ permission: false });
  assert.equal((await forbidden.get('/groups')).statusCode, 403);
  assert.equal((await forbidden.get('/pairs')).statusCode, 403);
  assert.equal((await forbidden.get('/groups/simple')).statusCode, 403);
  assert.equal(forbidden.accessChecks, 0);
  assert.deepEqual(forbidden.calls, []);

  const denied = fixture({ projectAllowed: false });
  assert.equal((await denied.get('/groups')).statusCode, 404);
  assert.equal((await denied.get('/pairs')).statusCode, 404);
  assert.equal((await denied.get('/groups/simple')).statusCode, 404);
  assert.equal(denied.accessChecks, 3);
  assert.deepEqual(denied.calls, []);
});

test('anonymous demo checks its organization and legacy album before reading the scoped cache', async t => {
  const original = process.env.ORGANIZATION_UNITS_ACTIVE;
  const demoOrg = process.env.DEMO_ORGANIZATION_ID;
  t.after(() => {
    if (original === undefined) delete process.env.ORGANIZATION_UNITS_ACTIVE;
    else process.env.ORGANIZATION_UNITS_ACTIVE = original;
    if (demoOrg === undefined) delete process.env.DEMO_ORGANIZATION_ID;
    else process.env.DEMO_ORGANIZATION_ID = demoOrg;
  });
  process.env.ORGANIZATION_UNITS_ACTIVE = '1';
  process.env.DEMO_ORGANIZATION_ID = '42';

  for (const project of [{ projectFound: false }, { projectUnit: 4 }]) {
    const app = fixture({ auth: false, enabled: false, demo: true, ...project });
    assert.equal((await app.get('/groups/simple')).statusCode, 404);
    assert.equal(app.calls.length, 1);
    assert.match(app.calls[0].sql, /id = \? AND organization_id = \?/);
    assert.deepEqual(app.calls[0].params, [1, 42]);
  }
  const legacy = fixture({ auth: false, enabled: false, demo: true, projectUnit: null });
  const response = await legacy.get('/groups/simple');
  assert.deepEqual(response.body.groups, [[11, 12]]);
  assert.equal(response.headers['Cache-Control'], 'private, no-store');
  assert.match(legacy.calls[1].sql, /organization_id <=> \?.*unit_id <=> \?/);
  assert.deepEqual(legacy.calls[1].params, [1, 42, 'resnet50', null]);

  process.env.ORGANIZATION_UNITS_ACTIVE = '0';
  const missingWhileDisabled = fixture({ auth: false, enabled: false, demo: true, projectFound: false });
  assert.equal((await missingWhileDisabled.get('/groups/simple')).statusCode, 404);
  assert.equal(missingWhileDisabled.calls.length, 1);
  const fallback = fixture({ auth: false, enabled: false, demo: true, projectUnit: null });
  assert.deepEqual((await fallback.get('/groups/simple')).body.groups, [[11, 12]]);
  assert.match(fallback.calls[1].sql, /p\.unit_id <=> \?/);
  assert.deepEqual(fallback.calls[1].params, [1, 42, 'resnet50', null]);

  const anonymous = fixture({ auth: false, enabled: false });
  assert.equal((await anonymous.get('/groups/simple')).statusCode, 401);
  assert.deepEqual(anonymous.calls, []);
});
