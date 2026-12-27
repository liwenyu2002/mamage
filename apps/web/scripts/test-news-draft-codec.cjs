const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');
const { test } = require('node:test');

// Load the web modules with their extensionless relative imports, without a bundle.
const hooks = registerHooks({
  resolve(name, context, next) {
    if (!name.startsWith('.') || !context.parentURL?.match(/\/apps\/web\/(?:scripts|src)\//)) return next(name, context);
    const resolved = next(/\.m?js$/.test(name) ? name : name + '.js', context);
    return { ...resolved, format: 'module' };
  },
});
const { packNewsDraft, unpackNewsDraft } = require('../src/utils/newsDraftCodec.js');
const { recordNewsEdit, stepNewsEdit, NEWS_EDIT_LIMIT, keepNewsEdition, newsGenerationBase,
  newsGenerationConflicts, newsBatchBase } = require('../src/utils/newsWriterState.js');
const { socialNote, editSocialNote } = require('../src/utils/socialNote.js');
const { default: useNewsDraftStorage, serializeNewsDraft } = require('../src/useNewsDraftStorage.js');
const { currentManuscriptSources } = require('../src/utils/videoManuscripts.js');
const { relatedNewsDrafts } = require('../src/utils/relatedNewsDrafts.js');
const React = require('react');
hooks.deregister();

test('零图库页的编辑可撤销重做，重试和迟到的结果不能覆盖，其他入口可找回同批稿', () => {
  const channel = 'xiaohongshu';
  const blank = { title: '', markdownText: '', sourceJobId: 7, photos: [], extra: { plainBody: true, deliveryPhotoIds: [] } };
  const card = { kind: 'card', id: 'a', title: '出发时间', body: '八点', theme: 'blue', photoIds: [] };
  const local = { kind: 'local', id: 'b', name: '日程.jpg', mime: 'image/jpeg', size: 218 };
  const edit = (content, xhsPages) => recordNewsEdit(content,
    editSocialNote(content, socialNote(content, channel), { xhsPages }));
  const first = edit(blank, [card]);
  const next = edit(first, [local, { ...card, theme: 'ink' }]);
  assert.equal(first.editedByUser, true);
  assert.deepEqual(next.extra.deliveryPhotoIds, []);
  assert.equal(keepNewsEdition(first), true);
  assert.equal(newsGenerationBase(blank).delivery, '[[],[]]');
  assert.equal(newsGenerationConflicts(first, newsGenerationBase(blank), 8), true);
  assert.equal(newsGenerationConflicts(next, newsGenerationBase(first), 8), true);
  const draft = { activeChannelKey: channel, selectedChannels: [channel], channelContent: { [channel]: next },
    generationBase: { [channel]: newsGenerationBase(blank) }, channelJobs: { [channel]: { jobId: 8 } } };
  const key = 'mamage.aiNewsWriter.draft.v2:71:82:' + channel;
  const raw = serializeNewsDraft(draft, key);
  const restored = unpackNewsDraft(JSON.parse(raw), key);
  const current = restored.channelContent[channel];
  const revised = edit(current, [local, { ...card, theme: 'ink', body: '九点' }]);
  assert.equal(newsGenerationConflicts(revised, newsGenerationBase(current), 8), true);
  assert.deepEqual(stepNewsEdit(revised, 'undo').extra.xhsPages, current.extra.xhsPages);
  assert.equal(newsGenerationConflicts(current, newsBatchBase(restored, channel)[channel], 8), true);
  const undo = stepNewsEdit(current, 'undo');
  assert.deepEqual(undo.extra.xhsPages, [card]);
  assert.equal(stepNewsEdit(undo, 'undo').extra.xhsPages, undefined);
  assert.deepEqual(stepNewsEdit(undo, 'redo').extra.xhsPages, next.extra.xhsPages);
  const sibling = { ...draft, selectedChannels: ['weibo', channel], channelContent: { weibo: {}, [channel]: edit(blank, [local]) } };
  const storage = { getItem: name => name.endsWith(':weibo') ? serializeNewsDraft(sibling, name) : null };
  assert.deepEqual(relatedNewsDrafts({ userId: 71, workspaceId: 82, channel, storage }),
    [{ sourceKey: 'weibo', title: '', savedAt: 0 }]);
});

function editedDraft(channel = 'xiaohongshu') {
  const pictures = Array.from({ length: 18 }, (_, i) => ({
    id: 101 + i, projectId: 210, type: 'normal', description: '开放日现场 ' + (i + 1),
    url: '/api/image/photo-' + (101 + i) + '.png?ma=editor-fixture', thumbUrl: '/api/image/thumb-' + (101 + i) + '.png',
  }));
  let content = { title: '开放日的三个问题', manual: true, markdownText: '校园开放日，欢迎来报告厅。', photos: pictures,
    extra: { plainBody: true, deliveryPhotoIds: pictures.map(p => p.id), hashtags: ['实践分享'] } };
  const start = 1790000000000;
  for (let i = 1; i <= 20; i++) {
    const note = socialNote(content, channel, pictures);
    content = recordNewsEdit(content, editSocialNote(content, note, { text: note.text + '新' }),
      { group: channel + ':text', now: start + i * 1000 });
  }
  return { formValues: { eventDate: null }, referenceArticle: '', interviewText: '', selectedPhotos: pictures,
    channelSettings: {}, selectedChannels: [channel], channelContent: { [channel]: content }, activeChannelKey: channel,
    advancedPrompt: '', participantChips: [], batchId: null, batchStatus: null, channelJobs: {}, generationStartedAt: null,
    processedJobIds: [], generationBase: {}, pendingResults: {}, savedAt: start + 20000 };
}

test('18 图、间隔一秒改字 20 次，量化完整草稿、历史配图和去重结果', t => {
  const raw = serializeNewsDraft(editedDraft());
  const draft = JSON.parse(raw);
  const { history } = draft.channelContent.xiaohongshu;
  assert.equal(history.length, NEWS_EDIT_LIMIT);
  const historyBytes = history.reduce((n, entry) => n + Buffer.byteLength(JSON.stringify(entry.photos)), 0);
  const packed = packNewsDraft(draft);
  const encoded = JSON.stringify(packed);
  const before = Buffer.byteLength(raw), after = Buffer.byteLength(encoded);
  t.diagnostic(JSON.stringify({ before, historyBytes, after, beforeCodeUnits: raw.length, afterCodeUnits: encoded.length }));
  assert.ok(historyBytes > before * 0.7 && after < before * 0.3);
  assert.equal(JSON.stringify(draft), raw);
  assert.equal(packNewsDraft(packed), packed);
  assert.deepEqual(packed.selectedPhotos, draft.selectedPhotos);
  assert.deepEqual(packed.channelContent.xiaohongshu.photos, draft.channelContent.xiaohongshu.photos);
  const restored = unpackNewsDraft(JSON.parse(encoded));
  assert.deepEqual(restored, draft);
  assert.equal(unpackNewsDraft(restored), restored);
  restored.channelContent.xiaohongshu.history[0].photos[0].description = '修订';
  assert.notEqual(restored.channelContent.xiaohongshu.photos[0].description, '修订');
});

test('微博撤销重做保留换图、同编号不同图题、图序、恢复素材和其他渠道', () => {
  const photos = [{ id: 1, caption: '主会场' }, { id: 2, caption: '报告厅' }];
  const old = [{ id: 1, caption: '旧图题' }, photos[1]];
  const base = { markdownText: '当前', photos, history: [
    { markdownText: '前一版', photos: old, restorePhotos: photos.slice().reverse() },
    { markdownText: '更早', photos: photos.slice().reverse() },
    { markdownText: '初稿', photos: structuredClone(photos) },
  ], redoHistory: [{ markdownText: '新版', photos }] };
  const draft = { channelContent: { weibo: base, wechat_article: base } };
  const packed = packNewsDraft(draft);
  assert.equal(packed.channelContent.wechat_article, base);
  assert.deepEqual(packed.channelContent.weibo.history.slice(0, 2), base.history.slice(0, 2));
  assert.notDeepEqual(packed.channelContent.weibo.redoHistory, base.redoHistory);
  const restored = unpackNewsDraft(JSON.parse(JSON.stringify(packed)));
  assert.deepEqual(restored, draft);
  for (const direction of ['undo', 'redo']) {
    assert.deepEqual(stepNewsEdit(restored.channelContent.weibo, direction, 100, photos),
      stepNewsEdit(base, direction, 100, photos));
  }
});

test('旧稿、缺图、无收益和未知标记保持原样', () => {
  for (const draft of [null, {}, { channelContent: { weibo: { photos: [{ id: 1 }],
    history: [{ photos: [{ id: 1 }] }, {}, { photos: [] }, { photos: 'future-format' }] } } }]) {
    assert.equal(unpackNewsDraft(draft), draft);
    assert.equal(packNewsDraft(draft), draft);
  }
});

const base = 'mamage.aiNewsWriter.draft.v2:71:82';
const key = base + ':xiaohongshu';

test('连续改字再换封面，保存时同一组历史配图只比较一次，刷新后可撤销重做', t => {
  const draft = editedDraft();
  const content = draft.channelContent.xiaohongshu;
  const save = (version, limit) => {
    const source = { ...draft, channelContent: { xiaohongshu: version } };
    const stringify = t.mock.method(JSON, 'stringify');
    const raw = serializeNewsDraft(source, key);
    stringify.mock.restore();
    const calls = stringify.mock.calls.filter(({ arguments: [value] }) => Array.isArray(value) && value[0]?.id);
    assert.ok(calls.length <= limit, `单独编码配图 ${calls.length} 次`);
    const restored = unpackNewsDraft(JSON.parse(raw), key).channelContent.xiaohongshu;
    assert.deepEqual(restored, version);
    return restored;
  };
  save(content, 1);
  const note = socialNote(content, 'xiaohongshu', draft.selectedPhotos);
  const moved = recordNewsEdit(content, editSocialNote(content, note, { photos: note.photos.slice().reverse() }));
  const reopened = save(moved, 2);
  const undo = stepNewsEdit(reopened, 'undo', 100);
  assert.deepEqual(undo.photos, content.photos);
  assert.deepEqual(stepNewsEdit(undo, 'redo', 200).photos, moved.photos);
});

// Exercise the real read, publish, flush and conflict callbacks with an isolated
// map. No DOM lifecycle listeners or browser storage are needed.
function storageFixture(t) {
  const values = new Map(), writes = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: name => values.get(name) ?? null,
    setItem(name, text) { values.set(name, text); writes.push(name); },
    removeItem(name) { values.delete(name); writes.push(name); },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  t.mock.method(React, 'useRef', current => ({ current }));
  t.mock.method(React, 'useState', value => [value, () => {}]);
  t.mock.method(React, 'useCallback', fn => fn);
  t.mock.method(React, 'useLayoutEffect', () => {});
  t.mock.method(React, 'useImperativeHandle', (ref, create) => { if (ref) ref.current = create(); });
  return { values, writes };
}

test('只压缩独立主稿，后台回执、视频摘录和关联稿读取仍可用', t => {
  const { values } = storageFixture(t);
  const draft = editedDraft();
  for (const other of [undefined, base, base + ':weibo', base + ':press_release', key + ':chat',
    key + ':article:foo', 'other:71:82:xiaohongshu', 'mamage.aiNewsWriter.draft.v2:x:82:xiaohongshu']) {
    assert.deepEqual(JSON.parse(serializeNewsDraft(draft, other)).channelContent, draft.channelContent);
  }
  for (const mixed of [{ ...draft, selectedChannels: ['xiaohongshu', 'weibo'] },
    { ...draft, activeChannelKey: 'weibo' }, { ...draft, channelContent: { ...draft.channelContent, weibo: {} } }]) {
    assert.deepEqual(JSON.parse(serializeNewsDraft(mixed, key)).channelContent, mixed.channelContent);
  }
  for (const channel of ['weibo', 'xiaohongshu']) {
    const name = base + ':' + channel;
    const source = editedDraft(channel);
    const packed = JSON.parse(serializeNewsDraft(source, name));
    const entry = packed.channelContent[channel].history[0];
    assert.equal(Object.hasOwn(entry, 'photos'), false);
    assert.ok(entry.newsPhotoRef);
    assert.equal(unpackNewsDraft(entry), entry);
    assert.equal(Object.hasOwn(entry, 'photos'), false);
    // useNewsDispatch.storeAfterLeaving replaces tracking fields only.
    values.set(name, serializeNewsDraft({ ...packed, batchId: 7 }));
    const restored = useNewsDraftStorage(name).readDraft().draft;
    assert.equal(restored.batchId, 7);
    assert.deepEqual(restored.channelContent, source.channelContent);
    assert.ok(currentManuscriptSources(71, 82, 'wechat_article').some(row =>
      row.body === source.channelContent[channel].markdownText && row.revision === restored.localDraftRevision));
    assert.deepEqual(relatedNewsDrafts({ userId: 71, workspaceId: 82, channel }), []);
  }
});

test('旧稿和压缩稿首次打开不重写，显式保存恢复独立历史，跨页冲突保留外部版本', t => {
  const { values, writes } = storageFixture(t);
  for (const initial of [serializeNewsDraft(editedDraft()), serializeNewsDraft(editedDraft(), key)]) {
    writes.length = 0;
    values.set(key, initial);
    const handle = {}, events = [];
    const storage = useNewsDraftStorage(key, (...args) => events.push(args), handle);
    const { draft } = storage.readDraft();
    assert.equal(storage.publish({ ...draft, savedAt: draft.savedAt + 1 }), undefined);
    assert.equal(storage.flush(), true);
    assert.deepEqual(writes, []);
    assert.deepEqual(handle.current.prepareRestore(), { baseRaw: initial, baseRevision: draft.localDraftRevision });
    const content = draft.channelContent.xiaohongshu;
    const next = { ...draft, channelContent: { xiaohongshu: stepNewsEdit(content, 'undo', 123) } };
    const cancel = storage.publish(next);
    cancel();
    assert.equal(storage.flush(), true);
    assert.equal(storage.flush(), true);
    assert.deepEqual(writes, [key]);
    const raw = values.get(key);
    assert.ok(JSON.parse(raw).channelContent.xiaohongshu.redoHistory[0].newsPhotoRef);
    assert.notEqual(JSON.parse(raw).localDraftRevision, draft.localDraftRevision);
    assert.equal(storage.savedRecord().raw, raw);
    assert.equal(events[0][2], next);
    const reopened = useNewsDraftStorage(key).readDraft().draft;
    assert.deepEqual(reopened.channelContent, next.channelContent);
    assert.equal(storage.canRestoreDraft({ baseRevision: draft.localDraftRevision }), false);
    assert.equal(storage.canRestoreDraft({ baseRevision: reopened.localDraftRevision }), true);
    values.set(key, initial);
    assert.equal(handle.current.prepareRestore(), null);
    assert.equal(storage.storeDraft(next), false);
    assert.deepEqual(events.at(-1), [false, 'conflict']);
    assert.equal(values.get(key), initial);
  }
});

test('生成回执立即保存，350ms 后的相同快照不再编码，仍检查跨页冲突', t => {
  const { values, writes } = storageFixture(t);
  let fire;
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    assert.equal(delay, 350);
    fire = callback;
  });
  const events = [];
  const storage = useNewsDraftStorage(key, (...args) => events.push(args));
  storage.readDraft();
  storage.publish(editedDraft());
  const receive = id => {
    const receipt = { ...storage.snapshot.current, batchId: id, batchStatus: 'pending',
      channelJobs: { xiaohongshu: { jobId: id, status: 'pending', error: null } }, processedJobIds: [] };
    storage.snapshot.current = receipt;
    assert.equal(storage.storeDraft(receipt), true);
    assert.equal(JSON.parse(values.get(key)).batchId, id);
    return { ...receipt, savedAt: receipt.savedAt + 1, formValues: { ...receipt.formValues }, processedJobIds: [] };
  };
  const replay = receive(1);
  const first = values.get(key);
  assert.deepEqual(writes, [key]);
  const stringify = t.mock.method(JSON, 'stringify');
  storage.publish(replay);
  assert.equal(fire(), true);
  assert.equal(stringify.mock.callCount(), 0);
  stringify.mock.restore();
  assert.deepEqual(writes, [key]);
  assert.equal(storage.savedRecord().raw, first);
  assert.equal(storage.flush(), true);

  const edited = receive(2);
  storage.publish({ ...edited, formValues: { ...edited.formValues, sourceMaterial: '更新材料' } });
  assert.equal(fire(), true);
  assert.equal(JSON.parse(values.get(key)).formValues.sourceMaterial, '更新材料');
  const running = receive(3);
  storage.publish({ ...running, channelJobs: { xiaohongshu: { jobId: 3, status: 'running' } } });
  assert.equal(storage.flush(), true);
  assert.equal(JSON.parse(values.get(key)).channelJobs.xiaohongshu.status, 'running');
  assert.equal(fire(), true);
  assert.equal(writes.length, 5);

  const typed = receive(4);
  const content = typed.channelContent.xiaohongshu;
  storage.publish({ ...typed, channelContent: { xiaohongshu: { ...content, markdownText: '回执后的正文' } } });
  assert.equal(fire(), true);
  assert.equal(JSON.parse(values.get(key)).channelContent.xiaohongshu.markdownText, '回执后的正文');

  const restored = receive(5);
  const beforeRestore = values.get(key);
  storage.publish(restored, true);
  assert.equal(storage.flush(), true);
  assert.notEqual(values.get(key), beforeRestore);
  assert.equal(writes.length, 9);

  storage.publish(receive(6));
  values.set(key, first);
  assert.equal(fire(), false);
  assert.deepEqual(events.at(-1), [false, 'conflict']);
  assert.equal(values.get(key), first);
  assert.equal(writes.length, 10);
});

