const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');
const { test } = require('node:test');

// Resolve the editor's extensionless imports in Node without building the app.
const hooks = registerHooks({
  resolve(name, context, next) {
    const local = /^\.\/\w+$/.test(name) || name === '../services/sessionToken';
    return next(local && context.parentURL?.includes('/src/utils/') ? name + '.js' : name, context);
  },
});
const historyPhotos = require('../src/utils/newsHistoryPhotos.js');
const { recordArticlePhotoReplacement } = require('../src/utils/newsArticlePlacement.js');
const { normalizeManuscriptHandoff } = require('../src/utils/manuscriptHandoff.js');
const { rebindHistoryMarkdown: rebind } = historyPhotos;
const writerState = require('../src/utils/newsWriterState.js');
const { socialNote, editSocialNote } = require('../src/utils/socialNote.js');
const { packNewsDraft, unpackNewsDraft } = require('../src/utils/newsDraftCodec.js');
const media = require('../src/utils/photoMedia.js');
const selection = require('../src/utils/newsPhotoSelection.js');
hooks.deregister();

const previous = [
  { id: 7, url: '/api/image/a(1).jpg?ma=old', thumbUrl: '/thumb/7.jpg' },
  { id: 8, url: '/api/image/b.jpg?ma=old' },
];
const checked = [{ id: 7, url: '/api/image/new(2).jpg?ma=fresh&v=1' }];
const fresh = '/api/image/new%282%29.jpg?ma=fresh&v=1';

test('refreshes only real images, preserving links, examples, captions and original line endings', () => {
  const image = '![作者\\]题注](/thumb/7.jpg "标题")';
  const lines = ['首段  ', '', '~~~md', image, '~~~', '', '    ' + image, '', '`' + image + '`',
    '\\' + image, '[原文](/thumb/7.jpg)', '![外部](https://example.org/a.jpg#mamage-photo=7)', '',
    '> [![会场](/thumb/7.jpg "标题")](/thumb/7.jpg)', '', '- ![列图](</api/image/a%281%29.jpg?ma=old> "保留")',
    '', '| 图 |', '| --- |', '| ![作者题注](/api/image/b.jpg?ma=old) |', '', image, '',
    '[' + image + '](/thumb/7.jpg)', '', '尾段\n'];
  const expected = lines.slice();
  expected[13] = '> [![会场](' + fresh + ' "标题")](/thumb/7.jpg)';
  expected[15] = '- ![列图](<' + fresh + '> "保留")';
  expected[19] = '| ![作者题注](PHOTO:8) |';
  expected[21] = '![作者\\]题注](' + fresh + ' "标题")';
  assert.equal(rebind(lines.join('\r\n'), previous, checked), expected.join('\r\n'));
});

test('handles repeated placements and placeholders without cascading through a second old URL', () => {
  const before = [{ id: 1, url: '/a' }, { id: 2, url: '/b' }];
  const after = [{ id: 2, url: '/c' }, { id: 1, url: '/b' }];
  assert.equal(rebind('![甲](/a) ![乙](/b) ![丙](PHOTO:1) [链接](PHOTO:2)', before, after),
    '![甲](/b) ![乙](/c) ![丙](/b) [链接](PHOTO:2)');
  assert.equal(rebind('![甲](/a) ![乙](/a)', before, []), '![甲](PHOTO:1) ![乙](PHOTO:1)');
});

test('recognizes the same signed gallery rendition without trusting a foreign fragment', t => {
  global.window = { location: { origin: 'https://campus.test' } };
  t.after(() => { delete global.window; });
  const unrelated = '![裁切图](/api/image/crop.jpg?ma=old#mamage-photo=7)';
  const query = '![另一版本](/api/image/a(1).jpg?ma=old&mamage-photo=7)';
  assert.equal(rebind(query, previous, checked), query);
  const source = '![旧签名](/api/image/a(1).jpg?ma=other#mamage-photo=7)\n\n' + unrelated;
  assert.equal(rebind(source, previous, checked), '![旧签名](' + fresh + ')\n\n' + unrelated);
});

