const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { setImmediate } = require('node:timers/promises');
const { test } = require('node:test');
const vm = require('node:vm');

const source = readFileSync(require.resolve('../routes/external_imports'), 'utf8');

function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function routes(dao, { pool = {}, requireAccess, wake = () => {} } = {}) {
  const handlers = new Map();
  const router = {
    get(path, _permission, handler) { handlers.set('GET ' + path, handler); },
    post(path, _permission, handler) { handlers.set('POST ' + path, handler); },
  };
  const modules = {
    express: { Router: () => router },
    '../db': { pool },
    '../lib/permissions': { requirePermission: () => {}, hasPermissionForUserId: async id => id === 7 },
    '../lib/workspace_access': {
      requireProjectAccess: requireAccess || (async (req, _id, action) => {
        if (req.denied || (action === 'metadata' && req.user.id !== 7)) {
          throw Object.assign(Error('not found'), { status: 404 });
        }
        return { organization_id: 2, unit_id: 1 };
      }),
      resolveWorkspace: async req => ({ enabled: true, userId: req.user.id, ownPhotosOnly: Boolean(req.own) }),
      sendWorkspaceError: () => false,
    },
    '../lib/media_access': {}, '../lib/external_import_jobs': {},
    '../lib/queries/external_imports': dao, '../lib/external_import_worker': { wake },
  };
  vm.runInNewContext(source, {
    require(name) { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; },
    module: { exports: {} }, URL, console,
  });
  return async (path, request = {}) => {
    const req = { params: { id: '21' }, query: { projectId: '4' }, user: { id: 7 }, ...request };
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
    await handlers.get(path)(req, res);
    return res;
  };
}

const job = { id: 21, project_id: 4, organization_id: 2, unit_id: 1, requested_by: 7,
  source_url: 'https://fixture.invalid/source', status: 'running', updated_at: '2026-12-26' };

test('overlapping progress polls share aggregates, then the next poll reads changed counts', async () => {
  let countReads = 0, issueReads = 0, nameReads = 0, photos = 10000;
  const pending = gate(), started = gate();
  const call = routes({
    findJob: async () => job,
    async countItemsByStatus() {
      countReads++;
      started.resolve();
      await pending.promise;
      return [{ status: 'done', count: photos }];
    },
    listIssuesPage: async () => { issueReads++; return []; },
    findActiveItemName: async () => { nameReads++; return null; },
  });
  const first = call('GET /jobs/:id');
  await started.promise;
  const second = call('GET /jobs/:id', { user: { id: 8 } });
  assert.equal((await call('GET /jobs/:id', { denied: true })).statusCode, 404);
  assert.equal((await call('GET /jobs/:id', { user: { id: 8 }, own: true })).statusCode, 404);
  await setImmediate();
  assert.equal(countReads, 1);
  pending.resolve();
  const [owner, anotherReader] = await Promise.all([first, second]);
  assert.equal(owner.body.counts.done, 10000);
  assert.equal(anotherReader.body.counts.done, 10000);
  assert.equal(owner.body.sourceUrl, job.source_url);
  assert.ok(!('sourceUrl' in anotherReader.body));
  assert.equal(issueReads, 1);
  assert.equal(nameReads, 1);
  photos++;
  assert.equal((await call('GET /jobs/:id')).body.counts.done, 10001);
  assert.equal(countReads, 2);
});

test('source aggregation shares only a matching visibility scope and hide invalidates that pending read', async () => {
  const firstRead = gate();
  let sourceReads = 0;
  let hidden = false;
  const sourceRow = { assetId: 21, id: 21, source_title: 'fixture', source_url: job.source_url, photo_count: 10000 };
  const call = routes({
    findJob: async () => job,
    listProjectJobs: async () => [],
    async listAttributedSources(_db, scope) {
      if (++sourceReads === 1) await firstRead.promise;
      else if (hidden || scope.ownPhotosOnly) return [];
      return [sourceRow];
    },
    hideSource: async () => { hidden = true; },
  });
  const original = call('GET /jobs');
  const sameScope = call('GET /jobs', { user: { id: 8 } });
  const own = await call('GET /jobs', { user: { id: 8 }, own: true });
  assert.equal(own.body.sources.length, 0);
  assert.equal(sourceReads, 2);
  assert.equal((await call('POST /sources/:id/hide')).statusCode, 200);
  assert.equal((await call('GET /jobs')).body.sources.length, 0);
  assert.equal(sourceReads, 3);
  firstRead.resolve();
  assert.equal((await original).body.sources[0].url, job.source_url);
  assert.ok(!('url' in (await sameScope).body.sources[0]));
});

test('resume rechecks upload access on the transaction connection before mutating items', async () => {
  const commands = [];
  const conn = {
    beginTransaction: async () => { commands.push('begin'); },
    rollback: async () => { commands.push('rollback'); },
    release: () => { commands.push('release'); },
  };
  const call = routes({
    findJob: async (_db, _id, options) => {
      if (options?.forUpdate) {
        assert.equal(_db, conn);
        commands.push('job lock');
      }
      return { ...job, status: 'paused' };
    },
    lockProject: async db => {
      assert.equal(db, conn);
      commands.push('project lock');
    },
  }, {
    pool: { getConnection: async () => conn },
    async requireAccess(req, _id, action, db) {
      if (action === 'upload' && db === conn) {
        assert.equal(req.workspace, null);
        commands.push('recheck');
        throw Object.assign(Error('revoked'), { status: 404 });
      }
      return { organization_id: 2, unit_id: 1 };
    },
  });
  const response = await call('POST /jobs/:id/resume', { workspace: { role: 'old snapshot' } });
  assert.equal(response.statusCode, 404);
  assert.deepEqual(commands, ['begin', 'job lock', 'project lock', 'recheck', 'rollback', 'release']);
});
