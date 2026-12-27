const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const babel = require('@babel/core');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const desktop = read('src/AlbumDesktop.jsx');
const prototype = read('src/prototypes/AlbumCollectionsPrototype.jsx');

test('reordering visible cards preserves current names, hidden slots and concurrent removals', () => {
  const source = babel.transformFileSync(path.join(root, 'src/folders/useAlbumSortLayout.js'), {
    presets: [require.resolve('@babel/preset-env')],
  }).code;
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', source)(require, mod, mod.exports);
  const current = [{ id: 2, name: '已改名' }, { id: 8, name: '隐藏' }, { id: 3, name: '活动' }, { id: 9, name: '刚刚新增' }];
  const staleOrder = [{ id: 3 }, { id: 1, name: '刚刚移除' }, { id: 2, name: '旧名' }];
  assert.deepEqual(mod.exports.replaceOrderedItems(current, staleOrder), [current[2], current[1], current[0], current[3]]);
});

test('retired organization suggestions have no UI, state, algorithm or styles', () => {
  for (const source of [desktop, prototype]) {
    assert.doesNotMatch(source, /整理建议|查看建议|确认归类|suggestCollections|DEMO_SUGGESTIONS|suggestionPanel|\b(?:suggestions|accepted|dismissed|review|setReview|setAccepted|setDismissed)\b/);
    babel.transformSync(source, { presets: [require.resolve('@babel/preset-react')] });
  }
  assert.match(prototype, /const confirmDrop/);
  assert.match(prototype, /const organize/);
  assert.match(desktop, /const confirmAlbumMove/);
  assert.doesNotMatch(desktop, /整理到文件夹/);
  const layouts = ['src/AlbumDesktop.css', 'src/prototypes/albumCollectionsSidebar.css'].map(read);
  const shared = read('src/folders/albumLayout.css');
  for (const css of [...layouts, shared]) assert.doesNotMatch(css, /acp-suggestion|acp-review-actions/);
  for (const css of layouts) assert.match(css, /@import .*folders\/albumLayout\.css/);
  assert.match(read('src/folders/directory.css'), /acp-sidebar-directory/);
});

test('activity sorting is stable, non-mutating, and keeps absent or invalid dates last in both directions', () => {
  const ast = babel.parseSync(desktop, { parserOpts: { plugins: ['jsx'] } });
  const functions = ast.program.body.filter(node => node.type === 'FunctionDeclaration' && ['eventTime', 'sortByEventTime'].includes(node.id.name));
  const code = babel.transformFromAstSync({ ...ast, program: { ...ast.program, body: functions } }, null).code;
  const { sortByEventTime, eventTime } = new Function(`${code}; return { sortByEventTime, eventTime };`)();
  const albums = [
    { id: 'empty', eventDate: '', createdAt: '2099-01-01' },
    { id: 'new', eventDate: '2026-10-10' },
    { id: 'old', eventDate: '2025-01-01' },
    { id: 'tie', eventDate: '2026-10-10' },
    { id: 'invalid', eventDate: 'not-a-date' },
    { id: 'null', eventDate: null },
    { id: 'missing' },
    { id: 'epoch', eventDate: '1970-01-01' },
  ];
  const before = structuredClone(albums);
  const ids = rows => rows.map(row => row.id);
  assert.deepEqual(ids(sortByEventTime(albums, 'desc')), ['new', 'tie', 'old', 'epoch', 'empty', 'invalid', 'null', 'missing']);
  assert.deepEqual(ids(sortByEventTime(albums, 'asc')), ['epoch', 'old', 'new', 'tie', 'empty', 'invalid', 'null', 'missing']);
  assert.equal(sortByEventTime(albums, 'default'), albums);
  assert.deepEqual(albums, before);
  assert.equal(eventTime(albums[0]), null, 'activity sorting must not silently fall back to creation dates');
  assert.equal(eventTime(albums.at(-1)), 0);
  assert.deepEqual(sortByEventTime([], 'asc'), []);
});