test('only updates an image-only reference definition, never a shared text link', () => {
  const source = '![作者题注][现场]\n\n[现场]: </thumb/7.jpg> "原题"';
  assert.equal(rebind(source, previous, checked), source.replace('/thumb/7.jpg', fresh));
  assert.equal(rebind('[查看][现场]\n\n' + source, previous, checked), null);
});

test('revocation replaces escaped destinations and matching editor placements without touching examples', () => {
  const old = [{ id: 7, url: '/gallery(1).jpg' }];
  const source = '![题注](/gallery\\(1\\).jpg) ![图](/gallery%281%29.jpg#mamage-photo=7)';
  assert.equal(rebind(source, old, []), '![题注](PHOTO:7) ![图](PHOTO:7)');
  const html = '<img src="/gallery(1).jpg">';
  assert.equal(rebind(html, old, []), null);
  assert.equal(rebind('`' + html + '`\n\n' + source, old, []), '`' + html + '`\n\n![题注](PHOTO:7) ![图](PHOTO:7)');
});

test('never guesses an ambiguous record or restores a revoked URL from an unsafe replacement', () => {
  const source = '![图](/thumb/7.jpg)';
  assert.equal(rebind(source, [...previous, { id: 9, url: '/thumb/7.jpg' }], checked), null);
  assert.equal(rebind(source, previous, [{ id: 7, url: 'javascript:alert(1)' }]), '![图](PHOTO:7)');
  assert.equal(rebind(source, previous, [{ id: 7, url: '/img) ![其他](/x' }]), null);
  assert.equal(rebind('普通正文\r\n\n', previous, []), '普通正文\r\n\n');
});

// Drive the actual undo/redo handler without a browser or a media service.
const { code } = require('@babel/core').transformFileSync(require.resolve('../src/useNewsEditHistory.js'), {
  configFile: false, babelrc: false, plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')],
});
function historyFixture(t, markdownText, { selectedPhotos = [], photos = [], history = [], rows = [], channel = 'press_release',
  draft, refs = [], workspaceId = 23 } = {}) {
  global.window = { location: { origin: 'https://campus.test' } };
  t.after(() => { delete global.window; });
  const reads = [], commits = [], warnings = [];
  let cleanup, index = 0;
  const modules = {
    react: { useRef: current => refs[index++] ??= { current }, useState: initial => [initial, () => {}],
      useLayoutEffect: effect => { cleanup = effect(); } },
    './ui': { Toast: { warning: message => warnings.push(message) } },
    './utils/newsHistoryPhotos': historyPhotos, './utils/newsWriterState': writerState,
    './utils/photoMedia': media, './utils/newsPhotoSelection': selection,
    './utils/mediaPlatforms': require('../src/utils/mediaPlatforms.js'),
    './utils/manuscriptHandoff': { restoreManuscriptCaptions: list => list },
    './services/newsStationPhotos': { readableStationPhotos(items, options) {
      reads.push({ ids: items.map(media.getPhotoId), ...options });
      return rows;
    } },
  };
  const hook = {};
  new Function('exports', 'require', code)(hook, name => modules[name] || assert.fail(name));
  const entry = { markdownText, photos: history, generatedHtml: '<img src="stale">' };
  const content = draft ?? { markdownText: '当前稿', photos, history: [entry], redoHistory: [entry] };
  const { step } = hook.default({ channel, content, selectedPhotos, workspaceId, setEditSelection() {},
    updateChannelContent: (key, patch, options) => commits.push({ ...patch(content), selection: options.selection }) });
  return { step, reads, commits, warnings, cleanup };
}