test('稀疏配图、撤销和重做记录不能覆盖有效稿，旧 JSON 的显式空图仍可恢复', t => {
  const { values, writes } = storageFixture(t);
  for (const channel of ['weibo', 'xiaohongshu']) {
    const name = base + ':' + channel;
    const valid = serializeNewsDraft(editedDraft(channel), name);
    values.set(name, valid);
    const storage = useNewsDraftStorage(name);
    const { draft } = storage.readDraft();
    const sparse = draft.channelContent[channel].photos.slice(0, 3);
    delete sparse[1];
    for (const corrupt of [
      c => { c.photos = sparse; c.history[0].photos = sparse; },
      c => { delete c.history[1]; },
      c => { c.redoHistory.length = 1; },
      c => { c.history[0].photos = sparse; },
      c => { c.history[0].restorePhotos = sparse; },
    ]) {
      const next = structuredClone(draft);
      corrupt(next.channelContent[channel]);
      assert.throws(() => storage.storeDraft(next), /Invalid news/);
      assert.equal(values.get(name), valid);
    }
    const legacy = structuredClone(draft);
    const content = legacy.channelContent[channel];
    content.photos = content.history[0].photos = sparse;
    const plain = JSON.parse(JSON.stringify(legacy));
    assert.deepEqual(unpackNewsDraft(JSON.parse(JSON.stringify(packNewsDraft(legacy)))), plain);
    assert.deepEqual(unpackNewsDraft(packNewsDraft(plain, name), name), plain);
    assert.ok(packNewsDraft(draft, name).channelContent[channel].history[0].newsPhotoRef);
  }
  assert.deepEqual(writes, []);
});

