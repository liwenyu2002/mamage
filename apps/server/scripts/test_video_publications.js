const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { validatePublicationUpdate, snapshotPublications, publicationId, publicationFingerprint } = require('../lib/video_publications');

function load(relative, replacements) {
  const filename = path.join(__dirname, '..', relative);
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  compileFunction(readFileSync(filename, 'utf8'), ['require', 'module'], { filename })(
    name => Object.hasOwn(replacements, name) ? replacements[name] : localRequire(name), module);
  return module.exports;
}

function publicationFixture(pool, { permissions, workspace } = {}) {
  workspace ??= load('lib/workspace_access.js', { '../db': { pool } });
  permissions ??= load('lib/permissions.js', {
    '../db': { pool }, './workspace_access': workspace, './request_user': { bearerUserId() {} }, './face_access': {},
  });
  const handlers = new Map();
  load('routes/video_publications.js', {
    express: { Router: () => ({
      get: (route, ...chain) => handlers.set('GET ' + route, chain),
      put: (route, ...chain) => handlers.set('PUT ' + route, chain),
    }) },
    '../db': { pool }, '../lib/permissions': permissions, '../lib/workspace_access': workspace,
    '../lib/video_editor_storage': { verifiedRenderOutputKey({ orgId, userId, projectId, jobId }, candidate) {
      const expected = `uploads/video-editor/renders/${orgId}/${userId}/${projectId}/${jobId}.mp4`;
      return candidate === expected ? expected : null;
    } },
  });
  return async (route, { params = {}, body, unit = '8', user = { id: 7, organization_id: 2 } } = {}) => {
    const [authorize, handle] = handlers.get(route);
    const req = { params, body, user: user && { ...user }, get: name => name === 'x-mamage-unit-id' ? unit : undefined };
    const result = { status: 200, headers: {} };
    const res = {
      status(status) { result.status = status; return this; },
      set(name, value) { result.headers[name] = value; },
      json(value) { result.body = JSON.parse(JSON.stringify(value)); },
    };
    await authorize(req, res, () => handle(req, res));
    return result;
  };
}

test('publication drafts preserve legacy text, reviewed cuts, history, and known evidence fields', () => {
  const activity = { eventId: 12, assetId: 53, version: 'a'.repeat(64), albums: [
    { projectId: 32, sectionId: null, title: '论坛相册', sectionName: '', signedUrl: 'secret' },
  ] };
  const old = { body: '前版', topics: '', references: [{ kind: 'caption', text: '字幕', start: 0, end: 1.25 }] };
  const draft = {
    title: '标题', body: '发布正文', topics: '#活动', reviewedCut: { version: null, fingerprint: '12ab' },
    references: [
      { kind: 'manuscript', text: '报道段落', sourceUrl: 'https://fixture.invalid/news?id=123#段落', sourceTitle: '论坛报道',
        sourceVersion: 'v2', activity, token: 'secret' },
      { kind: 'manuscript', text: '来源地址已过期', sourceUrl: 'https://fixture.invalid/image?e=123&s=secret' },
      { kind: 'manuscript', text: '含登录参数', sourceUrl: 'https://fixture.invalid/#access_token=secret' },
      { kind: 'quote', text: '摘录', original: '完整原话', clipped: true, start: 0, end: 1,
        source: '原片', sourceStart: 2, sourceEnd: 3, previewUrl: 'blob:private' },
    ],
    previousVersions: [old], auth: 'secret', localId: 'local-only',
  };
  const parsed = JSON.parse(validatePublicationUpdate('xiaohongshu', { expectedRevision: 0, draft }).draftJson);
  assert.deepEqual(parsed, {
    title: draft.title, body: draft.body, topics: draft.topics, reviewedCut: draft.reviewedCut,
    references: [
      { kind: 'manuscript', text: '报道段落', sourceUrl: draft.references[0].sourceUrl, sourceTitle: '论坛报道', sourceVersion: 'v2',
        activity: { ...activity, albums: [{ projectId: 32, sectionId: null, title: '论坛相册', sectionName: '' }] } },
      { kind: 'manuscript', text: '来源地址已过期' },
      { kind: 'manuscript', text: '含登录参数' },
      { kind: 'quote', text: '摘录', original: '完整原话', clipped: true, start: 0, end: 1, source: '原片', sourceStart: 2, sourceEnd: 3 },
    ],
    previousVersions: [old],
  });
  assert.deepEqual(JSON.parse(validatePublicationUpdate('wechat', { expectedRevision: 0, draft: old }).draftJson), old);
  assert.equal(publicationId('9007199254740993'), '9007199254740993');
  assert.equal(publicationId(9007199254740992), null);
  assert.equal(publicationId('18446744073709551616'), null);
});