const bare = '/api/image/a.jpg?ma=old#mamage-photo=27';
test('replacement, revoked undo, redo and restored access keep the sibling source and refresh both placements', async t => {
  const original = { id: 27, url: '/api/image/a.jpg?ma=old' };
  const replacement = { id: 28, url: '/api/image/b.jpg?ma=first' };
  const sibling = { id: 29, url: '/api/image/c.jpg?ma=shared', manuscriptCaption: '简报图题' };
  const common = [original, sibling];
  const base = { manual: true, markdownText: '![现场](' + bare + ')', photos: [] };
  const next = { ...base, markdownText: '![现场](' + replacement.url + '#mamage-photo=28)' };
  const changed = recordArticlePhotoReplacement(base, next, common,
    { photoReplacement: { previousId: 27, photo: replacement } });
  assert.deepEqual(changed.selectedPhotos, [original, sibling]);
  assert.deepEqual(changed.content.photos, [replacement]);
  assert.deepEqual(base.photos, []);
  let draft = changed.content, selectedPhotos = changed.selectedPhotos;
  for (const [action, id, url] of [
    ['undo', 27, null], ['redo', 28, '/api/image/b.jpg?ma=renewed'], ['undo', 27, '/api/image/a.jpg?ma=restored'],
  ]) {
    const rows = url ? [{ id, url }] : [];
    const f = historyFixture(t, null, { draft, selectedPhotos, rows });
    await f.step(action);
    assert.deepEqual(f.reads.map(r => [r.ids, r.requireScopedProjection]), [[[id], true]]);
    assert.equal(f.commits.length, 1);
    const { selection, ...restored } = f.commits[0];
    draft = restored;
    selectedPhotos = selection ?? selectedPhotos;
    assert.deepEqual(selectedPhotos, [sibling]);
    assert.deepEqual(draft.photos, rows);
    assert.equal(draft.markdownText, '![现场](' + (url || 'PHOTO:27') + ')');
  }
});

test('revoked undo blocks handoff of a direct selection URL when the placed photo only has an ID', async t => {
  const original = { id: 7, url: '/api/image/7.jpg?ma=old' };
  const replacement = { id: 8, url: '/api/image/8.jpg?ma=new' };
  const base = { markdownText: '![校园运动会](' + original.url + ')', photos: [{ id: 7 }] };
  const next = { ...base, markdownText: '![校园运动会](' + replacement.url + '#mamage-photo=8)' };
  const changed = recordArticlePhotoReplacement(base, next, [original],
    { photoReplacement: { previousId: 7, photo: replacement } });
  assert.deepEqual(changed.content.photos, [replacement]);
  assert.deepEqual(changed.selectedPhotos, [original]);

  const f = historyFixture(t, null, { draft: changed.content, selectedPhotos: changed.selectedPhotos, rows: [] });
  await f.step('undo');
  assert.deepEqual(f.reads.map(r => [r.ids, r.requireScopedProjection]), [[[7], true]]);
  assert.equal(f.commits.length, 1);
  const { markdownText, photos, selection: selectedPhotos } = f.commits[0];
  assert.deepEqual(photos, []);
  assert.deepEqual(selectedPhotos, []);
  const handoff = normalizeManuscriptHandoff({ markdown: markdownText, photos, selectedPhotos, deliveryPhotoIds: [] });
  assert.deepEqual({ markdownText, ok: handoff.ok, code: handoff.code, photoIds: handoff.photoIds },
    { markdownText: '![校园运动会](PHOTO:7)', ok: false, code: 'PHOTO_UNAVAILABLE', photoIds: ['7'] });
});

test('revoked undo removes the placed URL when the same ID has a different selection URL', async t => {
  const placed = { id: 7, url: '/api/image/relay-finish.jpg?ma=old' };
  const source = { id: 7, url: '/api/image/relay-original.jpg?ma=current' };
  const photo = { id: 8, url: '/api/image/relay-team.jpg?ma=new' };
  const base = { markdownText: '![接力赛冲线](' + placed.url + ')', photos: [placed] };
  const next = { ...base, markdownText: '![接力赛冲线](' + photo.url + '#mamage-photo=8)' };
  const changed = recordArticlePhotoReplacement(base, next, [source],
    { photoReplacement: { previousId: 7, previousHref: placed.url, photo } });
  const f = historyFixture(t, null, { draft: changed.content, selectedPhotos: changed.selectedPhotos, rows: [] });
  await f.step('undo');
  assert.deepEqual(f.reads.map(r => [r.ids, r.requireScopedProjection]), [[[7], true]]);
  assert.equal(f.commits.length, 1);
  assert.deepEqual(f.commits[0].photos, []);
  assert.deepEqual(f.commits[0].selection, []);
  assert.equal(f.commits[0].markdownText, '![接力赛冲线](PHOTO:7)');
});

