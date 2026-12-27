const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

if (!String(process.env.DB_NAME || '').endsWith('_workspace_test')) {
  throw new Error('Set DB_NAME to an isolated *_workspace_test database');
}
process.env.ORGANIZATION_UNITS_ACTIVE = '1';
process.env.VIDEO_RENDER_RECOVER_ON_BOOT = '0';

const { pool } = require('../db');
const { JWT_SECRET } = require('../config/keys');
const storage = require('../lib/video_editor_storage');
const router = require('../routes/video_projects');

async function verifyRenderRecovery(userId, projectId) {
  const dao = require('../lib/queries/video_projects');
  const { coordinator } = require('../lib/distributed_runtime');
  const liveProject = await dao.findProjectById(pool, projectId);
  const snapshot = {
    ...liveProject,
    version: 1,
    project_json: { clips: [{ kind: 'blank', inPoint: 0, outPoint: 0.5 }], sources: [] },
  };
  assert.ok(Number(liveProject.version) > snapshot.version, 'recovery must use the original queued cut');
  const rows = Array.from({ length: 105 }, () => [projectId, userId, 'queued', JSON.stringify({ projectVersion: 999 })]);
  await pool.query('INSERT INTO video_render_jobs (project_id,user_id,status,render_options) VALUES ?', [rows]);
  await router.recoverInterruptedRenders();
  for (let i = 0; i < 100; i++) {
    const [[counts]] = await pool.query("SELECT COUNT(*) AS n FROM video_render_jobs WHERE project_id=? AND error_text LIKE '排队时的工程版本%'", [projectId]);
    if (counts.n === 105) break;
    if (i === 99) assert.fail('all queued jobs, including the second page, must check the saved project version');
    await new Promise(resolve => setTimeout(resolve, 30));
  }

  const originalProbe = dao.findRenderJobStatus, originalDir = storage.createJobWorkDir, originalUpload = storage.uploadRender;
  const priorMode = process.env.MAMAGE_DISTRIBUTED_RUNTIME;
  process.env.MAMAGE_DISTRIBUTED_RUNTIME = '1';
  const tasks = [];
  try {
    for (const status of ['done', 'failed']) {
      const [job] = await pool.query("INSERT INTO video_render_jobs (project_id,user_id,status) VALUES (?,?,'running')", [projectId,userId]);
      tasks.push(String(job.insertId));
      const task = { jobId: job.insertId, userId, options: { projectVersion: snapshot.version, width: 320, height: 320, fps: 12 },
        projectRow: snapshot };
      await pool.query("INSERT INTO runtime_tasks (kind,dedupe_key,lane,payload,status,available_at) VALUES ('video-render',?,'render',?,?,0)",
        [tasks.at(-1), JSON.stringify(task), status]);
    }
    let polls = 0, recoveredPoll = false, uploaded = false;
    dao.findRenderJobStatus = async (...args) => {
      polls++;
      if (polls === 1) throw Object.assign(new Error('fixture interrupted read'), { code: 'ECONNRESET' });
      const status = await originalProbe(...args);
      recoveredPoll = status === 'running';
      return status;
    };
    storage.createJobWorkDir = async jobId => {
      for (let i = 0; i < 120 && !recoveredPoll; i++) await new Promise(resolve => setTimeout(resolve, 25));
      assert.ok(recoveredPoll, 'cancellation polling must recover and see the running job');
      return originalDir(jobId);
    };
    storage.uploadRender = async output => {
      assert.ok((await require('node:fs/promises').stat(output)).size > 0);
      uploaded = true;
      return { key: 'uploads/video-editor/renders/fixture/blank.mp4' };
    };
    await router.recoverInterruptedRenders();
    assert.equal(await originalProbe(pool, tasks[1]), 'failed');
    await coordinator.tick();
    for (let i = 0; i < 200 && !coordinator.isIdle(); i++) await new Promise(resolve => setTimeout(resolve, 35));
    const [[recovered]] = await pool.query('SELECT status, error_text FROM video_render_jobs WHERE id = ?', [tasks[0]]);
    assert.equal(recovered?.status, 'completed', 'poll outage must not cancel the original snapshot: ' + (recovered?.error_text || ''));
    assert.ok(uploaded);
  } finally {
    await coordinator.stop();
    if (tasks.length) await pool.query("DELETE FROM runtime_tasks WHERE kind='video-render' AND dedupe_key IN (?)", [tasks]);
    if (priorMode === undefined) delete process.env.MAMAGE_DISTRIBUTED_RUNTIME;
    else process.env.MAMAGE_DISTRIBUTED_RUNTIME = priorMode;
    dao.findRenderJobStatus = originalProbe;
    storage.createJobWorkDir = originalDir;
    storage.uploadRender = originalUpload;
  }
}