test('publication input limits bytes and accepts only defined platforms, revisions and fingerprints', () => {
  const draft = { body: '', topics: '' };
  for (const expectedRevision of [undefined, '0', -1, 1.5, 2 ** 32]) {
    assert.throws(() => validatePublicationUpdate('wechat', { expectedRevision, draft }), { status: 400 });
  }
  assert.throws(() => validatePublicationUpdate('unknown', { expectedRevision: 0, draft }), { status: 400 });
  assert.throws(() => validatePublicationUpdate('douyin', { expectedRevision: 0, draft: { ...draft, reviewedCut: { fingerprint: 'ABC' } } }), { status: 400 });
  const overhead = Buffer.byteLength(JSON.stringify(draft));
  assert.doesNotThrow(() => validatePublicationUpdate('douyin', {
    expectedRevision: 0, draft: { ...draft, body: 'a'.repeat(256 * 1024 - overhead) },
  }));
  assert.throws(() => validatePublicationUpdate('douyin', {
    expectedRevision: 0, draft: { ...draft, body: '字'.repeat(90000) },
  }), { status: 413 });
});

test('deep JSON is rejected before serialization and remote credentials are excluded from structured fields', () => {
  const draft = { body: '正文保留 https://fixture.invalid/file?sig=opaque', topics: '#论坛 password=opaque' };
  let deep = {};
  for (let level = 0; level < 10000; level++) deep = { nested: deep };
  assert.throws(() => validatePublicationUpdate('wechat', { expectedRevision: 0, draft: { ...draft, extra: deep } }), { status: 400 });
  const input = {
    ...draft,
    title: '标题 https://fixture.invalid/file?X-Amz-Signature=opaque',
    references: [
      { kind: 'manuscript', text: '引文 https://fixture.invalid/audio?X-Goog-Signature=opaque',
        sourceUrl: 'https://fixture.invalid/login?next=https%3A%2F%2Felsewhere.invalid%2F%3Fclient_secret%3Dopaque',
        sourceTitle: 'Authorization: Bearer opaque', sourceVersion: 'v2 credential=opaque' },
      { kind: 'manuscript', text: '公开引文', sourceUrl: 'https://fixture.invalid/?id=7' },
      { kind: 'manuscript', text: '用户名密码', sourceUrl: 'https://user:opaque@fixture.invalid/news' },
    ],
    previousVersions: [{ body: '', topics: '#早版', title: 'https://fixture.invalid/file?xsec_token=opaque' }],
  };
  const result = JSON.parse(validatePublicationUpdate('wechat', { expectedRevision: 0, draft: input }).draftJson);
  const { body, ...structured } = result;
  assert.equal(body, draft.body);
  assert.doesNotMatch(JSON.stringify(structured), /opaque/);
  assert.equal(result.references[1].sourceUrl, input.references[1].sourceUrl);
  assert.throws(() => validatePublicationUpdate('wechat', { expectedRevision: 0,
    draft: { body: '', topics: 's=x '.repeat(22000) } }), { status: 413 });
});