test('replacement preserves the selected photo object and handwritten caption for the same target ID', () => {
  const original = { id: 7, url: '/api/image/7.jpg?ma=old' };
  const material = { id: 8, url: '/api/image/8.jpg?ma=shared', manuscriptCaption: '校运会接力队合影' };
  const photo = { id: 8, url: '/api/image/8.jpg?ma=fresh' };
  const base = { markdownText: '![校运会](' + original.url + ')', photos: [original] };
  const next = { ...base, markdownText: '![校运会](' + photo.url + '#mamage-photo=8)' };
  const changed = recordArticlePhotoReplacement(base, next, [original, material],
    { photoReplacement: { previousId: 7, previousHref: original.url, photo } });
  assert.deepEqual(changed.content.photos, [photo]);
  assert.strictEqual(changed.selectedPhotos[1], material);
  assert.equal(changed.selectedPhotos[1].manuscriptCaption, '校运会接力队合影');
});

test('redo rechecks an unmarked image after undo revoked its only selection record', async t => {
  const photo = { id: 27, url: '/api/image/a.jpg?ma=expired' };
  const older = { markdownText: '初稿\n\n![图题](' + photo.url + ')', photos: [] };
  const placed = { id: 27, url: '/api/image/placed.jpg?ma=old' };
  const before = { manual: true, markdownText: '旧稿\n\n![图题](' + placed.url + ')', photos: [placed], history: [older] };
  const after = { manual: true, markdownText: '新稿\n\n![图题](' + photo.url + ')', photos: [], generatedHtml: '<img src="stale">' };
  const undo = historyFixture(t, null, { draft: writerState.recordNewsEdit(before, after), selectedPhotos: [photo] });
  await undo.step('undo');
  const { selection: selectedPhotos, ...draft } = undo.commits[0];
  assert.deepEqual(selectedPhotos, []);
  assert.equal(draft.markdownText, '旧稿\n\n![图题](PHOTO:27)');
  assert.strictEqual(draft.history[0], older);
  assert.equal(draft.redoHistory[0].generatedHtml, '');
  for (const rows of [[], [{ id: 27, url: '/api/image/a.jpg?ma=fresh' }]]) {
    const redo = historyFixture(t, null, { draft, selectedPhotos, rows });
    await redo.step('redo');
    assert.deepEqual(redo.reads.map(r => [r.ids, r.workspaceId, r.requireScopedProjection]), [[[27], 23, true]]);
    const { markdownText, photos } = redo.commits[0];
    assert.equal(markdownText, '新稿\n\n![图题](' + (rows[0]?.url || 'PHOTO:27') + ')');
    assert.deepEqual(photos, rows);
    if (!rows.length) {
      const handoff = normalizeManuscriptHandoff({ markdown: markdownText, photos, selectedPhotos, deliveryPhotoIds: [] });
      assert.equal(handoff.code, 'PHOTO_UNAVAILABLE');
    }
  }
});

test('revocation ignores same-origin iframes, links, code and unrelated external images', async t => {
  const photo = { id: 27, url: '/api/image/a.jpg?ma=expired' };
  const markdownText = ['<iframe src="https://campus.test' + photo.url + '#mamage-photo=27"></iframe>',
    '![无关站内图](/api/image/27.jpg?ma=expired)',
    '[站内](' + photo.url + ')', '[外链](https://else.test' + photo.url + ')',
    '![外图](https://else.test' + photo.url + '#mamage-photo=27)', '`![示例](' + photo.url + ')`'].join('\n\n');
  const draft = writerState.recordNewsEdit({ markdownText: '旧稿', photos: [photo] }, { markdownText, photos: [] });
  const undo = historyFixture(t, null, { draft, selectedPhotos: [photo] });
  await undo.step('undo');
  const { selection, ...undone } = undo.commits[0];
  assert.deepEqual(selection, []);
  const redo = historyFixture(t, null, { draft: undone, selectedPhotos: selection });
  const pending = redo.step('redo');
  assert.deepEqual(redo.reads, []);
  assert.equal(redo.commits[0].markdownText, markdownText);
  await pending;
});

