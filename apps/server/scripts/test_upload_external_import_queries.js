const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const uploadDao = require('../lib/queries/upload');
const importDao = require('../lib/queries/external_imports');

function recordQueries(reply) {
  const calls = [];
  const db = { async query(sql, params) {
    const statement = sql.replace(/\s+/g, ' ').trim();
    assert.equal((statement.match(/\?/g) || []).length, params.length);
    calls.push({ statement, params: Array.from(params) });
    return [await reply(statement, params)];
  } };
  return { calls, db };
}

class WorkspaceAccessError extends Error {
  constructor(code, status = 403) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

test('upload validates organization and timeline placement, with project-only missing-column fallback', async () => {
  let failure;
  const { calls, db } = recordQueries((sql, params) => {
    if (failure && sql.includes('organization_id')) throw failure;
    if (sql.includes('project_timeline_sections')) return params[0] === 8 && params[1] === 4 && params[2] === 2 ? [{ id: 8 }] : [];
    return params[0] === 4 && (params[1] === undefined || params[1] === 2) ? [{ id: 4 }] : [];
  });
  const source = fs.readFileSync(require.resolve('../routes/upload'), 'utf8');
  const workspaceCalls = [];
  const context = {
    uploadDao, resolveWorkspace: async req => req.workspace, WorkspaceAccessError,
    requireProjectAccess: async (req, projectId, action, connection) => {
      workspaceCalls.push([projectId, action, connection]);
      if (req.workspace.role === 'viewer') throw new WorkspaceAccessError('PROJECT_NOT_FOUND', 404);
      return { id: projectId, unit_id: 7 };
    },
  };
  vm.runInNewContext(source.slice(source.indexOf('async function ensureProjectInScope('),
    source.indexOf('async function appendPhotoIdToProject(')), context);
  const { ensureProjectInScope, ensureTimelineSectionInProject } = context;
  await ensureProjectInScope(db, 4, 2);
  assert.match(calls[0].statement, /organization_id = \?$/);
  assert.deepEqual(calls[0].params, [4, 2]);
  await assert.rejects(ensureProjectInScope(db, 4, 9), { message: 'PROJECT_NOT_FOUND', status: 404 });
  await ensureProjectInScope(db, 4, null);
  assert.match(calls.at(-1).statement, /organization_id IS NULL$/);
  assert.deepEqual(calls.at(-1).params, [4]);

  assert.deepEqual(await ensureTimelineSectionInProject(db, 4, 2, 8), { id: 8 });
  await assert.rejects(ensureTimelineSectionInProject(db, 5, 2, 8), { message: 'INVALID_TIMELINE_SECTION', status: 400 });
  await assert.rejects(ensureTimelineSectionInProject(db, 4, null, 8), { message: 'INVALID_TIMELINE_SECTION', status: 400 });
  assert.match(calls.at(-1).statement, /p\.organization_id IS NULL$/);
  assert.deepEqual(calls.at(-1).params, [8, 4]);

  failure = Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' });
  assert.deepEqual(await ensureProjectInScope(db, 4, 2), { id: 4 });
  assert.equal(calls.at(-1).statement, 'SELECT id FROM projects WHERE id = ?');
  await assert.rejects(ensureTimelineSectionInProject(db, 4, 2, 8), failure);
  failure = new Error('connection interrupted');
  await assert.rejects(ensureProjectInScope(db, 4, 2), failure);

  const priorQueries = calls.length;
  const req = { workspace: { enabled: true, role: 'contributor' } };
  assert.deepEqual(await ensureProjectInScope(db, 4, 2, req), { id: 4, unit_id: 7 });
  assert.deepEqual(workspaceCalls[0], [4, 'upload', db]);
  await assert.rejects(ensureProjectInScope(db, 4, 2, { workspace: { enabled: true, role: 'viewer' } }), { status: 404 });
  await assert.rejects(ensureProjectInScope(db, null, 2, req), { code: 'PROJECT_REQUIRED', status: 400 });
  assert.equal(calls.length, priorQueries);
});

test('external import visibility filters by requester and photographer, with project access preceding listings', async () => {
  const jobs = [7, 9].map((owner, index) => ({ id: index + 10, requested_by: owner, project_id: 4,
    source_url: `https://source${index}.invalid/gallery` }));
  const { calls, db } = recordQueries((sql, params) => {
    if (sql.startsWith('SELECT * FROM external_import_jobs WHERE id')) return jobs.filter(job => job.id === params[0]);
    if (sql.startsWith('SELECT ph.id')) {
      assert.match(sql, /ph\.project_id = \?.*i\.job_id = \?.*i\.photo_id > \?/);
      return [{ id: 12, url: '/photo.jpg', thumbUrl: '/thumb.jpg' }];
    }
    if (sql.includes('FROM external_import_jobs j')) {
      assert.match(sql, /WHERE j\.project_id = \?/);
      if (sql.includes('MAX(j.id)')) assert.match(sql, /j\.attribution_visible = 1/);
      return jobs.filter(job => !sql.includes('j.requested_by = ?') || job.requested_by === params[1]);
    }
    assert.match(sql, /FROM project_timeline_sections WHERE project_id = \?/);
    return [];
  });
  const handlers = new Map();
  const router = {
    get(path, _permission, handler) { handlers.set(path, handler); },
    post() {},
  };
  const modules = {
    express: { Router: () => router }, '../db': { pool: db }, '../lib/queries/external_imports': importDao,
    '../lib/permissions': { requirePermission: () => {}, hasPermissionForUserId: async () => false },
    '../lib/workspace_access': {
      resolveWorkspace: async req => req.workspace,
      requireProjectAccess: async (req, _id, action) => {
        if (req.denied || action !== 'read') throw new WorkspaceAccessError('PROJECT_NOT_FOUND', 404);
      },
      sendWorkspaceError: () => false,
    },
    '../lib/media_access': { buildMediaUrl: url => url },
    '../lib/external_import_jobs': {}, '../lib/external_import_worker': {},
  };
  const source = fs.readFileSync(require.resolve('../routes/external_imports'), 'utf8');
  vm.runInNewContext(source, { require: name => {
    assert.ok(Object.hasOwn(modules, name), name);
    return modules[name];
  }, module: {}, URL, console });

  async function get(path, ownPhotosOnly, { id = '10', denied = false } = {}) {
    const req = { user: { id: 7 }, workspace: { enabled: true, userId: 7, ownPhotosOnly }, denied,
      query: { projectId: '4', afterPhotoId: '5' }, params: { id } };
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; } };
    await handlers.get(path)(req, res);
    return res;
  }