test('异常引用和坏数据在建立写入基线前终止，不能用空稿覆盖', t => {
  const { values, writes } = storageFixture(t);
  const raw = serializeNewsDraft(editedDraft(), key);
  const { history } = JSON.parse(raw).channelContent.xiaohongshu;
  for (const [name, text] of [[base + ':weibo', raw], [key, JSON.stringify(history[0])],
    [key, JSON.stringify(history)], [key, '{']]) {
    values.set(name, text);
    const storage = useNewsDraftStorage(name);
    assert.throws(() => storage.readDraft());
    assert.equal(storage.storeDraft({}), false);
    assert.equal(values.get(name), text);
  }
  for (const corrupt of [
    c => { c.photos = []; },
    c => { c.photos = 'broken'; },
    c => { c.photos.reverse(); },
    c => { c.history[0].newsPhotoRef = 'unknown'; },
    c => { c.history[0].photos = []; },
    c => { c.history[0] = { photos: 'mamage:current-photos:v1' }; },
    c => { c.history = {}; },
    c => { c.history.push(c.history[0]); },
    c => { c.redoHistory = [null]; },
  ]) {
    const invalid = JSON.parse(raw);
    corrupt(invalid.channelContent.xiaohongshu);
    const text = JSON.stringify(invalid);
    values.set(key, text);
    const storage = useNewsDraftStorage(key);
    assert.throws(() => storage.readDraft(), /Invalid news/);
    assert.equal(storage.storeDraft({}), false);
    assert.equal(values.get(key), text);
  }
  assert.deepEqual(writes, []);
});