test('plain text undo commits synchronously without a photo check', async t => {
  const f = historyFixture(t, '普通正文', { selectedPhotos: [{ id: 27, url: '/api/image/a.jpg?ma=current' }] });
  const pending = f.step('undo');
  assert.deepEqual(f.reads, []);
  assert.equal(f.commits[0].markdownText, '普通正文');
  await pending;
});

test('undo rechecks Markdown-only placements once, drops denied URLs and preserves examples', async t => {
  const examples = ['[原文](' + bare + ')', '![外图](https://else.test/api/image/x?ma=old#mamage-photo=91)',
    '~~~md\n![示例](/api/image/b?ma=old#mamage-photo=92)\n~~~', '`![示例](PHOTO:93)`'].join('\n\n');
  const body = '> ![图题](' + bare + ')\n\n- ![重复](' + bare + ')\n\n![未授权](PHOTO:28)\n\n' + examples;
  const f = historyFixture(t, body, { rows: [{ id: 27, url: '/api/image/a.jpg?ma=fresh' }] });
  await f.step('undo');
  assert.deepEqual(f.reads.map(r => [r.ids, r.workspaceId, r.requireScopedProjection]), [[[27, 28], 23, true]]);
  assert.equal(f.commits[0].markdownText,
    '> ![图题](/api/image/a.jpg?ma=fresh)\n\n- ![重复](/api/image/a.jpg?ma=fresh)\n\n![未授权](PHOTO:28)\n\n' + examples);
  assert.deepEqual(f.commits[0].photos.map(p => p.id), [27]);
  assert.equal(f.commits[0].generatedHtml, '');
  assert.equal(f.warnings.length, 1);
});

test('redo keeps the caption as a placeholder when authorization was revoked', async t => {
  const f = historyFixture(t, '![作者题注](' + bare + ')');
  await f.step('redo');
  assert.equal(f.commits[0].markdownText, '![作者题注](PHOTO:27)');
  assert.deepEqual(f.commits[0].photos, []);
  assert.equal(f.reads.length, 1);
});

test('ID-only metadata is not evidence that the draft still has an authorized URL', async t => {
  const f = historyFixture(t, '![现场](' + bare + ')', { history: [{ id: 27 }], photos: [{ id: 27 }] });
  await f.step('undo');
  assert.deepEqual(f.reads.map(r => r.ids), [[27]]);
  assert.deepEqual(f.commits[0].photos, []);
  assert.equal(f.commits[0].markdownText, '![现场](PHOTO:27)');
});

test('live draft and current selection supply fresh URLs without a lookup', async t => {
  const f = historyFixture(t, '![甲](' + bare + ') ![乙](PHOTO:28)', {
    selectedPhotos: [{ id: 27, url: '/current.jpg' }], photos: [{ id: 28, url: '/placed.jpg' }],
  });
  await f.step('undo');
  assert.deepEqual(f.reads, []);
  assert.equal(f.commits[0].markdownText, '![甲](/current.jpg) ![乙](/placed.jpg)');
  assert.equal(f.commits[0].selection, null);
});

test('a late recheck after switching drafts cannot restore photos or text', async t => {
  const gate = Promise.withResolvers();
  const f = historyFixture(t, '![图](' + bare + ')', { rows: gate.promise, selectedPhotos: [{ id: 27 }] });
  const pending = f.step('undo');
  await f.step('undo');
  assert.equal(f.reads.length, 1);
  f.cleanup();
  gate.resolve([{ id: 27, url: '/late.jpg' }]);
  await pending;
  assert.ok(f.reads[0].signal.aborted);
  assert.deepEqual(f.commits, []);
});

test('failed authorization preserves the current draft and allows retry', async t => {
  const gate = Promise.withResolvers();
  const f = historyFixture(t, '![图](' + bare + ')', { rows: gate.promise });
  const pending = f.step('undo');
  gate.reject(new Error('offline'));
  await pending;
  await f.step('undo');
  assert.equal(f.reads.length, 2);
  assert.deepEqual(f.commits, []);
  assert.match(f.warnings[0], /当前稿件已保留/);
});

