const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const rows = [];
let nextId = 0;
const mock = (name, exports) => {
  const id = require.resolve(name); require.cache[id] = { id, filename: id, loaded: true, exports };
};
const fixtureDb = { beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {}, query: async (sql, params) => {
  if (sql.includes('FROM users') && sql.includes('FOR UPDATE')) return [[{ id: params[0] }]];
  const owned = () => rows.filter(row => row.id === params[0] && row.user_id === params[1] && row.unit_id === params[2]);
  if (sql.includes('SELECT COUNT(*)')) return [[{ cnt: rows.filter(row => row.user_id === params[0] && row.unit_id === params[1]).length }]];
  if (sql.includes('INSERT INTO wechat_compositions')) {
    const [user_id, org_id, unit_id, name, title, digest, doc, block_config, theme_key, block_count, image_count, draft_kind, source_document, preview_meta, is_backup] = params;
    rows.push({ id: ++nextId, user_id, org_id, unit_id, name, title, digest, doc, block_config, theme_key, block_count, image_count, draft_kind, source_document, preview_meta, is_backup, edit_revision: 1,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString() }); return [{ insertId: nextId }];
  }
  if (sql.includes('SELECT id, name, title, draft_kind')) return [rows.filter(row => row.user_id === params[0] && row.unit_id === params[1])];
  if (sql.includes('SELECT *') || sql.includes('SELECT id, draft_kind') || sql.startsWith('SELECT id FROM')) return [owned()];
  if (sql.startsWith('SELECT id, name,')) return [rows.filter(row => row.id === params[0])];
  if (sql.startsWith('UPDATE wechat_compositions SET')) {
    const fields = sql.slice(sql.indexOf(' SET ') + 5, sql.indexOf('WHERE ')).split(', ').filter(field => field.endsWith('= ?')).map(field => field.split(' = ')[0]);
    const [id, user, unit, expected] = params.slice(fields.length);
    const row = rows.find(item => item.id === id && item.user_id === user && item.unit_id === unit);
    if (!row || (expected !== undefined && expected !== row.edit_revision)) return [{ affectedRows: 0 }];
    fields.forEach((field, index) => { row[field] = params[index]; });
    row.edit_revision++;
    return [{ affectedRows: 1 }];
  }
  if (sql.startsWith('DELETE FROM')) { const index = rows.findIndex(row => row.id === params[0] && row.user_id === params[1]); rows.splice(index, 1); return [{ affectedRows: 1 }]; }
  throw Error(`Unexpected query: ${sql}`);
} };
mock('../db', { pool: { ...fixtureDb, getConnection: async () => fixtureDb } });
mock('../lib/permissions', { requirePermission: () => (req, res, next) => req.get('x-role') === 'viewer' ? res.sendStatus(403) : next() });
mock('../lib/workspace_access', { ...require('../lib/workspace_access'), resolveWorkspace: async req => ({ enabled: true, unitId: Number(req.get('x-space') || 1) }), sendWorkspaceError: () => false });
mock('../lib/cos_storage', { isConfigured: () => false });
mock('../lib/ai_job_worker', { enqueueJob: async () => {} });
mock('../lib/ai_quota', { checkAndReserveQuota: async () => {} });
const router = require('../routes/wechat_compositions');

