const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

function load(relativePath, replacements) {
  const filename = path.resolve(__dirname, '..', relativePath);
  const module = { exports: {} };
  const localRequire = createRequire(filename);
  runInNewContext(readFileSync(filename, 'utf8'), {
    module, URL, console: { warn() {}, error() {} },
    process: { env: { ORGANIZATION_UNITS_ACTIVE: '1', VIDEO_RENDER_RECOVER_ON_BOOT: '0' } },
    setInterval: () => ({}),
    require: name => Object.hasOwn(replacements, name) ? replacements[name] : localRequire(name),
  }, { filename });
  return module.exports;
}

const key = (project, job, user = 7, org = 2) => ['uploads/video-editor/renders', org, user, project, job + '.mp4'].join('/');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE users(id INTEGER, organization_id INTEGER, active_unit_id INTEGER, view_organization_photos INTEGER, role TEXT);" +
    "CREATE TABLE organization_units(id INTEGER, organization_id INTEGER, archived_at TEXT);" +
    "CREATE TABLE organization_unit_memberships(unit_id INTEGER, user_id INTEGER, role TEXT, removed_at TEXT);" +
    "CREATE TABLE organization_admin_grants(organization_id INTEGER, user_id INTEGER);" +
    "CREATE TABLE role_permissions(role TEXT, permission TEXT);" +
    "CREATE TABLE video_projects(id INTEGER PRIMARY KEY, user_id INTEGER, org_id INTEGER, unit_id INTEGER, version INTEGER, project_json TEXT);" +
    "CREATE TABLE video_render_jobs(id INTEGER PRIMARY KEY, project_id INTEGER, user_id INTEGER, status TEXT, progress INTEGER, stage TEXT," +
      "output_path TEXT, output_url TEXT, error_text TEXT, render_options TEXT, created_at TEXT, started_at TEXT, finished_at TEXT);" +
    "INSERT INTO users VALUES (7,2,8,1,'photographer'),(9,2,8,1,'photographer'),(10,2,8,1,'photographer'),(11,4,NULL,1,'photographer');" +
    "INSERT INTO organization_units VALUES (8,2,NULL),(9,2,NULL);" +
    "INSERT INTO organization_unit_memberships VALUES (8,7,'editor',NULL),(9,7,'editor',NULL),(8,9,'editor',NULL),(8,10,'viewer',NULL);" +
    "INSERT INTO role_permissions VALUES ('photographer','ai.generate');" +
    "INSERT INTO video_projects VALUES (40,7,2,8,9,'{}'),(41,7,2,8,9,'{}'),(42,7,2,9,9,'{}')," +
      "(43,11,3,NULL,9,'{}'),(44,11,4,NULL,9,'{}'),(45,11,4,9,9,'{}'),(46,10,2,8,9,'{}');"
  );
  const historyQueries = [];
  const pool = { async query(sql, args) {
    if (sql.includes('FROM video_render_jobs')) historyQueries.push(args);
    const statement = db.prepare(sql.replaceAll('<=>', 'IS'));
    if (sql.includes(' AS exact_id')) statement.setReadBigInts(true);
    return [statement.all(...args)];
  } };
  const workspace = load('lib/workspace_access.js', { '../db': { pool } });
  const permissions = load('lib/permissions.js', {
    '../db': { pool }, './workspace_access': workspace, './request_user': {}, './face_access': {},
  });
  const cosStorage = load('lib/cos_storage.js', {
    '../config/keys': { COS_BASE_URL: 'https://fixture.invalid' },
    '@smithy/node-http-handler': {}, '@aws-sdk/client-s3': {}, '@aws-sdk/s3-request-presigner': {},
    '@aws-sdk/s3-presigned-post': {}, '@aws-sdk/lib-storage': {},
  });
  const signed = [];
  const storage = load('lib/video_editor_storage.js', {
    './cos_storage': cosStorage,
    '../db': { signMediaQuery(objectPath) { signed.push(objectPath); return '?fixture=new'; } },
    fs: { mkdirSync() {}, promises: { readdir: async () => [] } },
    './shared_runtime_state': { distributed: () => false },
  });
  const handlers = new Map();
  const router = { get: (route, ...chain) => handlers.set(route, chain), post() {}, put() {}, delete() {}, use() {} };
  const multer = Object.assign(() => ({}), { diskStorage() {} });
  load('routes/video_projects.js', {
    express: { Router: () => router }, multer, '../db': { pool }, './video_publications': {},
    '../lib/permissions': permissions, '../lib/workspace_access': workspace, '../lib/video_editor_storage': storage,
    '../lib/cos_storage': cosStorage, '../lib/media_access': { buildVideoRenderUrl: url => url }, '../lib/video_render': {}, '../lib/video_analysis': {},
    '../lib/shared_runtime_state': { createSharedStore() {} },
    '../lib/distributed_runtime': { coordinator: { register() {} }, distributed: () => false },
  });

  const insert = db.prepare("INSERT INTO video_render_jobs(id, project_id, user_id, status, output_path, output_url, render_options, finished_at) VALUES(?,?,?,?,?,?,?,'2026-07-01 10:00:00')");
  const job = (id, projectId = 40, {
    user = 7, status = 'completed', output = key(projectId, id, user), oldUrl = null, options = '{"projectVersion":2}',
  } = {}) => insert.run(id, projectId, user, status, output, oldUrl, options);

  async function get(id, { principal = { id: 7, organization_id: 2 }, unit, query = { includeRenderHistory: '1' } } = {}) {
    const [authorize, getProject] = handlers.get('/:id');
    const req = { user: { ...principal }, params: { id: String(id) }, query, get: header => header === 'x-mamage-unit-id' ? unit : undefined };
    const result = { status: 200, headers: {} };
    const res = {
      status(status) { result.status = status; return this; },
      set(name, value) { result.headers[name] = value; },
      json(body) { result.body = JSON.parse(JSON.stringify(body)); },
    };
    let handled;
    await authorize(req, res, () => { handled = getProject(req, res, () => assert.fail('unexpected route fallthrough')); });
    await handled;
    return result;
  }
  return { db, get, job, signed, historyQueries };
}

