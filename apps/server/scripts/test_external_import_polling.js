const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { setImmediate } = require('node:timers/promises');
const { test } = require('node:test');
const vm = require('node:vm');
const { requeueJob } = require('../lib/queries/external_imports');

const source = readFileSync(require.resolve('../routes/external_imports'), 'utf8');
const jobServiceSource = readFileSync(require.resolve('../lib/external_import_jobs'), 'utf8');

function loadFixture(sourceCode, modules) {
  const module = { exports: {} };
  vm.runInNewContext(sourceCode, {
    require(name) { assert.ok(Object.hasOwn(modules, name), name); return modules[name]; },
    module, URL, console,
  });
  return module.exports;
}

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
  class WorkspaceAccessError extends Error {
    constructor(code) {
      super(code);
      this.code = code;
    }
  }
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
      WorkspaceAccessError,
      sendWorkspaceError(res, err) {
        if (!(err instanceof WorkspaceAccessError)) return false;
        res.status(403).json({ error: err.code });
        return true;
      },
    },
    '../lib/media_access': {},
    '../lib/queries/external_imports': dao, '../lib/external_import_worker': { wake },
  };
  modules['../lib/external_import_jobs'] = loadFixture(jobServiceSource, {
    '../db': { pool },
    './workspace_access': modules['../lib/workspace_access'],
    './external_gallery_scan': {}, './external_gallery_alltuu': {}, './public_remote_fetch': {},
    './db_transaction': require('../lib/db_transaction'),
    './queries/external_imports': dao,
  });
  loadFixture(source, modules);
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
      if (action === 'upload') {
        if (db === conn) {
          assert.equal(req.workspace, null);
          commands.push('recheck');
          throw Object.assign(Error('revoked'), { status: 404 });
        }
        assert.equal(req.workspace.role, 'old snapshot');
        commands.push('precheck');
      }
      return { organization_id: 2, unit_id: 1 };
    },
  });
  const response = await call('POST /jobs/:id/resume', { workspace: { role: 'old snapshot' } });
  assert.equal(response.statusCode, 404);
  assert.deepEqual(commands, ['precheck', 'begin', 'job lock', 'project lock', 'recheck', 'rollback', 'release']);
});

test('resume rejects a caller without job control before acquiring a connection', async () => {
  const call = routes({
    findJob: async () => ({ ...job, status: 'paused' }),
  }, {
    pool: { getConnection: async () => assert.fail('unauthorized caller took a connection') },
    async requireAccess(_req, _id, action) {
      if (action === 'manage') throw Object.assign(Error('not found'), { status: 404 });
      return { organization_id: 2, unit_id: 1 };
    },
  });
  const response = await call('POST /jobs/:id/resume', { user: { id: 8 } });
  assert.equal(response.statusCode, 403);
  assert.equal(response.body.error, 'FORBIDDEN');
  assert.deepEqual(Object.keys(response.body), ['error']);
});

test('resume resets items and wakes the worker only when exactly one job was requeued', async () => {
  for (const affectedRows of [0, 1, 2]) {
    const commands = [];
    const conn = {
      beginTransaction: async () => { commands.push('begin'); },
      async query(_sql, params) {
        assert.equal(params[0], job.id);
        commands.push('requeue');
        return [{ affectedRows }];
      },
      commit: async () => { commands.push('commit'); },
      rollback: async () => { commands.push('rollback'); },
      release: () => { commands.push('release'); },
    };
    const call = routes({
      findJob: async () => ({ ...job, status: 'paused' }),
      lockProject: async () => {},
      findConflictingJobs: async () => [],
      requeueJob,
      resetFailedItems: async db => {
        assert.equal(db, conn);
        commands.push('reset');
      },
    }, {
      pool: { getConnection: async () => conn },
      wake: () => { commands.push('wake'); },
    });
    const response = await call('POST /jobs/:id/resume');
    if (affectedRows === 1) {
      assert.equal(response.statusCode, 200);
      assert.deepEqual(commands, ['begin', 'requeue', 'reset', 'commit', 'release', 'wake']);
    } else {
      assert.equal(response.statusCode, 409);
      assert.equal(response.body.error, 'JOB_NOT_RESUMABLE');
      assert.deepEqual(commands, ['begin', 'requeue', 'rollback', 'release']);
    }
  }
});

test('jobs-only polling bypasses source aggregation and source-only retains the original permissions and payload', async () => {
  let jobsReads = 0, sourcesReads = 0;
  const call = routes({
    async listProjectJobs() { jobsReads++; return [job]; },
    async listAttributedSources(_db, scope) {
      sourcesReads++;
      return [{ id: 21, source_title: 'fixture', source_url: job.source_url,
        photo_count: scope.ownPhotosOnly ? 3 : 10000 }];
    },
  });
  const summary = await call('GET /jobs', { query: { projectId: 4, view: 'jobs' } });
  assert.equal(summary.body.jobs[0].id, 21);
  assert.ok(!Object.hasOwn(summary.body, 'sources'));
  assert.equal(summary.body.sourceAccess.canSeeUrl, true);
  assert.deepEqual([jobsReads, sourcesReads], [1, 0]);

  const sources = await call('GET /jobs', {
    query: { projectId: 4, view: 'sources' }, user: { id: 8 }, own: true,
  });
  assert.ok(!Object.hasOwn(sources.body, 'jobs'));
  assert.equal(sources.body.sources[0].photoCount, 3);
  assert.ok(!Object.hasOwn(sources.body.sources[0], 'url'));
  assert.equal(sources.body.sourceAccess.ownPhotosOnly, true);
  assert.deepEqual([jobsReads, sourcesReads], [1, 1]);

  const rejected = await call('GET /jobs', { query: { projectId: 4, view: 'sources' }, denied: true });
  assert.equal(rejected.statusCode, 404);
  assert.deepEqual([jobsReads, sourcesReads], [1, 1]);

  const legacy = await call('GET /jobs');
  assert.equal(legacy.body.jobs[0].id, 21);
  assert.equal(legacy.body.sources[0].photoCount, 10000);
  assert.deepEqual(Object.keys(legacy.body).sort(), ['jobs', 'sources']);
  assert.deepEqual([jobsReads, sourcesReads], [2, 2]);
});