async function main() {
  const suffix = crypto.randomBytes(8).toString('hex');
  const ids = {};
  let server;
  const originalAssertStorage = storage.assertObjectStorage;
  try {
    const [permission] = await pool.query('INSERT INTO role_permissions (role, permission) VALUES (?, ?)',
      ['photographer', 'ai.generate']);
    ids.permission = permission.insertId;
    const [org] = await pool.query('INSERT INTO organizations (name, slug, code) VALUES (?, ?, ?)',
      ['Video unit test', `video-unit-${suffix}`, `VIDEO-${suffix}`]);
    ids.org = org.insertId;
    const [unitA] = await pool.query('INSERT INTO organization_units (organization_id, slug, name) VALUES (?, ?, ?)',
      [ids.org, `a-${suffix}`, 'A']);
    const [unitB] = await pool.query('INSERT INTO organization_units (organization_id, slug, name) VALUES (?, ?, ?)',
      [ids.org, `b-${suffix}`, 'B']);
    ids.unitA = unitA.insertId;
    ids.unitB = unitB.insertId;
    const [user] = await pool.query(
      'INSERT INTO users (student_no, name, role, organization_id, active_unit_id) VALUES (?, ?, ?, ?, ?)',
      [`video-${suffix}`, 'Video tester', 'photographer', ids.org, ids.unitA]);
    ids.user = user.insertId;
    await pool.query(
      'INSERT INTO organization_unit_memberships (unit_id, user_id, role) VALUES (?, ?, ?), (?, ?, ?)',
      [ids.unitA, ids.user, 'editor', ids.unitB, ids.user, 'editor']);
    const makeAsset = async (unitId) => {
      const [result] = await pool.query(
        `INSERT INTO video_editor_assets (user_id, org_id, unit_id, name, storage_path)
         VALUES (?, ?, ?, ?, ?)`,
        [ids.user, ids.org, unitId, `asset-${unitId}`, `uploads/video-editor/assets/${suffix}/${unitId}.mp4`]);
      return result.insertId;
    };
    ids.assetA = await makeAsset(ids.unitA);
    ids.assetB = await makeAsset(ids.unitB);
    ids.assetLegacy = await makeAsset(null);

    const projectJson = JSON.stringify({
      sources: [{ id: 'source-1', assetId: String(ids.assetA) }],
      clips: [{ sourceId: 'source-1', inPoint: 0, outPoint: 1 }],
    });
    const [project] = await pool.query(
      `INSERT INTO video_projects (user_id, org_id, unit_id, name, project_json)
       VALUES (?, ?, ?, ?, ?)`, [ids.user, ids.org, ids.unitB, 'Cross-unit asset test', projectJson]);
    ids.project = project.insertId;

    storage.assertObjectStorage = () => {};
    const app = express();
    app.use(express.json());
    app.use('/api/video-projects', router);
    server = await new Promise((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const base = `http://127.0.0.1:${server.address().port}/api/video-projects`;
    const token = jwt.sign({ id: ids.user }, JWT_SECRET, { expiresIn: '5m' });
    const headers = (unitId) => ({ Authorization: `Bearer ${token}`, 'x-mamage-unit-id': String(unitId) });
    const listA = await fetch(`${base}/assets`, { headers: headers(ids.unitA) });
    assert.equal(listA.status, 200);
    assert.deepEqual((await listA.json()).assets.map((asset) => Number(asset.id)), [ids.assetA]);
    const listB = await fetch(`${base}/assets`, { headers: headers(ids.unitB) });
    assert.equal(listB.status, 200);
    assert.deepEqual((await listB.json()).assets.map((asset) => Number(asset.id)), [ids.assetB]);
    const analyzeOtherUnit = await fetch(`${base}/assets/${ids.assetA}/analyze`, {
      method: 'POST', headers: headers(ids.unitB),
    });
    assert.equal(analyzeOtherUnit.status, 404);
    const render = await fetch(`${base}/${ids.project}/render`, { method: 'POST', headers: headers(ids.unitB) });
    assert.equal(render.status, 202);
    const jobId = (await render.json()).job.id;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const [jobs] = await pool.query('SELECT status, error_text FROM video_render_jobs WHERE id = ?', [jobId]);
      if (jobs[0].status === 'failed') {
        assert.match(jobs[0].error_text, /无权访问/);
        break;
      }
      if (attempt === 59) assert.fail('render did not reject cross-unit asset');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const jobUrl = base + '/renders/' + jobId;
    assert.equal((await fetch(jobUrl, { headers: headers(ids.unitA) })).status, 404);
    assert.equal((await fetch(jobUrl + '/cancel', { method: 'POST', headers: headers(ids.unitA) })).status, 404);
    const sameUnit = await (await fetch(jobUrl, { headers: headers(ids.unitB) })).json();
    assert.equal(sameUnit.job.status, 'failed');
    const cancelFinished = await (await fetch(jobUrl + '/cancel', { method: 'POST', headers: headers(ids.unitB) })).json();
    assert.equal(cancelFinished.job.status, sameUnit.job.status, 'late cancellation preserves terminal result');
    const save = (name, version, unit = ids.unitB) => fetch(`${base}/${ids.project}`, {
      method: 'PUT', headers: { ...headers(unit), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, project: { clips: [], sources: [] }, expectedVersion: version }),
    });
    const initial = await (await fetch(`${base}/${ids.project}`, { headers: headers(ids.unitB) })).json();
    const version = initial.project.version;
    assert.equal((await save('wrong unit', version, ids.unitA)).status, 404);
    for (const invalid of [null, '1', 0, -2]) assert.equal((await save('invalid', invalid)).status, 400);
    const saves = await Promise.all([save('editor A', version), save('editor B', version)]);
    assert.deepEqual(saves.map(result => result.status).sort(), [200, 409]);
    const receipt = await saves.find(result => result.ok).json();
    assert.equal(receipt.project.version, version + 1);
    assert.equal((await saves.find(result => !result.ok).json()).error, 'VIDEO_PROJECT_CHANGED');
    assert.equal((await save('legacy client', undefined)).status, 200);
    const outdatedRender = await fetch(`${base}/${ids.project}/render`, { method: 'POST',
      headers: { ...headers(ids.unitB), 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedVersion: version }) });
    assert.equal(outdatedRender.status, 409);
    const [jobsAfter] = await pool.query('SELECT id FROM video_render_jobs WHERE project_id = ?', [ids.project]);
    assert.equal(jobsAfter.length, 1, 'outdated edits do not enqueue a second render');
    const clientRequestId = crypto.randomUUID();
    const create = (title, unit = ids.unitB) => fetch(base, { method: 'POST',
      headers: { ...headers(unit), 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientRequestId, name: title, project: { clips: [], name: title } }) });
    const creations = await Promise.all([create('校史工程'), create('校史工程')]);
    assert.deepEqual(creations.map(r => r.status), [201, 201]);
    const a = (await creations[0].json()).project, b = (await creations[1].json()).project;
    assert.deepEqual(a, b);
    const changedCreate = await create('校史工程第二版');
    assert.equal(changedCreate.status, 409);
    assert.equal((await changedCreate.json()).receipt.version, 1);
    assert.equal((await create('校史工程', ids.unitA)).status, 404);
    await fetch(base + '/' + a.id, { method: 'DELETE', headers: headers(ids.unitB) });
    assert.equal((await create('校史工程')).status, 410);
    await verifyRenderRecovery(ids.user, ids.project);
    console.log('Workspace video assets, concurrent saves, paginated recovery and interrupted render polling passed');
  } finally {
    storage.assertObjectStorage = originalAssertStorage;
    if (server) await new Promise((resolve) => server.close(resolve));
    if (ids.project) await pool.query('DELETE FROM video_render_jobs WHERE project_id = ?', [ids.project]);
    if (ids.user) await pool.query('DELETE FROM video_projects WHERE user_id = ?', [ids.user]);
    if (ids.user) await pool.query('DELETE FROM video_editor_assets WHERE user_id = ?', [ids.user]);
    if (ids.user) await pool.query('DELETE FROM organization_unit_memberships WHERE user_id = ?', [ids.user]);
    if (ids.user) await pool.query('DELETE FROM users WHERE id = ?', [ids.user]);
    if (ids.unitA) await pool.query('DELETE FROM organization_units WHERE id IN (?, ?)', [ids.unitA, ids.unitB]);
    if (ids.org) await pool.query('DELETE FROM organizations WHERE id = ?', [ids.org]);
    if (ids.permission) await pool.query('DELETE FROM role_permissions WHERE id = ?', [ids.permission]);
    await pool.end();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