  const restricted = await get('/jobs', true);
  assert.deepEqual(Array.from(restricted.body.jobs, job => job.id), [10]);
  assert.deepEqual(Array.from(restricted.body.sources, source => source.id), [10]);
  assert.ok(!('url' in restricted.body.sources[0]));
  assert.deepEqual(calls.map(call => call.params), [[4, 7], [4, 7]]);

  const wide = await get('/jobs', false);
  assert.deepEqual(Array.from(wide.body.jobs, job => job.id), [10, 11]);
  assert.deepEqual(calls.slice(-2).map(call => call.params), [[4], [4]]);
  const beforeDenied = calls.length;
  assert.equal((await get('/jobs', false, { denied: true })).statusCode, 404);
  assert.equal(calls.length, beforeDenied);

  assert.equal((await get('/jobs/:id/updates', true, { id: '11' })).statusCode, 404);
  assert.equal(calls.length, beforeDenied + 1, 'another requester can be looked up but no photos are queried');
  const updates = await get('/jobs/:id/updates', true);
  assert.equal(updates.body.photos[0].id, 12);
  assert.match(calls.at(-2).statement, /ph\.photographer_id = \?/);
  assert.deepEqual(calls.at(-2).params, [4, 10, 5, 7, 101]);

  await get('/jobs/:id/updates', false);
  assert.doesNotMatch(calls.at(-2).statement, /ph\.photographer_id = \?/);
  assert.deepEqual(calls.at(-2).params, [4, 10, 5, 101]);
});