test('连续切换 20 份独立稿，记录实际编解码开销和无编辑写入次数', t => {
  const { values, writes } = storageFixture(t);
  const drafts = Array.from({ length: 20 }, (_, i) => {
    const channel = i % 2 ? 'weibo' : 'xiaohongshu';
    const name = 'mamage.aiNewsWriter.draft.v2:71:' + (i + 1) + ':' + channel;
    return { name, channel, draft: editedDraft(channel) };
  });
  const results = [];
  for (const compress of [false, true]) {
    const save = [], open = [];
    for (let round = 0; round < 6; round++) {
      for (const { name, channel, draft } of drafts) {
        const before = performance.now();
        const raw = serializeNewsDraft(draft, compress ? name : undefined);
        const elapsed = performance.now() - before;
        values.set(name, raw);
        const storage = useNewsDraftStorage(name);
        const start = performance.now();
        const loaded = storage.readDraft().draft;
        const read = performance.now() - start;
        if (round) { save.push(elapsed); open.push(read); }
        assert.equal(loaded.channelContent[channel].history[0].photos.length, 18);
        assert.equal(storage.publish(loaded), undefined);
        assert.equal(storage.flush(), true);
      }
    }
    const p95 = times => Math.round(times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1] * 1000);
    results.push({ compress, encodeP95us: p95(save), readP95us: p95(open), writes: writes.length });
  }
  t.diagnostic(JSON.stringify(results));
  assert.deepEqual(writes, []);
});