test('snapshot contract rejects rounded identifiers and invalid fingerprints before querying', async () => {
  const calls = [];
  let affectedRows;
  const connection = { query(sql, params) { calls.push({ sql, params }); return [{ affectedRows }]; } };
  await assert.rejects(snapshotPublications(connection, { projectId: 2 ** 53, jobId: '5', fingerprint: 'abc' }), { status: 400 });
  await assert.rejects(snapshotPublications(connection, { projectId: '4', jobId: '0', fingerprint: 'abc' }), { status: 400 });
  await assert.rejects(snapshotPublications(connection, { projectId: '4', jobId: '5', fingerprint: 'a'.repeat(17) }), { status: 400 });
  assert.equal(calls.length, 0);
  assert.ok(publicationFingerprint('0'));
  assert.ok(publicationFingerprint('0123456789abcdef'));
  for (const invalid of ['', 'ABC', '9'.repeat(17), null, 42]) assert.equal(publicationFingerprint(invalid), false);
  const input = { projectId: '9007199254740993', jobId: '5', fingerprint: 'abc' };
  assert.equal(await snapshotPublications(connection, input), 0);
  assert.equal(calls.length, 0);
  const selected = { ...input, revisions: { wechat: 2, douyin: 1 } };
  affectedRows = 1;
  await assert.rejects(snapshotPublications(connection, selected), { code: 'VIDEO_PUBLICATION_CHANGED', status: 409 });
  affectedRows = 2;
  assert.equal(await snapshotPublications(connection, selected), 2);
  assert.deepEqual(calls[0].params, ['5', '9007199254740993', 'wechat', 2, 'douyin', 1, 'abc']);
});

test('routes reject invalid writes, round-trip exact unit IDs, and do not cache private reads', async () => {
  const queries = [];
  const get = publicationFixture({
    async query(sql, args) { queries.push(args); return [[{ platform: null }]]; },
  }, {
    permissions: { requirePermission: permission => (_req, _res, next) => { assert.equal(permission, 'ai.generate'); return next(); } },
    workspace: { resolveWorkspace: async req => ({ orgId: 2, unitId: req.get('x-mamage-unit-id') }), sendWorkspaceError: () => false },
  });
  const result = await get('GET /:id/publications', { params: { id: '9007199254740993' }, unit: '9007199254740995' });
  assert.deepEqual(result.body, { items: [] });
  assert.equal(result.headers['Cache-Control'], 'private, no-store');
  assert.deepEqual(queries, [['9007199254740993', 7, 2, '9007199254740995']]);
  const invalid = await get('PUT /:id/publications/:platform', {
    params: { id: '40', platform: 'douyin' }, body: { expectedRevision: -1, draft: { body: '', topics: '' } },
  });
  assert.equal(invalid.status, 400);
  assert.equal(queries.length, 1);
});

