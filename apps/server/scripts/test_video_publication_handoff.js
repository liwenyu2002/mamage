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
    module, { env: { ORGANIZATION_UNITS_ACTIVE: '1', VIDEO_RENDER_RECOVER_ON_BOOT: '0', MEDIA_URL_SECRET: 'isolated-video-render-fixture' } }, logger);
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
  const storage = {
    getUploadTempDir: () => '/unused-fixture',
    assertObjectStorage() {},
    async createJobWorkDir() { return '/unused-fixture'; },
    async removeWorkDir() {},
    async uploadRender(_file, context) { return { key: outputKey(context) }; },
    verifiedRenderOutputKey: (context, candidate) => candidate === outputKey(context) ? candidate : null,
    mediaProxyUrl: key => '/api/image/' + key + '?fixture=download',
  };
  const cos = {
    keyFromUrlOrPath: value => value,
    isSafeKey: key => key.startsWith('uploads/'),
    isConfigured: () => true,
    async headObject() { return { ContentType: 'video/mp4', ContentLength: 1 }; },
  };
  const mediaAccess = load('lib/media_access.js', {
    '../db': db, './workspace_access': workspace, './cos_storage': cos, './video_editor_storage': storage,
    './iam_account_guard': { allowMedia: async () => true },
    './oidc_assignment_guard': { isOidcAssignmentPending: async () => false },
  });
  const dependencies = { '../db': db, '../lib/permissions': permission, '../lib/workspace_access': workspace,
    '../lib/video_editor_storage': storage, '../lib/media_access': mediaAccess };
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
      rejectEnqueue = false;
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

  }, { ...console, error: (...args) => errors.push(args.join(' ')) });

  const app = express();
  app.use(express.json({ limit: '9mb' }));
  app.use('/api/video-projects', route);
  app.use('/api/image', load('routes/image_proxy.js', { '../lib/cos_storage': cos, '../lib/media_access': mediaAccess }));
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
    async download(url) {
      const response = await fetch(base.replace('/api/video-projects', '') + url, { method: 'HEAD', signal: AbortSignal.timeout(12000) });
      return response.status;
    },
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
  const { pool, device, errors, rendered, complete, rejectNextEnqueue, getRejectedJob, download } = await fixture(t);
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

  const renderCounts = async () => {
    const [[counts]] = await pool.query(
      'SELECT (SELECT COUNT(*) FROM video_render_jobs) AS jobs,' +
      ' (SELECT COUNT(*) FROM video_publications WHERE render_job_id<>0) AS snapshots,' +
      ' (SELECT COUNT(*) FROM fixture_render_queue) AS queue');
    return counts;
  };
  const before = await renderCounts();
  for (const publicationRevisions of [null, [], '', { wechat: 0 }, { wechat: -1 }, { wechat: 1.5 },
    { wechat: '2' }, { douyin: 2 ** 32 }, { bilibili: 1 }, JSON.parse('{"__proto__":1}')]) {
    assert.equal(expectStatus(await first(submit, 'POST', { ...submitCut, publicationRevisions }), 400).error,
      'INVALID_PUBLICATION_REVISIONS');
  }
  for (const publicationRevisions of [{ wechat: 1 }, { wechat: 2, douyin: 2 }, { wechat: 2, xiaohongshu: 1 }]) {
    assert.equal(expectStatus(await first(submit, 'POST', { ...submitCut, publicationRevisions }), 409).error,
      'VIDEO_PUBLICATION_CHANGED');
  }
  assert.equal(expectStatus(await first('/41/render', 'POST', { ...submitCut, publicationRevisions: { wechat: 2 } }), 409).error,
    'VIDEO_PUBLICATION_CHANGED', 'a revision on another project is unavailable');
  assert.deepEqual(await renderCounts(), before, 'a conflicting selection never keeps a partial snapshot or queues a render');
  const eligibleUnchecked = await put(second, 'xiaohongshu', 1, { ...draft('已核对但未勾选') });
  assert.equal(expectStatus(eligibleUnchecked, 200).item.revision, 2);

  const request = { ...submitCut, publicationRevisions: { wechat: 2, douyin: 1 }, clientRequestId: 'hand-off-9', burnCaptions: true };
  expectStatus(await first(submit, 'POST', { ...request, clientRequestId: 'bad id' }), 400);
  const reordered = { ...request, publicationRevisions: { douyin: 1, wechat: 2 } };
  const concurrentRenders = await Promise.all([first(submit, 'POST', request), second(submit, 'POST', reordered)]);
  const submittedOnce = concurrentRenders.map(response => expectStatus(response, 202));
  const paired = submittedOnce[0].job;
  assert.equal(submittedOnce[1].job.id, paired.id, 'two devices retrying the same request enqueue just one render');
  assert.equal(submittedOnce.filter(item => item.replayed).length, 1);
  assert.equal(paired.options.publicationCount, 2);
  assert.equal(paired.options.projectVersion, 9);
  assert.deepEqual(paired.options.submission.publicationRevisions, request.publicationRevisions);
  assert.doesNotMatch(JSON.stringify(paired.options), /甲设备修订|乙设备修订|抖音稿|已核对但未勾选/);
  assert.equal(paired.status, 'queued');
  expectStatus(await second(snapshot(paired.id)), 404);
  assert.deepEqual(expectStatus(await second(history), 200).renderHistory.jobs, []);

  const after = expectStatus(await put(second, 'wechat', 2, draft('同一剪辑新增文案')), 200).item;
  assert.equal(after.revision, 3);
  const retried = expectStatus(await second(submit, 'POST', request), 202);
  assert.equal(retried.job.id, paired.id);
  assert.equal(retried.replayed, true);
  const changedDelivery = { ...request, burnCaptions: false };
  assert.equal(expectStatus(await first(submit, 'POST', changedDelivery), 409).error, 'VIDEO_RENDER_REQUEST_CHANGED');
  for (const publicationRevisions of [{ wechat: 3, douyin: 1 }, { douyin: 1 }, {}]) {
    assert.equal(expectStatus(await first(submit, 'POST', { ...request, publicationRevisions }), 409).error,
      'VIDEO_RENDER_REQUEST_CHANGED');
  }
  assert.equal(expectStatus(await second('/40'), 200).project.version, 9);
  const later = expectStatus(await second(submit, 'POST', { ...submitCut, publicationRevisions: { wechat: 3, douyin: 1 } }), 202).job;
  assert.equal(later.options.publicationCount, 2);

  const onlyVideoRequest = { ...submitCut, clientRequestId: 'video-only-9' };
  const videoOnly = expectStatus(await first(submit, 'POST', onlyVideoRequest), 202).job;
  const emptyMap = expectStatus(await second(submit, 'POST', { ...onlyVideoRequest, publicationRevisions: {} }), 202);
  assert.equal(emptyMap.replayed, true);
  assert.equal(emptyMap.job.id, videoOnly.id);
  const explicitVideoOnly = expectStatus(await first(submit, 'POST', { ...submitCut, publicationRevisions: {} }), 202).job;
  for (const job of [videoOnly, explicitVideoOnly]) assert.equal(job.options.publicationCount ?? 0, 0);

  const changed = { ...project, clips: [{ ...clip, outPoint: 3 }] };
  const changedCut = videoCutFingerprint(changed);
  assert.notEqual(changedCut, cut);
  assert.equal(expectStatus(await second('/40', 'PUT', { expectedVersion: 9, project: changed }), 200).project.version, 10);
  assert.equal(expectStatus(await first(submit, 'POST', submitCut), 409).error, 'VIDEO_PROJECT_CHANGED');
  assert.equal(expectStatus(await first(submit, 'POST', request), 202).job.id, paired.id);
  assert.equal(expectStatus(await first(submit, 'POST', {
    publicationCutFingerprint: changedCut, publicationRevisions: { wechat: 3 },
  }), 400).error, 'INVALID_PROJECT_VERSION');
  assert.equal(expectStatus(await first(submit, 'POST', {
    expectedVersion: 10, publicationRevisions: { wechat: 3 },
  }), 400).error, 'INVALID_PUBLICATION_CUT');
  for (const fingerprint of ['ABC', 'f'.repeat(17), null]) {
    assert.equal(expectStatus(await first(submit, 'POST', {
      expectedVersion: 10, publicationCutFingerprint: fingerprint,
    }), 400).error, 'INVALID_PUBLICATION_CUT');
  }
  const beforeCutConflicts = await renderCounts();
  for (const fingerprint of [cut, changedCut]) {
    assert.equal(expectStatus(await first(submit, 'POST', {
      expectedVersion: 10, publicationCutFingerprint: fingerprint, publicationRevisions: { wechat: 3 },
    }), 409).error, 'VIDEO_PUBLICATION_CHANGED');
  }
  assert.deepEqual(await renderCounts(), beforeCutConflicts);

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
  for (const job of [videoOnly, explicitVideoOnly, ...unmatchedJobs]) {
    await complete(job.id);
    assert.deepEqual(expectStatus(await first(snapshot(job.id)), 200), { items: [] });
  }
  assert.deepEqual(rendered.map(entry => entry.cut), [cut, cut, cut, cut, changedCut, changedCut, changedCut]);
  assert.equal(rendered[0].options.publicationCount, 2);
  assert.deepEqual(expectStatus(await first(snapshot(paired.id)), 200).items, [douyin, winner]);
  assert.deepEqual(expectStatus(await second(snapshot(later.id)), 200).items, [douyin, after]);

  const listed = expectStatus(await second(history), 200).renderHistory.jobs;
  assert.deepEqual(expectStatus(await second('/41?includeRenderHistory=1'), 200).renderHistory.jobs, []);
  const expectedJobs = [...unmatchedJobs].reverse().map(job => [job.id, 10, 0])
    .concat([[explicitVideoOnly.id, 9, 0], [videoOnly.id, 9, 0], [later.id, 9, 2], [paired.id, 9, 2]]);
  assert.deepEqual(listed.map(job => [job.id, job.projectVersion, job.options.publicationCount ?? 0]), expectedJobs);
  for (const job of listed) {
    assert.equal(job.outputUrl.split('&ma=')[0], '/api/image/' + outputKey({ orgId: 2, userId: 7, projectId, jobId: job.id }) + '?fixture=download');
    assert.equal(await download(job.outputUrl), 200);
    assert.equal(expectStatus(await second(snapshot(job.id)), 200).items.length, job.options.publicationCount ?? 0);
  }

  for (const blocked of [device(9), device(7, 9)]) {
    expectStatus(await blocked(current), 404);
    expectStatus(await put(blocked, 'wechat', 3, draft('越权')), 404);
    expectStatus(await blocked(snapshot(paired.id)), 404);
    expectStatus(await blocked(history), 404);
    expectStatus(await blocked(submit, 'POST', { expectedVersion: 10, publicationCutFingerprint: changedCut, publicationRevisions: { wechat: 3 } }), 404);
  }
  expectStatus(await device(10)(snapshot(paired.id)), 403);

  const reviewedAgain = { ...draft('核对新版'), reviewedCut: { version: 10, fingerprint: changedCut } };
  const newest = expectStatus(await put(first, 'wechat', 3, reviewedAgain), 200).item;
  const newSubmit = { expectedVersion: 10, publicationCutFingerprint: changedCut, publicationRevisions: { wechat: newest.revision } };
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

  const legacySource = { ...project, clips: [{ sourceId: 'opening', inPoint: 0, outPoint: 1 }],
    sources: [{ id: 'opening', name: '原片', asset_id: '101' }] };
  const canonicalSource = { ...legacySource, sources: [{ id: 'opening', name: '原片', assetId: '101' }] };
  const swappedSource = { ...legacySource, sources: [{ id: 'opening', name: '原片', serverId: '102' }] };
  const sourceCut = videoCutFingerprint(legacySource);
  const swappedCut = videoCutFingerprint(swappedSource);
  assert.equal(sourceCut, videoCutFingerprint(canonicalSource));
  assert.notEqual(sourceCut, swappedCut);
  const { buildRenderSpec } = require('../lib/video_render');
  const assets = ['101', '102'].map(id => ({ id, storage_path: __filename, duration_seconds: 2 }));
  const beforeSwap = await buildRenderSpec(legacySource, assets);
  const afterSwap = await buildRenderSpec(swappedSource, assets);
  assert.deepEqual([beforeSwap.clips[0].asset.id, afterSwap.clips[0].asset.id], ['101', '102']);
  expectStatus(await first('/41', 'PUT', { expectedVersion: 9, project: legacySource }), 200);
  expectStatus(await put(first, 'wechat', 0, { ...draft('原片甲'), reviewedCut: { version: 10, fingerprint: sourceCut } }, '/41/publications'), 200);
  const matchedLegacySource = expectStatus(await first('/41/render', 'POST', {
    expectedVersion: 10, publicationCutFingerprint: sourceCut, publicationRevisions: { wechat: 1 },
  }), 202).job;
  assert.equal(matchedLegacySource.options.publicationCount, 1);
  expectStatus(await first('/41', 'PUT', { expectedVersion: 10, project: swappedSource }), 200);
  for (const fingerprint of [sourceCut, swappedCut]) {
    assert.equal(expectStatus(await first('/41/render', 'POST', {
      expectedVersion: 11, publicationCutFingerprint: fingerprint, publicationRevisions: { wechat: 1 },
    }), 409).error, 'VIDEO_PUBLICATION_CHANGED');
  }

  const originalOutput = listed.find(job => job.id === paired.id).outputUrl;
  await pool.query("UPDATE video_render_jobs SET output_path='unexpected.mp4' WHERE id=?", [paired.id]);
  expectStatus(await first(snapshot(paired.id)), 404);
  assert.equal(expectStatus(await first('/renders/' + paired.id), 200).job.outputUrl, null);
  assert.ok(!expectStatus(await first(history), 200).renderHistory.jobs.some(job => job.id === paired.id));
  assert.equal(await download(originalOutput), 403);
  await pool.query('UPDATE video_render_jobs SET output_path=? WHERE id=?',
    [outputKey({ orgId: 2, userId: 7, projectId, jobId: paired.id }), paired.id]);

  const legacyOwner = device(11, 'legacy');
  await pool.query("INSERT INTO users VALUES (11,3,NULL,1,'photographer')");
  await pool.query('INSERT INTO video_projects (id,user_id,org_id,unit_id,name,project_json,version) VALUES (44,11,3,NULL,?,?,1)',
    [project.name, JSON.stringify(project)]);
  assert.equal(expectStatus(await legacyOwner('/'), 200).projects[0].id, '44');
  expectStatus(await legacyOwner('/44', 'PUT', { project }), 200);
  expectStatus(await put(legacyOwner, 'wechat', 0, { ...draft('旧机构稿'), reviewedCut: { version: 2, fingerprint: cut } }, '/44/publications'), 200);
  const legacyJob = expectStatus(await legacyOwner('/44/render', 'POST', {
    expectedVersion: 2, publicationCutFingerprint: cut, publicationRevisions: { wechat: 1 },
  }), 202).job;
  const pendingLegacyJob = expectStatus(await legacyOwner('/44/render', 'POST', {}), 202).job;
  await complete(legacyJob.id);
  const legacyUrl = expectStatus(await legacyOwner('/renders/' + legacyJob.id), 200).job.outputUrl;
  assert.equal(await download(legacyUrl), 200);
  await pool.query('INSERT INTO video_projects (id,user_id,org_id,unit_id,name,project_json,version) VALUES (45,11,3,NULL,?,?,1)',
    [project.name, JSON.stringify(project)]);
  const deletedProjectJob = expectStatus(await legacyOwner('/45/render', 'POST', {}), 202).job;
  expectStatus(await legacyOwner('/45', 'DELETE'), 200);
  await complete(deletedProjectJob.id);
  const [[deletedJob]] = await pool.query('SELECT status FROM video_render_jobs WHERE id=?', [deletedProjectJob.id]);
  assert.equal(deletedJob.status, 'failed');
  await pool.query('UPDATE users SET organization_id=4 WHERE id=11');
  assert.deepEqual(expectStatus(await legacyOwner('/'), 200).projects, []);
  for (const endpoint of ['/44', '/44?includeRenderHistory=1', '/44/publications', '/renders/' + legacyJob.id, snapshot(legacyJob.id)]) {
    expectStatus(await legacyOwner(endpoint), 404);
  }
  expectStatus(await legacyOwner('/44', 'PUT', { project }), 404);
  expectStatus(await legacyOwner('/44', 'DELETE'), 404);
  expectStatus(await legacyOwner('/44/render', 'POST', {}), 404);
  expectStatus(await legacyOwner('/renders/' + pendingLegacyJob.id + '/cancel', 'POST'), 404);
  assert.equal(await download(legacyUrl), 403);
  const [[preserved]] = await pool.query('SELECT version FROM video_projects WHERE id=44');
  assert.equal(preserved.version, 2);
  const [[pendingAfterDeniedCancel]] = await pool.query('SELECT status FROM video_render_jobs WHERE id=?', [pendingLegacyJob.id]);
  assert.equal(pendingAfterDeniedCancel.status, 'queued');
  await complete(pendingLegacyJob.id);
  const [[pendingAfterWorker]] = await pool.query('SELECT status FROM video_render_jobs WHERE id=?', [pendingLegacyJob.id]);
  assert.equal(pendingAfterWorker.status, 'failed');

  await pool.query('UPDATE organization_unit_memberships SET removed_at=NOW() WHERE user_id=7 AND unit_id=8');
  expectStatus(await first(snapshot(paired.id)), 403);
  expectStatus(await second(history), 403);
  assert.equal(await download(originalOutput), 403);
});