function savedReorder(channel) {
  const photos = [1, 2].map(id => ({ id, projectId: 210, url: '/api/image/' + id + '.jpg?ma=expired' }));
  const base = { manual: true, markdownText: '本机稿', photos, extra: { plainBody: true, deliveryPhotoIds: [1, 2] } };
  const moved = editSocialNote(base, socialNote(base, channel, photos), { photos: photos.toReversed() });
  const content = writerState.stepNewsEdit(writerState.recordNewsEdit(base, moved), 'undo');
  const key = writerState.newsDraftKey(71, 23, channel);
  const saved = packNewsDraft({ activeChannelKey: channel, selectedChannels: [channel],
    selectedPhotos: photos, channelContent: { [channel]: content } }, key);
  const restored = unpackNewsDraft(JSON.parse(JSON.stringify(saved)), key);
  return { channel, draft: restored.channelContent[channel], selectedPhotos: restored.selectedPhotos };
}

test('redoing a local reorder checks the new cover and retains a revoked slot after switching back', async t => {
  const local = savedReorder('weibo');
  const fresh = { id: 1, projectId: 211, url: '/api/image/1.jpg?ma=fresh' };
  const f = historyFixture(t, null, { ...local, rows: [fresh] });
  await f.step('redo');
  assert.deepEqual(f.reads.map(r => [r.ids, r.workspaceId, r.requireScopedProjection]), [[[2, 1], 23, true]]);
  const { selection, ...draft } = f.commits[0];
  assert.deepEqual(selection, [fresh]);
  assert.deepEqual(draft.photos, [fresh]);
  const note = socialNote(draft, local.channel, selection);
  assert.deepEqual(note.missingPhotoPositions, [1]);
  assert.deepEqual(note.deliveryPhotoIds, [2, 1]);
});

test('verified reorder round trips and text undo are synchronous, but another workspace must check again', async t => {
  const local = savedReorder('xiaohongshu');
  const rows = local.selectedPhotos.map(p => ({ ...p, url: p.url.replace('expired', 'fresh') }));
  const refs = [];
  const redo = historyFixture(t, null, { ...local, rows, refs });
  await redo.step('redo');
  assert.equal(redo.reads.length, 1);
  const { selection, ...draft } = redo.commits[0];
  const options = { channel: local.channel, selectedPhotos: selection, refs };
  const undo = historyFixture(t, null, { ...options, draft });
  const pending = undo.step('undo');
  assert.deepEqual(undo.reads, []);
  assert.deepEqual(undo.commits[0].photos, rows);
  await pending;
  // A manual move uses normalized copies of the editor's verified records.
  const note = socialNote(draft, local.channel, selection);
  const moved = editSocialNote(draft, note, { photos: note.photos.toReversed() });
  const recent = historyFixture(t, null, { ...options, draft: writerState.recordNewsEdit(draft, moved) });
  await recent.step('undo');
  assert.deepEqual(recent.reads, []);
  assert.deepEqual(recent.commits[0].photos, draft.photos);
  const restored = historyFixture(t, null, { ...options, draft: JSON.parse(JSON.stringify(draft)), rows });
  await restored.step('undo');
  assert.equal(restored.reads.length, 1);
  const text = writerState.recordNewsEdit(local.draft, { ...local.draft, markdownText: '改字' });
  const typing = historyFixture(t, null, { ...local, draft: text });
  const edit = typing.step('undo');
  assert.deepEqual(typing.reads, []);
  assert.equal(typing.commits[0].markdownText, '本机稿');
  await edit;
  const gate = Promise.withResolvers();
  const switched = historyFixture(t, null, { ...options, draft, workspaceId: 24, rows: gate.promise });
  const restoring = switched.step('undo');
  assert.deepEqual(switched.reads.map(r => r.workspaceId), [24]);
  switched.cleanup();
  gate.resolve(rows);
  await restoring;
  assert.deepEqual(switched.commits, []);
});

test('social plain text is never interpreted as an article image', async t => {
  const body = '![示例](' + bare + ')';
  const f = historyFixture(t, body, { channel: 'weibo' });
  await f.step('undo');
  assert.deepEqual(f.reads, []);
  assert.equal(f.commits[0].markdownText, body);
});