test('isolated MySQL enforces current ownership, concurrent revisions, and immutable render snapshots',
  { skip: process.env.MAMAGE_MYSQL_FIXTURE_ID === undefined, timeout: 120000 }, async t => {
    const { mysqlFixtureOptions } = require('../../../scripts/verify-workspace-db.cjs');
    const options = mysqlFixtureOptions();
    const { withTransaction } = require('../lib/db_transaction');
    const mysql = require('mysql2/promise');
    const pool = mysql.createPool({ ...options, connectionLimit: 4 });
    t.after(() => pool.end());
    const previous = process.env.ORGANIZATION_UNITS_ACTIVE;
    process.env.ORGANIZATION_UNITS_ACTIVE = '1';
    t.after(() => {
      if (previous === undefined) delete process.env.ORGANIZATION_UNITS_ACTIVE;
      else process.env.ORGANIZATION_UNITS_ACTIVE = previous;
    });
    await pool.query(`
      CREATE TABLE users(id INT, organization_id INT, active_unit_id INT UNSIGNED, view_organization_photos INT, role VARCHAR(16));
      CREATE TABLE organization_units(id INT UNSIGNED, organization_id INT, archived_at DATETIME);
      CREATE TABLE organization_unit_memberships(unit_id INT UNSIGNED, user_id INT, role VARCHAR(16), removed_at DATETIME);
      CREATE TABLE organization_admin_grants(organization_id INT, user_id INT);
      CREATE TABLE role_permissions(role VARCHAR(16), permission VARCHAR(32));
      CREATE TABLE video_projects(id BIGINT UNSIGNED PRIMARY KEY, user_id INT, org_id INT NULL, unit_id INT UNSIGNED NULL, version INT);
      CREATE TABLE video_render_jobs(id BIGINT UNSIGNED PRIMARY KEY, project_id BIGINT UNSIGNED, user_id INT, status VARCHAR(16),
        output_path VARCHAR(255), output_url VARCHAR(255));
      CREATE TABLE IF NOT EXISTS video_publications (
        project_id BIGINT UNSIGNED NOT NULL, render_job_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
        platform VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, revision INT UNSIGNED NOT NULL,
        draft_json MEDIUMTEXT NOT NULL, updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY(project_id,render_job_id,platform),
        CONSTRAINT fk_video_publications_project FOREIGN KEY(project_id) REFERENCES video_projects(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
      INSERT INTO users VALUES (7,2,8,1,'photographer'), (9,2,8,1,'photographer'), (10,2,8,1,'photographer'),
        (11,4,NULL,1,'photographer');
      INSERT INTO organization_units VALUES (8,2,NULL), (4294967295,2,NULL);
      INSERT INTO organization_unit_memberships VALUES (8,7,'editor',NULL), (4294967295,7,'editor',NULL),
        (8,9,'editor',NULL), (8,10,'viewer',NULL);
      INSERT INTO video_projects VALUES (9007199254740992,7,2,8,9), (9007199254740993,7,2,8,9), (41,7,2,4294967295,9),
        (42,7,3,8,9), (43,11,4,NULL,9), (44,11,4,8,9), (45,10,2,8,9);
      INSERT INTO video_render_jobs VALUES (9007199254741001,9007199254740993,7,'queued',NULL,NULL),
        (51,9007199254740993,7,'completed','uploads/video-editor/renders/2/7/9007199254740993/51.mp4',NULL),
        (52,9007199254740993,9,'completed','old/other/owner',NULL),
        (53,9007199254740993,7,'failed',NULL,NULL),
        (54,9007199254740993,7,'completed',NULL,NULL),
        (55,9007199254740992,7,'queued',NULL,NULL), (56,9007199254740993,7,'queued',NULL,NULL),
        (57,9007199254740993,7,'queued',NULL,NULL);
    `);
    const request = publicationFixture(pool);
    const id = '9007199254740993';
    const jobId = '9007199254741001';
    const get = (params = {}, info = {}) => request('GET /:id/publications', { ...info, params: { id, ...params } });
    const put = (platform, expectedRevision, draft, info = {}) => request('PUT /:id/publications/:platform', {
      ...info, params: { id, platform }, body: { expectedRevision, draft },
    });
    const render = (target = jobId, info = {}) => request('GET /renders/:jobId/publications', { ...info, params: { jobId: target } });
    const draft = body => ({ body, topics: '#活动', reviewedCut: { version: 9, fingerprint: 'a12' } });
    assert.deepEqual((await get()).body, { items: [] });
    assert.equal((await get({ id: '41' }, { unit: '4294967295' })).status, 200);
    assert.equal((await get({ id: '41' }, { unit: '4294967296' })).status, 403);
    assert.equal((await get({ id: '41' }, { unit: '9007199254740993' })).status, 400);
    assert.equal((await get({ id: '42' })).status, 404);
    assert.equal((await get({}, { unit: '4294967295' })).status, 404);
    assert.equal((await get({}, { user: { id: 9, organization_id: 2 } })).status, 404);
    assert.equal((await get({ id: '45' }, { user: { id: 10, organization_id: 2 } })).status, 403);
    assert.equal((await get({}, { user: null })).status, 401);
    const legacyUser = { user: { id: 11, organization_id: 4 }, unit: 'legacy' };
    assert.equal((await get({ id: '43' }, legacyUser)).status, 200);
    assert.equal((await get({ id: '44' }, legacyUser)).status, 404);
    assert.equal((await put('wechat', 0, draft('他人稿'), { user: { id: 9, organization_id: 2 } })).status, 404);

    assert.deepEqual((await put('wechat', 3, draft('尚未创建'))).body, { error: 'VIDEO_PUBLICATION_CHANGED', item: null });
    const contenders = await Promise.all([put('wechat', 0, draft('甲')), put('wechat', 0, draft('乙'))]);
    assert.deepEqual(contenders.map(result => result.status).sort(), [200, 409]);
    const saved = contenders.find(result => result.status === 200).body.item;
    assert.equal(saved.revision, 1);
    assert.match(saved.updatedAt, /^\d{4}-\d\d-\d\dT/);
    assert.deepEqual(contenders.find(result => result.status === 409).body, { error: 'VIDEO_PUBLICATION_CHANGED', item: saved });
    assert.deepEqual((await put('wechat', 0, { topics: saved.draft.topics, reviewedCut: saved.draft.reviewedCut, body: saved.draft.body })).body.item, saved);
    const second = await put('douyin', 0, { body: '未核对', topics: '' });
    assert.equal(second.body.item.revision, 1);
    await put('xiaohongshu', 0, { ...draft('另一个剪辑'), reviewedCut: { version: 8, fingerprint: 'bad' } });
    await pool.query("INSERT INTO video_publications (project_id,platform,revision,draft_json) VALUES (9007199254740992,'douyin',1,?)",
      [JSON.stringify(draft('相邻工程'))]);
    assert.deepEqual((await get()).body.items.map(item => item.platform), ['douyin', 'wechat', 'xiaohongshu']);

    const snapshot = (jobId, fingerprint = 'a12', revisions = { wechat: 1 }) => withTransaction(pool,
      connection => snapshotPublications(connection, { projectId: id, jobId, fingerprint, revisions }));
    await assert.rejects(snapshot('55'), { code: 'VIDEO_PUBLICATION_CHANGED' }, 'a job from another project cannot bind this publication');
    await assert.rejects(snapshot('57', 'ff'), { code: 'VIDEO_PUBLICATION_CHANGED' }, 'no publication was reviewed against this cut');
    assert.equal(await snapshot(jobId), 1);
    assert.equal((await render()).status, 404);
    assert.deepEqual((await render('51')).body, { items: [] });
    assert.equal((await render('52')).status, 404);
    assert.equal((await render('53')).status, 404);
    assert.equal((await render('54')).status, 404);
    const updated = await put('wechat', 1, draft('新版'));
    assert.equal(updated.body.item.revision, 2);
    assert.equal((await put('wechat', 1, draft('新版'))).body.item.revision, 2);
    await pool.query("UPDATE video_render_jobs SET status='completed', output_path='new/export.mp4' WHERE id=CAST(? AS UNSIGNED)", [jobId]);
    assert.equal((await render()).status, 404);
    await pool.query('UPDATE video_render_jobs SET output_path=? WHERE id=CAST(? AS UNSIGNED)',
      [`uploads/video-editor/renders/2/7/${id}/${jobId}.mp4`, jobId]);
    assert.deepEqual((await render()).body, { items: [saved] });
    assert.equal((await put('douyin', 1, draft('已核对抖音文案'))).status, 200);
    assert.equal((await put('xiaohongshu', 1, draft('已核对小红书文案'))).status, 200);
    assert.equal(await snapshot('56', 'a12', { wechat: 2, douyin: 2, xiaohongshu: 2 }), 3);

    assert.equal((await render(jobId, { unit: '4294967295' })).status, 404);
    assert.equal((await render(jobId, { user: { id: 9, organization_id: 2 } })).status, 404);
    const [[project]] = await pool.query('SELECT version FROM video_projects WHERE id=CAST(? AS UNSIGNED)', [id]);
    assert.equal(project.version, 9);
    await pool.query('UPDATE organization_unit_memberships SET removed_at=NOW() WHERE unit_id=8 AND user_id=7');
    assert.equal((await get()).status, 403);
    assert.equal((await render()).status, 403);
    await pool.query('DELETE FROM video_projects WHERE id=CAST(? AS UNSIGNED)', [id]);
    const [[remaining]] = await pool.query('SELECT COUNT(*) AS n FROM video_publications WHERE project_id=CAST(? AS UNSIGNED)', [id]);
    assert.equal(remaining.n, 0);
  });