test('history exposes only verified completed outputs for the requested project at render time', async t => {
  const { get, job, historyQueries, signed } = fixture(t);
  job(1);
  job(2, 40, { output: null, oldUrl: 'https://fixture.invalid/' + key(40, 2) + '?expired=1', options: null });
  job(3, 40, { output: null, oldUrl: '/api/image/' + key(40, 3) + '?expired=1', options: '{"projectVersion":"9"}' });
  job(4, 40, { status: 'running' });
  job(5, 40, { status: 'canceled' });
  job(6, 40, { output: null });
  job(7, 40, { output: key(41, 7) });
  job(8, 40, { output: key(40, 1) });
  job(9, 40, { user: 9 });
  job(10, 41);
  job(11, 99);
  job(12, 40, { output: null, oldUrl: 'https://elsewhere.invalid/download.mp4' });
  const plain = await get(40, { query: {} });
  assert.deepEqual(Object.keys(plain.body), ['project']);
  assert.equal(historyQueries.length, 0);
  assert.equal(signed.length, 0);

  const response = await get(40);
  assert.equal(response.headers['Cache-Control'], 'private, no-store');
  assert.equal(response.body.project.version, 9);
  const history = response.body.renderHistory;
  assert.deepEqual(history.jobs.map(j => [j.id, j.projectId, j.projectVersion, j.outputUrl]), [3, 2, 1].map(id =>
    [String(id), '40', id === 1 ? 2 : null, '/api/image/' + key(40, id) + '?fixture=new']));
  assert.equal(history.nextBeforeId, null);
  assert.deepEqual(signed, [3, 2, 1].map(id => '/' + key(40, id)));
});

test('current permission, organization, workspace and ownership gate history discovery', async t => {
  const { db, get, job, signed } = fixture(t);
  job(1);
  job(2, 46, { user: 10 });
  job(3, 43, { user: 11, output: key(43, 3, 11, 3) });
  job(4, 44, { user: 11, output: key(44, 4, 11, 4) });
  job(5, 45, { user: 11, output: key(45, 5, 11, 4) });
  assert.equal((await get(40, { principal: { id: 9, organization_id: 2 } })).status, 404);
  assert.equal((await get(40, { unit: '9' })).status, 404);
  assert.equal((await get(46, { principal: { id: 10, organization_id: 2 } })).status, 403);
  assert.equal((await get(43, { principal: { id: 11, organization_id: 4 } })).status, 404);
  assert.equal((await get(45, { principal: { id: 11, organization_id: 4 } })).status, 404);
  db.exec("UPDATE organization_unit_memberships SET removed_at='2026-07-01' WHERE unit_id=8 AND user_id=7");
  assert.equal((await get(40, { unit: '8' })).status, 403);
  assert.equal(signed.length, 0);
  const legacy = await get(44, { principal: { id: 11, organization_id: 4 } });
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.body.renderHistory.jobs.map(j => j.id), ['4']);
});

test('keyset pages stay ordered and preserve exact decimal IDs', async t => {
  const { db, get, job } = fixture(t);
  db.exec("INSERT INTO video_projects VALUES (9007199254740993,7,2,8,9,'{}')");
  const projectId = '9007199254740993';
  const firstId = 9007199254741000n;
  for (let offset = 0n; offset < 32n; offset++) job(firstId + offset, projectId);
  const first = (await get(projectId)).body;
  assert.equal(first.project.id, projectId);
  assert.equal(first.renderHistory.jobs[0].id, String(firstId + 31n));
  assert.equal(first.renderHistory.jobs.length, 30);
  assert.equal(first.renderHistory.nextBeforeId, String(firstId + 2n));
  job(firstId + 32n, projectId);
  const query = { includeRenderHistory: '1', renderBeforeId: first.renderHistory.nextBeforeId };
  const second = (await get(projectId, { query })).body.renderHistory;
  assert.deepEqual(second.jobs.map(j => j.id), [String(firstId + 1n), String(firstId)]);
  assert.equal(second.nextBeforeId, null);
  for (const renderBeforeId of ['0', '1e3', '18446744073709551616', ['1', '2']]) {
    const invalid = await get(projectId, { query: { includeRenderHistory: '1', renderBeforeId } });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, 'INVALID_VIDEO_RENDER_CURSOR');
  }
});