test('legacy suggestion preferences are ignored without mount writes; normal preferences and membership still save', async () => {
  const source = babel.transformFileSync(path.join(root, 'src/services/albumDesktopService.js'), {
    presets: [require.resolve('@babel/preset-env')],
  }).code;
  const initial = { groups: [{ id: 'folder', projectIds: [1] }], preferences: {
    pins: [], recentItems: [{ id: 1, visitedAt: 1 }], colors: { folder: '#abcdef' }, dismissed: [1],
  }, workspaceRevision: 1, userRevision: 1, scope: { userId: 7, unitId: 1 } };
  const calls = [], errors = [], mod = { exports: {} };
  const mockRequest = async (url, options) => {
    if (url === '/api/album-desktop') return { ...structuredClone(initial),
      groups:[{id:'folder',projectIds:['1',1,'01',true,[2],'2.0','3e1',-1]}] };
    calls.push(options.data);
    return { workspaceRevision: 2, userRevision: 2 };
  };
  new Function('require', 'module', 'exports', source)(id => {
    if (id === './request') return { request: mockRequest };
    if (id === '../utils/workspaceHeaders.mjs') return require('../src/utils/workspaceHeaders.mjs');
    return require('../src/utils/recordId.js');
  }, mod, mod.exports);
  const clean = { pins: [], recentItems: [{ id: 1, visitedAt: 1 }], colors: { folder: '#abcdef' },
    sharedFolderLocations: {}, sharedRootAlbums: [], sharedRootFolders: [] };
  const loaded = await mod.exports.loadAlbumDesktop();
  assert.deepEqual(loaded.preferences, clean);
  assert.deepEqual(loaded.groups, initial.groups, 'Legacy strings normalize without promoting malformed values to album IDs');
  const saver = mod.exports.createDesktopSaver(initial, error => errors.push(error));
  await saver.save({ groups: initial.groups, preferences: clean });
  assert.deepEqual(calls, [], 'ignoring a retired field must not cause a save');
  await saver.save({ groups: initial.groups, preferences: { ...initial.preferences, dismissed: [2] } });
  assert.deepEqual(calls, [], 'retired-field-only changes must not cause a save');
  await saver.save({ groups: initial.groups, preferences: { ...initial.preferences, pins: ['album:1'] } });
  assert.deepEqual(calls[0].preferences, { ...clean, pins: ['album:1'] });
  assert.equal(calls[0].groups, undefined);
  assert.equal(calls[0].sharedReferencesVersion, 1);
  const moved = [{ id: 'folder', projectIds: [] }];
  await saver.save({ groups: moved, preferences: { ...clean, pins: ['album:1'] } });
  assert.deepEqual(calls[1].groups, moved);
  assert.equal(calls[1].preferences, undefined);
  assert.deepEqual(errors, []);
  assert.deepEqual(initial.preferences.dismissed, [1], 'source data must remain untouched');
});

test('deleting selected folders lifts descendants to the nearest surviving parent without mutating membership', () => {
  const ast = babel.parseSync(desktop, { parserOpts: { plugins: ['jsx'] } });
  const body = ast.program.body.filter(node => node.type === 'FunctionDeclaration' && node.id.name === 'removeDesktopFolders');
  const code = babel.transformFromAstSync({ ...ast, program: { ...ast.program, body } }, null).code;
  const removeDesktopFolders = new Function(`${code}; return removeDesktopFolders;`)();
  const groups = [{ id: 'a', parentId: null, projectIds: [1] }, { id: 'b', parentId: 'a', projectIds: [2] },
    { id: 'c', parentId: 'b', projectIds: [3] }, { id: 'd', parentId: 'c', projectIds: [4] }];
  const before = structuredClone(groups);
  assert.deepEqual(removeDesktopFolders(groups, ['a', 'b']).map(group => [group.id, group.parentId, group.projectIds]), [['c', null, [3]], ['d', 'c', [4]]]);
  assert.deepEqual(removeDesktopFolders(groups, ['b', 'c']).map(group => [group.id, group.parentId, group.projectIds]), [['a', null, [1]], ['d', 'a', [4]]]);
  assert.deepEqual(groups, before);
});

test('repeated creation notifications update one album without closing or resetting the upload form', () => {
  let callback;
  babel.transformSync(desktop, { parserOpts: { plugins: ['jsx'] }, plugins: [() => ({ visitor: {
    JSXOpeningElement(nodePath) {
      if (nodePath.node.name.name !== 'CreateAlbumModal') return;
      callback = nodePath.node.attributes.find(attribute => attribute.name?.name === 'onCreated').value.expression;
    },
  } })] });
  assert.ok(callback);
  const code = babel.transformFromAstSync({ type: 'File', program: { type: 'Program', sourceType: 'script',
    body: [{ type: 'ExpressionStatement', expression: callback }] } }).code;
  let albums = [{ id: 102, name: 'Nested Album', count: 0, groups: ['root'] }];
  // Only metadata updates are exposed; a close/reset/navigation side effect fails here.
  const albumRead = { current: { generation: 2 } };
  const onCreated = new Function('setAlbums', 'resolveAssetUrl', 'albumRead',
    `return (${code.replace(/;\s*$/, '')});`)(update => { albums = update(albums); }, value => value, albumRead);
  const created = { id: 102, name: 'Nested Album', photoCount: 1, coverThumbUrl: '/fixture.png' };
  onCreated(created); onCreated(created);
  assert.deepEqual(albums, [{ id: 102, name: 'Nested Album', count: 1, groups: ['root'], image: '/fixture.png', uploadReadGeneration: 2 }]);
});
