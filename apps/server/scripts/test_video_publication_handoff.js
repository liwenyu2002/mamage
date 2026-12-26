// Run with node scripts/verify-workspace-db.cjs test_video_publication_handoff.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const express = require('express');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');
const { mysqlFixtureOptions } = require('../../../scripts/verify-workspace-db.cjs');
const { videoCutFingerprint } = require('../lib/editor_shared/videoCut.mjs');
const { trackClips } = require('../lib/editor_shared/videoTimeline.mjs');

function load(relative, replacements, logger = console) {
  const filename = path.join(__dirname, '..', relative);
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  compileFunction(readFileSync(filename, 'utf8'), ['require', 'module', 'process', 'console'], { filename })(
    name => Object.hasOwn(replacements, name) ? replacements[name] : localRequire(name),
    module, { env: { ORGANIZATION_UNITS_ACTIVE: '1', VIDEO_RENDER_RECOVER_ON_BOOT: '0' } }, logger);
  return module.exports;
}

const outputKey = ({ orgId, userId, projectId, jobId }) =>
  'uploads/video-editor/renders/' + [orgId, userId, projectId, jobId + '.mp4'].join('/');

async function fixture(t) {
  const pool = mysql.createPool({ ...mysqlFixtureOptions(), connectionLimit: 6 });
  t.after(() => pool.end());
  for (const migration of ['20260723_001_video_editor.sql', '20260927_003_video_project_units.sql', '20261227_015_video_publications.sql']) {
    await pool.query(readFileSync(path.join(__dirname, 'migrations', migration), 'utf8'));
  }
  await pool.query([
    'CREATE TABLE users(id INT PRIMARY KEY, organization_id INT, active_unit_id INT, view_organization_photos INT, role VARCHAR(16))',
    'CREATE TABLE organization_units(id INT PRIMARY KEY, organization_id INT, archived_at DATETIME)',
    'CREATE TABLE organization_unit_memberships(unit_id INT, user_id INT, role VARCHAR(16), removed_at DATETIME)',
    'CREATE TABLE organization_admin_grants(organization_id INT, user_id INT)',
    'CREATE TABLE role_permissions(role VARCHAR(16), permission VARCHAR(32))',
    'CREATE TABLE fixture_render_queue(job_id BIGINT UNSIGNED PRIMARY KEY, task JSON NOT NULL) ENGINE=InnoDB',
    "INSERT INTO users VALUES (7,2,8,1,'photographer'), (9,2,8,1,'photographer'), (10,2,8,1,'photographer')",
    'INSERT INTO organization_units VALUES (8,2,NULL), (9,2,NULL)',
    "INSERT INTO organization_unit_memberships VALUES (8,7,'editor',NULL), (9,7,'editor',NULL), (8,9,'editor',NULL), (8,10,'viewer',NULL)",
    "INSERT INTO role_permissions VALUES ('photographer','ai.generate')",
  ].join(';'));

  const jwtKey = randomBytes(32).toString('hex');
  const db = { pool };
  const requestUser = load('lib/request_user.js', { '../config/keys': { JWT_SECRET: jwtKey }, '../db': db });
  const workspace = load('lib/workspace_access.js', { '../db': db });
  const permission = load('lib/permissions.js', {
    '../db': db, './request_user': requestUser, './workspace_access': workspace, './face_access': {},
  }, { ...console, warn() {} });
  const dependencies = { '../db': db, '../lib/permissions': permission, '../lib/workspace_access': workspace };
  const publicationRouter = load('routes/video_publications.js', dependencies);

  const errors = [];
  const rendered = [];
  let runRender, rejectEnqueue = false, rejectedJob, failWorker = false;
  const coordinator = {
    register(kind, lane, handler) {
      assert.deepEqual([kind, lane], ['video-render', 'render']);
      runRender = handler;
    },
    async enqueue(kind, id, task, { connection }) {
      assert.equal(kind, 'video-render');
      assert.equal(String(task.jobId), String(id));
      await connection.query('INSERT INTO fixture_render_queue VALUES (?, ?)', [id, JSON.stringify(task)]);
      if (!rejectEnqueue) return;
      const [[{ count }]] = await connection.query('SELECT COUNT(*) AS count FROM video_publications WHERE render_job_id=?', [id]);
      rejectedJob = { id: String(id), snapshotCount: Number(count) };
      throw new Error('injected handoff queue failure');
    },
  };
  const route = load('routes/video_projects.js', {
    ...dependencies,
    './video_publications': publicationRouter,
    '../lib/cos_storage': {},
    '../lib/video_analysis': {},
    '../lib/shared_runtime_state': { createSharedStore: () => ({}) },
    '../lib/distributed_runtime': { coordinator, distributed: () => true },
    '../lib/video_render': {
      normalizeProjectClips: project => trackClips(project, 'video'),
      async renderProject({ project, options }) {
        if (failWorker) throw new Error('injected render failure');
        rendered.push({ cut: videoCutFingerprint(project), options });
        return { silentGalleryAudioClips: 0 };
      },
    },
    '../lib/video_editor_storage': {
      getUploadTempDir: () => '/unused-fixture',
      assertObjectStorage() {},
      async createJobWorkDir() { return '/unused-fixture'; },
      async removeWorkDir() {},
      async uploadRender(_file, context) { return { key: outputKey(context) }; },
      verifiedRenderOutputKey: (context, candidate) => candidate === outputKey(context) ? candidate : null,
      mediaProxyUrl: key => '/api/image/' + key + '?fixture=download',
    },
  }, { ...console, error: (...args) => errors.push(args.join(' ')) });

  const app = express();
  app.use(express.json({ limit: '9mb' }));
  app.use('/api/video-projects', route);
  const server = app.listen(0, '127.0.0.1');
  const closed = once(server, 'close');
  t.after(async () => { server.close(); await closed; });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port + '/api/video-projects';

  const device = (id = 7, unit = 8) => {
    const token = jwt.sign({ id, jti: randomBytes(8).toString('hex') }, jwtKey, { expiresIn: '5m' });
    return async (endpoint, method = 'GET', body) => {
      const response = await fetch(base + endpoint, {
        method, signal: AbortSignal.timeout(12000),
        headers: { Authorization: 'Bearer ' + token, 'x-mamage-unit-id': String(unit), 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
    };
  };

  return {
    pool, device, errors, rendered,
    rejectNextEnqueue() { rejectEnqueue = true; },
    getRejectedJob() { return rejectedJob; },
    async complete(id, { fail = false } = {}) {
      const [[row]] = await pool.query('SELECT task FROM fixture_render_queue WHERE job_id=?', [id]);
      assert.ok(row, 'worker must receive a committed task');
      failWorker = fail;
      try { await runRender(row.task); } finally { failWorker = false; }
    },
  };
}

const projectId = 40;
const current = '/' + projectId + '/publications';
const submit = '/' + projectId + '/render';
const snapshot = jobId => '/renders/' + jobId + '/publications';
const history = '/' + projectId + '?includeRenderHistory=1';
const put = (device, platform, expectedRevision, draft, endpoint = current) =>
  device(endpoint + '/' + platform, 'PUT', { expectedRevision, draft });

function expectStatus(response, status) {
  assert.equal(response.status, status, JSON.stringify(response.body).slice(0, 500));
  return response.body;
}

test('video handoff binds immutable publication revisions to the rendered project transaction', { timeout: 100000 }, async t => {
  const { pool, device, errors, rendered, complete, rejectNextEnqueue, getRejectedJob } = await fixture(t);
  const first = device(), second = device();
  const clip = { id: 'opening', kind: 'blank', inPoint: 0, outPoint: 2 };
  const project = { name: '发布夹具', aspectRatio: '9:16', clips: [clip], audioClips: [], captions: [], sources: [] };
  const cut = videoCutFingerprint(project);
  const draft = body => ({ title: '活动短片', body, topics: '#活动', reviewedCut: { version: 9, fingerprint: cut },
    references: [{ kind: 'quote', text: '采访原话', start: 0, end: 1 }],
    previousVersions: [{ body: '先前版本', topics: '' }] });
  const submitCut = { expectedVersion: 9, publicationCutFingerprint: cut };
  await pool.query('INSERT INTO video_projects (id,user_id,org_id,unit_id,name,project_json,version) VALUES ?',
    [[40, 41].map(id => [id, 7, 2, 8, project.name, JSON.stringify(project), 9])]);

  const empty = await first(current);
  assert.deepEqual(expectStatus(empty, 200), { items: [] });
  assert.equal(empty.cache, 'private, no-store');
  const badCreate = await put(first, 'wechat', 1, draft('错误初始版本'));
  assert.deepEqual(expectStatus(badCreate, 409), { error: 'VIDEO_PUBLICATION_CHANGED', item: null });

  const initial = expectStatus(await put(first, 'wechat', 0, draft('原稿')), 200).item;
  assert.equal(initial.revision, 1);
  const edited = ['甲设备修订', '乙设备修订'].map(draft);
  const concurrent = await Promise.all([put(first, 'wechat', 1, edited[0]), put(second, 'wechat', 1, edited[1])]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 409]);
  const winnerIndex = concurrent.findIndex(response => response.status === 200);
  const winner = concurrent[winnerIndex].body.item;
  assert.equal(winner.revision, 2);
  assert.deepEqual(winner.draft, edited[winnerIndex]);
  assert.deepEqual(concurrent[1 - winnerIndex].body, { error: 'VIDEO_PUBLICATION_CHANGED', item: winner });
  assert.deepEqual(expectStatus(await put(second, 'wechat', 1, edited[winnerIndex]), 200), { item: winner });

  const douyin = expectStatus(await put(second, 'douyin', 0, draft('抖音稿')), 200).item;
  assert.equal(douyin.revision, 1);
  const unreviewed = { title: '小红书', body: '未核对', topics: '#活动' };
  const reference = { kind: 'manuscript', text: '资料摘录' };
  const xiaohongshu = expectStatus(await put(first, 'xiaohongshu', 0, {
    ...unreviewed, localId: 'device-only', token: 'fixture-only',
    references: [{ ...reference, sourceUrl: 'https://fixture.invalid/image?e=100&s=fixture-only' }],
  }), 200).item;
  assert.deepEqual(xiaohongshu.draft, { ...unreviewed, references: [reference] });
  expectStatus(await put(first, 'xiaohongshu', 0, draft('其他工程同一剪辑'), '/41/publications'), 200);
  expectStatus(await put(first, 'xiaohongshu', 1, { body: '字'.repeat(90000), topics: '' }), 413);
  assert.equal(expectStatus(await first('/40'), 200).project.version, 9);

  const paired = expectStatus(await first(submit, 'POST', submitCut), 202).job;
  assert.equal(paired.options.publicationCount, 2);
  assert.equal(paired.options.projectVersion, 9);
  assert.equal(paired.status, 'queued');
  expectStatus(await second(snapshot(paired.id)), 404);
  assert.deepEqual(expectStatus(await second(history), 200).renderHistory.jobs, []);

  const after = expectStatus(await put(second, 'wechat', 2, draft('同一剪辑新增文案')), 200).item;
  assert.equal(after.revision, 3);
  assert.equal(expectStatus(await second('/40'), 200).project.version, 9);
  const later = expectStatus(await second(submit, 'POST', submitCut), 202).job;
  assert.equal(later.options.publicationCount, 2);

  const changed = { ...project, clips: [{ ...clip, outPoint: 3 }] };
  const changedCut = videoCutFingerprint(changed);
  assert.notEqual(changedCut, cut);
  assert.equal(expectStatus(await second('/40', 'PUT', { expectedVersion: 9, project: changed }), 200).project.version, 10);
  assert.equal(expectStatus(await first(submit, 'POST', submitCut), 409).error, 'VIDEO_PROJECT_CHANGED');
  expectStatus(await first(submit, 'POST', { publicationCutFingerprint: changedCut }), 400);
  for (const fingerprint of ['ABC', 'f'.repeat(17), null]) {
    assert.equal(expectStatus(await first(submit, 'POST', {
      expectedVersion: 10, publicationCutFingerprint: fingerprint,
    }), 400).error, 'INVALID_PUBLICATION_CUT');
  }

  const unmatchedJobs = [];
  for (const payload of [{ expectedVersion: 10, publicationCutFingerprint: cut, publicationCount: 99 },
    { expectedVersion: 10, publicationCutFingerprint: changedCut }, {}]) {
    const job = expectStatus(await second(submit, 'POST', payload), 202).job;
    assert.equal(job.options.projectVersion, 10);
    assert.equal(job.options.publicationCount ?? 0, 0);
    unmatchedJobs.push(job);
  }
  await complete(paired.id);
  await complete(later.id);
  for (const job of unmatchedJobs) {
    await complete(job.id);
    assert.deepEqual(expectStatus(await first(snapshot(job.id)), 200), { items: [] });
  }
  assert.deepEqual(rendered.map(entry => entry.cut), [cut, cut, changedCut, changedCut, changedCut]);
  assert.equal(rendered[0].options.publicationCount, 2);
  assert.deepEqual(expectStatus(await first(snapshot(paired.id)), 200).items, [douyin, winner]);
  assert.deepEqual(expectStatus(await second(snapshot(later.id)), 200).items, [douyin, after]);

  const listed = expectStatus(await second(history), 200).renderHistory.jobs;
  assert.deepEqual(expectStatus(await second('/41?includeRenderHistory=1'), 200).renderHistory.jobs, []);
  const expectedJobs = [...unmatchedJobs].reverse().map(job => [job.id, 10, 0]).concat([[later.id, 9, 2], [paired.id, 9, 2]]);
  assert.deepEqual(listed.map(job => [job.id, job.projectVersion, job.options.publicationCount ?? 0]), expectedJobs);
  for (const job of listed) {
    assert.equal(job.outputUrl, '/api/image/' + outputKey({ orgId: 2, userId: 7, projectId, jobId: job.id }) + '?fixture=download');
    assert.equal(expectStatus(await second(snapshot(job.id)), 200).items.length, job.options.publicationCount ?? 0);
  }

  for (const blocked of [device(9), device(7, 9)]) {
    expectStatus(await blocked(current), 404);
    expectStatus(await put(blocked, 'wechat', 3, draft('越权')), 404);
    expectStatus(await blocked(snapshot(paired.id)), 404);
    expectStatus(await blocked(history), 404);
    expectStatus(await blocked(submit, 'POST', { expectedVersion: 10, publicationCutFingerprint: changedCut }), 404);
  }
  expectStatus(await device(10)(snapshot(paired.id)), 403);

  const reviewedAgain = { ...draft('核对新版'), reviewedCut: { version: 10, fingerprint: changedCut } };
  const newest = expectStatus(await put(first, 'wechat', 3, reviewedAgain), 200).item;
  const newSubmit = { expectedVersion: 10, publicationCutFingerprint: changedCut };
  const failed = expectStatus(await first(submit, 'POST', newSubmit), 202).job;
  assert.equal(failed.options.publicationCount, 1);
  await complete(failed.id, { fail: true });
  assert.equal(expectStatus(await first('/renders/' + failed.id), 200).job.status, 'failed');
  expectStatus(await second(snapshot(failed.id)), 404);
  assert.deepEqual(expectStatus(await first(history), 200).renderHistory.jobs.map(job => job.id), listed.map(job => job.id));

  rejectNextEnqueue();
  assert.equal(expectStatus(await first(submit, 'POST', newSubmit), 500).error, 'VIDEO_EDITOR_SERVER_ERROR');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /injected handoff queue failure/);
  const rejected = getRejectedJob();
  assert.equal(rejected.snapshotCount, 1, 'failure must occur after writing a real snapshot');
  const [[rolledBack]] = await pool.query(
    'SELECT (SELECT COUNT(*) FROM video_render_jobs WHERE id=?) AS jobs,' +
    ' (SELECT COUNT(*) FROM video_publications WHERE render_job_id=?) AS snapshots,' +
    ' (SELECT COUNT(*) FROM fixture_render_queue WHERE job_id=?) AS queue',
    [rejected.id, rejected.id, rejected.id]);
  assert.deepEqual(rolledBack, { jobs: 0, snapshots: 0, queue: 0 });
  expectStatus(await first('/renders/' + rejected.id), 404);
  assert.deepEqual(expectStatus(await first(current), 200).items.find(item => item.platform === 'wechat'), newest);
  assert.deepEqual(expectStatus(await first(snapshot(paired.id)), 200).items, [douyin, winner]);

  await pool.query('UPDATE organization_unit_memberships SET removed_at=NOW() WHERE user_id=7 AND unit_id=8');
  expectStatus(await first(snapshot(paired.id)), 403);
  expectStatus(await second(history), 403);
});
