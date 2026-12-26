const assert = require('node:assert/strict');
const babel = require('@babel/core');
const path = require('node:path');
function load(file) {
  const code = babel.transformFileSync(path.join(__dirname, '../src', file), { presets: [require.resolve('@babel/preset-env')] }).code;
  const mod = { exports: {} };
  new Function('module', 'exports', code)(mod, mod.exports);
  return mod.exports;
}
const data = new Map();
global.localStorage = { getItem: key => data.get(key) || null, setItem: (key, value) => data.set(key, value) };
global.window = new EventTarget();
const style = load('services/folderStyleStore.js');
assert.equal(style.readFolderStyle(1), 'glass');
style.writeFolderStyle(1, 'classic');
assert.equal(style.readFolderStyle(1), 'classic');
assert.equal(load('services/folderStyleStore.js').readFolderStyle(1), 'classic', 'remount must restore choice');
assert.equal(style.readFolderStyle(2), 'glass', 'account choices stay isolated');
style.writeFolderStyle(2, 'invalid');
assert.equal(style.readFolderStyle(2), 'glass');
assert.equal(style.writeFolderStyle(null, 'classic'), false);
global.localStorage.setItem = () => { throw Error('quota'); };
style.writeFolderStyle(1, 'glass');
assert.equal(style.readFolderStyle(1), 'glass', 'failed writes should still keep session choice');
const tree = load('folders/folderTree.js');
const groups = Array.from({ length: 5 }, (_, i) => ({ id: String(i), name: String(i), parentId: i ? String(i - 1) : null }));
groups.push({ id: 'other', name: 'Other' });
const incoming = [
  { id: 1, folderId: 'other', mode: 'read' }, { id: 2, mode: 'collaborate' },
  { id: 3, mode: 'read' }, { id: 4, mode: 'read' }, { id: 5, mode: 'copy', copyFolderId: 'other' },
];
const locations = { 2: '1', 3: null, 4: 'deleted' };
const shares = tree.workspaceShares(incoming, groups, locations);
assert.deepEqual(shares.byParent.get(null), [incoming[0], incoming[3]], 'New and orphaned shortcuts go to root');
assert.deepEqual(shares.byParent.get('1'), [incoming[1]], 'Only the chosen parent lists a nested share');
assert.equal(shares.placements.get(1), null, 'Source IDs are not local destinations');
assert.equal(shares.placements.has(3), false, 'An explicitly removed shortcut stays off the tree');
assert.equal(shares.copies.get(5), groups[5], 'An existing copy is represented by its own folder');
assert.equal(shares.placements.has(5), false);
assert.equal(tree.workspaceShares([], groups, locations).byParent.size, 0, 'Preferences cannot restore revoked shares');
assert.equal(tree.folderPath(groups[4], groups).length, 5);
assert.match(tree.folderMoveIssue('0', '4', groups), /子文件夹/);
assert.match(tree.folderMoveIssue('0', '0', groups), /自身/);
assert.match(tree.folderMoveIssue('other', '4', groups), /5 级/);
assert.match(tree.folderMoveIssue('0', 'other', groups), /5 级/);
assert.equal(tree.folderMoveIssue('3', 'other', groups), '');
assert.equal(tree.folderMoveIssue('1', null, groups), '');
const albums = [{ id: 1, groups: ['0'] }, { id: 2, groups: ['1'] }, { id: 3, groups: ['other'] }];
assert.equal(tree.groupAlbums(groups[0], albums, groups).length, 2);
assert.deepEqual(tree.folderPreviewItems(groups[0], albums, groups).map(entry => [entry.kind, entry.item.id]), [['folder', '1'], ['album', 1]]);
const smart = { id: 'term', kind: 'smart', rule: { year: '2026', group: '1', text: '活动' } };
const nestedSmart = { ...smart, parentId: '0' };
const manual = { id: '1', parentId: '0' }, root = { id: '0' };
const folders = [root, manual, nestedSmart];
const matching = { id: 4, name: '新生活动', year: '2026', groups: ['0', '1'] };
const outside = { id: 5, name: '校友活动', year: '2025', groups: ['1'] };
const sharedOnly = { id: 6, name: '待归档活动', year: '2026', groups: [], isShared: true };
const inputs = [outside, sharedOnly, matching];
assert.deepEqual(tree.groupsWithAlbumIds(folders, inputs).map(folder => folder.projectIds), [[4], [5,4], []]);
assert.deepEqual(tree.groupAlbums(nestedSmart, inputs, folders), [matching], 'Rule-based folder count must match its contents');
assert.deepEqual(tree.folderPreviewItems(nestedSmart, inputs, folders).map(entry => entry.item), [matching]);
assert.deepEqual(tree.groupAlbums(root, inputs, folders), [outside, matching], 'An album in two descendants counts once, in display order');
assert.equal(tree.folderPreviewItems(root, inputs, folders).find(entry => entry.item === nestedSmart).albumCount, 1);
assert.deepEqual(tree.directFolderAlbums({ ...smart, rule: { year: '2026' } }, inputs), [matching]);
assert.deepEqual(tree.directFolderAlbums({ ...smart, rule: { year: '2025' } }, inputs), [outside]);
assert.deepEqual(tree.directFolderAlbums(smart, [...inputs, {...matching, id: 7}]).map(item => item.id), [4, 7]);
assert.deepEqual(tree.folderPath(manual, [{...root, name:'已改名'}, manual]).map(item => item.name), ['已改名', undefined]);
for (const folder of folders) {
  assert.equal(tree.folderAlbumCount(folder, inputs, folders), tree.groupAlbums(folder, inputs, folders).length);
}
assert.equal(tree.folderAlbumCount(root, [...inputs, { id: 9, groups: ['0', '1', '1', 'missing'] }], folders), 3);
assert.equal(tree.folderAlbumCount(manual, inputs, [root, { ...manual, parentId: null }, nestedSmart]), 2);
assert.equal(tree.folderAlbumCount(root, inputs, [root, { ...manual, parentId: null }, nestedSmart]), 1);

const parents = Array.from({ length: 300 }, (_, i) => ({ id: 'parent-' + i }));
const descendants = [...parents, ...parents.map(folder => ({ id: 'child-' + folder.id, parentId: folder.id }))];
let membershipReads = 0;
const catalog = Array.from({ length: 4000 }, (_, i) => ({ id: i, get groups() {
  membershipReads++;
  return ['child-' + parents[i % parents.length].id];
} }));
const countAll = () => parents.reduce((total, folder) => total + tree.folderAlbumCount(folder, catalog, descendants), 0);
assert.equal(countAll(), 4000);
assert.equal(membershipReads, 4000, 'Cold directory visits each album once');
membershipReads = 0;
assert.equal(countAll(), 4000);
assert.equal(membershipReads, 0, 'Reopening a directory with the same catalog reuses the counts');
console.log('PASS: account style persistence, folder depth, cycles, direct previews and smart folders');