async function startDraftServer() {
  const app = express(); app.use(express.json({ limit: '1mb' }));
  app.use((req, _res, next) => { req.user = { id: Number(req.get('x-user') || 7), organization_id: 2 }; next(); });
  app.use('/api/wechat-compositions', router);
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/wechat-compositions`;
  const call = (method, path, body, headers = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { server, base, call };
}

test('content and styled backups retain independent snapshots, preserve old layout archives and enforce ownership', async () => {
  const { server, call } = await startDraftServer();
  const doc = [{ uid: 'p1', kind: 'para', html: '内容稿原文' }];
  const source = { title: '活动原文', markdown: '内容稿原文\n\n![图注](/image.jpg)', photos: [{ id: 1 }] };
  try {
    assert.equal((await call('POST', '', { draftKind: 'content', doc })).status, 400);
    assert.equal((await call('POST', '', { draftKind: 'other', doc })).status, 400);
    assert.equal((await call('POST', '', { draftKind: 'content', doc, sourceDocument: source }, { 'x-role': 'viewer' })).status, 403);
    const content = await call('POST', '', { draftKind: 'content', name: '内容备份', title: source.title, doc, sourceDocument: source });
    assert.equal(content.status, 201); const contentId = (await content.json()).id;
    const styledDoc = [{ ...doc[0], blockId: 'builtin-body-plain' }];
    const layout = await call('POST', '', { name: '旧式排版存档', title: '不同的排版标题', doc: styledDoc, blockConfig: { accent: '#277a70' } });
    assert.equal(layout.status, 201); const layoutId = (await layout.json()).id;
    const list = await (await call('GET', '')).json();
    assert.deepEqual(list.items.map(item => item.draftKind), ['content', 'layout']);
    assert.deepEqual(list.items.map(item => item.isBackup), [true, null]);
    for (const isBackup of [true, false]) {
      const response = await call('POST', '', { doc, name: '同名 · 排版稿 · 2026/12/3', isBackup });
      assert.equal(response.status, 201);
      const { id } = await response.json();
      assert.equal((await (await call('GET', '/' + id)).json()).isBackup, isBackup);
    }
    assert.equal((await call('POST', '', { doc, isBackup: 'false' })).status, 400);
    assert.equal((await call('POST', '', { doc, draftKind: 'content', sourceDocument: source, isBackup: false })).status, 400);
    assert.equal(list.items.some(item => 'sourceDocument' in item || 'doc' in item), false, 'list remains lightweight');
    assert.deepEqual((await (await call('GET', '/' + contentId)).json()).sourceDocument, source);
    assert.deepEqual((await (await call('GET', '/' + layoutId)).json()).doc, styledDoc);
    assert.equal((await call('PUT', '/' + contentId, { draftKind: 'layout' })).status, 400);
    assert.equal((await call('PUT', '/' + contentId, { sourceDocument: null })).status, 400);
    assert.equal((await call('PUT', '/' + layoutId, { sourceDocument: source })).status, 200);
    assert.equal((await (await call('GET', '/' + contentId)).json()).title, source.title, 'styled changes do not affect content');
    const before = await (await call('GET', '/' + layoutId)).json();
    const meta = { wxName: '校园融媒体', author: '编辑组', coverBig: '/api/image/cover.jpg' };
    const published = await call('PUT', '/' + layoutId, { expectedRevision: before.revision, meta });
    assert.equal(published.status, 200);
    assert.equal((await published.json()).revision, before.revision + 1);
    const stale = await call('PUT', '/' + layoutId, { expectedRevision: before.revision, title: '旧标签页的内容' });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error, 'ARCHIVE_CHANGED');
    assert.deepEqual((await (await call('GET', '/' + layoutId)).json()).meta, meta);
    assert.equal((await call('PUT', '/' + layoutId, { expectedRevision: '1' })).status, 400);
    assert.equal((await call('PUT', '/' + layoutId, { meta: { author: [] } })).status, 400);
    for (const headers of [{ 'x-user': '8' }, { 'x-space': '3' }]) {
      for (const [method, body] of [['GET', undefined], ['PUT', { name: 'hijack' }], ['DELETE', undefined]]) {
        assert.equal((await call(method, '/' + contentId, body, headers)).status, 404);
      }
      assert.deepEqual((await (await call('GET', '', undefined, headers)).json()).items, []);
    }
    assert.equal((await call('DELETE', '/' + contentId)).status, 200);
    assert.equal((await (await call('GET', '/' + layoutId)).json()).title, '不同的排版标题', 'deleting one backup leaves the other draft type alone');
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('layout-only style snapshots can be saved and refreshed without weakening content backup guards', async () => {
  const { server, call } = await startDraftServer();
  const doc = Array.from({ length: 300 }, (_, index) => ({
    uid: `block-${index}`, kind: 'para', html: `合成段落 ${index}`,
  }));
  const style = { id: 'db-42', type: 'h2', name: '样式快照', htmlTemplate: '<h2>{{content}}</h2>' };
  doc[0] = { uid: 'block-0', kind: 'styled', type: 'h2', blockId: style.id, content: '合成标题' };
  const sourceDocument = { styleBlocks: { [style.id]: style } };
  try {
    const create = await call('POST', '', { title: '合成稿', doc, sourceDocument });
    assert.equal(create.status, 201);
    const { id, revision } = await create.json();
    const path = '/' + id;
    const loaded = () => call('GET', path).then(response => response.json());
    assert.deepEqual((await loaded()).sourceDocument, sourceDocument);
    const tooLarge = await call('PUT', path, { expectedRevision: revision, sourceDocument: {
      styleBlocks: { [style.id]: { ...style, htmlTemplate: 'x'.repeat(400001) } },
    } });
    assert.equal(tooLarge.status, 400);
    assert.match((await tooLarge.json()).message, /排版稿.*过大/);
    assert.equal((await loaded()).revision, revision);
    const updatedSource = { ...sourceDocument, styleTracking: true };
    const update = await call('PUT', path, { expectedRevision: revision, sourceDocument: updatedSource,
      doc: [...doc, { uid: 'last', kind: 'para', html: '随后编辑的结语' }] });
    assert.equal(update.status, 200);
    const refreshed = await loaded();
    assert.equal(refreshed.revision, revision + 1);
    assert.equal(refreshed.doc.length, 301);
    assert.equal(refreshed.doc[0].blockId, style.id);
    assert.deepEqual(refreshed.sourceDocument, updatedSource);
    const withTemplateMarkup = await call('PUT', path, { sourceDocument: { styleBlocks: {
      [style.id]: { ...style, htmlTemplate: '<style>p { color: red; }</style>' + style.htmlTemplate },
    } } });
    assert.equal(withTemplateMarkup.status, 200);
    assert.deepEqual((await loaded()).sourceDocument, sourceDocument);
    const incomplete = await call('POST', '', { doc, draftKind: 'content', sourceDocument });
    assert.equal(incomplete.status, 400);
    assert.match((await incomplete.json()).message, /内容底稿不完整/);
    assert.equal((await call('PUT', path, { sourceDocument: { styleBlocks: [] } })).status, 400);
    assert.equal((await call('GET', path, undefined, { 'x-space': '2' })).status, 404);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('layout cover photo IDs stay with their slots through saves, replacement, clearing and restore', async () => {
  const { server, call } = await startDraftServer();
  const coverBig = '/api/image/cover.jpg#position=center&mamage-photo=71';
  const coverSmall = 'data:image/png;base64,AA==';
  const doc = [{ uid: 'p1', kind: 'para', html: '合成正文' }];
  const legacy = { coverBig, wxName: '校园融媒体' };
  const both = { coverBig, coverBigPhotoId: '71', coverSmall, coverSmallPhotoId: '9007199254740991', author: '编辑' };
  try {
    const create = await call('POST', '', { doc, meta: { ...both, coverBigPhotoId: '0071', projectId: '11', photoId: '12' } });
    assert.equal(create.status, 201);
    const { id } = await create.json();
    const path = '/' + id;
    const read = () => call('GET', path).then(response => response.json());
    const expectMeta = async (input, expected) => {
      const saved = await call('PUT', path, { meta: input });
      assert.equal(saved.status, 200);
      assert.deepEqual((await read()).meta, expected);
    };

    const initial = await read();
    assert.deepEqual(initial.meta, both);
    assert.equal((await call('PUT', path, { title: '新标题' })).status, 200);
    assert.deepEqual((await read()).meta, both);
    const revision = (await read()).revision;

    for (const id of ['0', '-9', '7.1', ' 71', '7e1', '0x47', '9007199254740992', 71, ['71']]) {
      assert.equal((await call('PUT', path, { meta: { coverSmall, coverSmallPhotoId: id } })).status, 400);
    }
    for (const conflicting of [
      { ...both, coverBigPhotoId: '72' },
      { ...both, coverSmall: 'https://example.invalid/small.png#mamage-photo=82', coverSmallPhotoId: '83' },
      { ...both, coverBig: '/api/image/cover.jpg#mamage-photo=71&mamage-photo=72' },
      { ...both, coverBig: '/api/image/cover.jpg#mamage-photo=invalid' },
    ]) {
      const rejected = await call('PUT', path, { meta: conflicting });
      assert.equal(rejected.status, 400);
      assert.match((await rejected.json()).message, /照片编号.*不一致/);
    }
    const invalidCreate = await call('POST', '', { doc, meta: { ...both, coverBigPhotoId: '72' } });
    assert.equal(invalidCreate.status, 400);
    assert.deepEqual((await read()).meta, both);
    assert.equal((await read()).revision, revision);
    for (const headers of [{ 'x-role': 'viewer' }, { 'x-user': '8' }, { 'x-space': '3' }]) {
      const status = headers['x-role'] ? 403 : 404;
      assert.equal((await call('GET', path, undefined, headers)).status, status);
      assert.equal((await call('PUT', path, { meta: both }, headers)).status, status);
    }

    await expectMeta({ coverBig: '', coverBigPhotoId: ['invalid'], coverSmallPhotoId: '25', author: '编辑', metadata: both },
      { author: '编辑' });
    await expectMeta({ coverBig: '/replacement.jpg', coverBigPhotoId: '84', coverSmall, coverSmallPhotoId: '85' },
      { coverBig: '/replacement.jpg', coverBigPhotoId: '84', coverSmall, coverSmallPhotoId: '85' });
    await expectMeta(legacy, legacy);
    await expectMeta(both, both);
    await expectMeta(null, null);

    const content = await call('POST', '', { draftKind: 'content', doc,
      sourceDocument: { title: '内容稿', markdown: '合成正文' }, meta: both });
    assert.equal(content.status, 201);
    const contentPath = '/' + (await content.json()).id;
    const contentDetail = await (await call('GET', contentPath)).json();
    assert.deepEqual(contentDetail.meta, { coverBig, coverSmall, author: '编辑' });
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('leaving a template fill closes the upstream model response', async () => {
  const { once } = require('node:events');
  const model = require('node:http').createServer();
  model.listen(0,'127.0.0.1');
  await once(model,'listening');
  process.env.AI_TEXT_BASE_URL = 'http://127.0.0.1:' + model.address().port + '/v1';
  process.env.AI_TEXT_API_KEY = 'test-only';
  const { server, base } = await startDraftServer();
  const controller = new AbortController();
  let modelResponse;
  try {
    const started = once(model,'request',{signal:AbortSignal.timeout(4000)});
    const pending = fetch(base + '/ai-fill', {method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({slots:[{key:'活动名称'}],brief:'离开当前稿件'}), signal:controller.signal}).catch(error => error);
    const [request, response] = await started;
    modelResponse = response;
    request.resume();
    const closed = once(response,'close',{signal:AbortSignal.timeout(1200)});
    controller.abort();
    assert.equal((await pending).name,'AbortError');
    await closed;
  } finally {
    controller.abort();
    if (modelResponse && !modelResponse.destroyed) modelResponse.end(JSON.stringify({choices:[{message:{content:'{"values":["取消"]}'}}]}));
    server.closeAllConnections();
    model.closeAllConnections();
    await Promise.all([new Promise(done => server.close(done)), new Promise(done => model.close(done))]);
  }
});
