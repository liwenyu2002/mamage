const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { test } = require('node:test');
const { transformFileSync } = require('@babel/core');

const modules = new Map();
function load(filename) {
  const file = path.resolve(__dirname, '..', filename);
  if (modules.has(file)) return modules.get(file).exports;
  const instance = new Module(file, module);
  modules.set(file, instance);
  instance.filename = file;
  instance.paths = Module._nodeModulePaths(path.dirname(file));
  instance.require = name => {
    // This suite tests note normalization, without requiring a browser text renderer.
    if (name === './newsPlainText') return { newsPlainText: text => text.trim() };
    if (!name.startsWith('.')) return require(name);
    return load(path.resolve(path.dirname(file), path.extname(name) ? name : name + '.js'));
  };
  const { code } = transformFileSync(file, { configFile: false, babelrc: false,
    plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')] });
  instance._compile(code, file);
  return instance.exports;
}

const { editSocialNote, inlineTopicMatches, notePhotos, parseTopics, restoreSocialDeliveryText,
  socialDeliveryText, socialNote, withTopics } = load('src/utils/socialNote.js');
const photo = id => ({ id, url: `/api/image/${id}.jpg` });
const ids = photos => photos.map(item => item.id);
const title = '校园摄影挑战';
const text = '欢迎同学们提交作品。';

const { normalizeXhsPages, xhsPageKey, xhsPhotoIds } = load('src/utils/xhsPages.mjs');
const card = { kind: 'card', id: 'notice:1', theme: 'paper', title: '', body: '请带学生证', photoIds: [] };
const local = { kind: 'local', id: 'local-1', name: '日程.png', mime: 'image/png', size: 12 };
const original = photoId => ({ kind: 'photo', photoId });
const blank = { manual: true, title: '', markdownText: '', photos: [], extra: { plainBody: true, deliveryPhotoIds: [] } };

test('小红书页按交付顺序去重图库源，拒绝坏页、重复键及超限文本', () => {
  const collage = { ...card, body: '', photoIds: [3, 5, 1] };
  const pages = [original(1), collage, local];
  for (const list of [[], [original(8)], pages]) assert.deepEqual(normalizeXhsPages(list), list);
  assert.deepEqual(pages.map(xhsPageKey), [1, 'card:notice:1', 'local:local-1']);
  assert.deepEqual(xhsPhotoIds(pages), [1, 3, 5]);
  const full = [1, 2, 3].map(i => ({ ...card, id: String(i), body: '字'.repeat(20000) }));
  assert.ok(normalizeXhsPages(full));
  for (const value of [null, {}, [null], Array(1), [card, card], [local, local], [original(1), original(1)],
    [original('1')], [original(Number.MAX_SAFE_INTEGER + 1)], [...full, card],
    Array.from({ length: 31 }, (_, i) => original(i + 1)),
    ...[{ id: '' }, { id: 'a/b' }, { id: 'a'.repeat(129) }, { theme: 'red' }, { body: ' ' },
      { title: '字'.repeat(81) }, { body: '字'.repeat(20001) }, { photoIds: [0] }, { photoIds: Array(1) },
      { photoIds: [1, 2, 3, 4] }].map(patch => [{ ...card, ...patch }]),
    ...[{ name: 'x'.repeat(256) }, { size: 0 }, { mime: 'image/svg+xml' }, { url: 'private' }]
      .map(patch => [{ ...local, ...patch }])]) assert.equal(normalizeXhsPages(value), null);
});

test('只编辑文案不改变设计或缺图，重开后按页找回原图库源，主动重选可清掉设计', () => {
  const read = value => socialNote(value, 'xiaohongshu', [photo(99)]);
  const pages = [local, { ...card, photoIds: [7, 3] }, original(3), original(1)];
  const draft = editSocialNote(blank, read(blank), { xhsPages: pages, photos: [photo(1), photo(99), photo(3)] });
  assert.deepEqual(ids(draft.photos), [3, 1]);
  assert.deepEqual(draft.extra.deliveryPhotoIds, [7, 3, 1]);
  const edited = editSocialNote(draft, read(draft), { text, hashtags: ['摄影'] });
  assert.equal(edited.extra.xhsPages, draft.extra.xhsPages);
  assert.equal(edited.photos, draft.photos);
  const reopened = JSON.parse(JSON.stringify(edited));
  reopened.extra.deliveryPhotoIds = [99];
  assert.deepEqual(read(reopened).missingPhotoIds, [7]);
  assert.deepEqual(read(reopened).xhsPages, pages);
  assert.deepEqual(ids(socialNote(reopened, 'xiaohongshu', [photo(7)]).photos), [7, 3, 1]);
  assert.deepEqual(socialDeliveryText(read(edited)), { title: '', body: text + '\n\n#摄影' });
  const weibo = socialNote(edited, 'weibo');
  assert.equal(weibo.xhsPages, undefined);
  assert.equal(editSocialNote(edited, weibo, { xhsPages: pages }).extra.xhsPages, undefined);
  for (const changes of [{ photos: [] }, { photos: [], xhsPages: [] }, { photos: [photo(1)] },
    { photos: [photo(1)], xhsPages: [original(1)] }]) {
    const reset = editSocialNote(edited, read(edited), changes);
    assert.equal(Object.hasOwn(reset.extra, 'xhsPages'), false);
    assert.deepEqual(read(reset).deliveryPhotoIds, ids(changes.photos));
  }
  const broken = { ...draft, extra: { ...draft.extra, xhsPages: [original(1), null] } };
  assert.equal(read(broken).xhsPagesInvalid, true);
  assert.deepEqual(read(broken).photos, []);
  const saved = editSocialNote(broken, read(broken), { text });
  assert.deepEqual(saved.extra.xhsPages, broken.extra.xhsPages);
  assert.equal(saved.photos, broken.photos);
});

test('explicit AI zero photos does not use gallery fallback, but old drafts can', () => {
  const selection = [photo(1), photo(2)];
  const old = { title, markdownText: text, photos: [], sourceJobId: 81 };
  assert.deepEqual(ids(notePhotos(old, selection)), [1, 2]);
  const ai = { ...old, extra: { photoCoverage: { selected: 2, included: 0 } } };
  assert.deepEqual(socialNote(ai, 'xiaohongshu', selection).photos, []);
  const curated = { ...ai, extra: { ...ai.extra, deliveryPhotoIds: [2, 1] } };
  assert.deepEqual(ids(notePhotos(curated, selection)), [2, 1]);
  assert.deepEqual(notePhotos({ ...curated, extra: { ...curated.extra, deliveryPhotoIds: [] } }, selection), []);
});

test('连续改字复用已规范化配图，同编号失效或重新授权时仍按当前素材解析', () => {
  const raw = { markdownText: text, photos: [{ ...photo(1), photographerName: '旧署名' }, photo(2)],
    extra: { plainBody: true, deliveryPhotoIds: ['1', 2] } };
  const first = socialNote(raw, 'weibo');
  assert.equal(first.photos[0].thumbUrl, raw.photos[0].url);
  const draft = editSocialNote(raw, first, { text: '第二版' });
  const next = socialNote(draft, 'weibo', [photo(2), photo(3)]);
  assert.equal(editSocialNote(draft, next, { hashtags: ['校园'] }).photos, draft.photos);

  const blocked = { ...draft, photos: [{ id: 1, photographerName: '旧署名' }, draft.photos[1]] };
  assert.deepEqual(socialNote(blocked, 'weibo').missingPhotoPositions, [1]);
  const recovered = socialNote(blocked, 'weibo', [{ ...photo(1), url: '/new' }]);
  assert.deepEqual(ids(recovered.photos), [1, 2]);
  assert.equal(recovered.photos[0].url, '/new');
  assert.equal(recovered.photos[0].photographerName, undefined);
  const limited = { ...draft.photos[0], photographerName: null };
  const replaced = editSocialNote(draft, next, { photos: [limited, draft.photos[1]] });
  assert.equal(socialNote(replaced, 'weibo').photos[0].photographerName, null);
  assert.equal(draft.photos[0].photographerName, '旧署名');
  assert.deepEqual(ids(notePhotos({ ...draft, extra: { deliveryPhotoIds: [2, 1] } })), [2, 1]);
});

test('缺封面和内页时保留原图位，编辑文案和重开都不能确认剩余图', () => {
  for (const platform of ['weibo', 'xiaohongshu']) {
    const order = [9, '2', 7, 5];
    let draft = { markdownText: text, photos: [photo(2)], extra: { plainBody: true, deliveryPhotoIds: order } };
    const original = socialNote(draft, platform, [photo(5), photo(6)]);
    assert.deepEqual(ids(original.photos), [2, 5]);
    assert.deepEqual(original.missingPhotoIds, [9, 7]);
    assert.deepEqual(original.missingPhotoPositions, [1, 3]);
    assert.equal(socialDeliveryText(original).body, text);
    draft = editSocialNote(draft, original, { text: '新正文', hashtags: ['校园'] });
    assert.deepEqual(draft.extra.deliveryPhotoIds, order);
    const reopened = socialNote(JSON.parse(JSON.stringify(draft)), platform);
    assert.deepEqual(reopened.missingPhotoIds, [9, 7]);
    assert.equal(reopened.text, '新正文');
    const recovered = socialNote(draft, platform, [photo(7), photo(9)]);
    assert.deepEqual(ids(recovered.photos), [9, 2, 7, 5]);
    assert.deepEqual(recovered.missingPhotoIds, []);
    const accepted = editSocialNote(draft, reopened, { photos: reopened.photos });
    assert.deepEqual(accepted.extra.deliveryPhotoIds, [2, 5]);
    assert.deepEqual(socialNote(accepted, platform).missingPhotoIds, []);
    const replaced = editSocialNote(draft, reopened, { photos: [photo(12), photo(2)] });
    assert.deepEqual(ids(socialNote(replaced, platform).photos), [12, 2]);
    assert.deepEqual(draft.extra.deliveryPhotoIds, order);
  }
});

test('纯文替换保留缺图图位，重开、补图和重选不混入参考图', () => {
  const { packNewsDraft, unpackNewsDraft } = load('src/utils/newsDraftCodec.js');
  for (const platform of ['weibo', 'xiaohongshu']) {
    const key = 'mamage.aiNewsWriter.draft.v2:7:11:' + platform;
    const order = [11, '22', 33, 44];
    const references = [photo(99)];
    const current = socialNote({ markdownText: text, photos: [photo(44), photo(22)],
      extra: { plainBody: true, deliveryPhotoIds: order } }, platform, references);
    const initial = { manual: true, markdownText: '替换后的正文', photos: current.photos,
      extra: { deliveryPhotoIds: current.deliveryPhotoIds } };
    const imported = editSocialNote(initial, socialNote(initial, platform, initial.photos), {});
    assert.deepEqual(imported.extra.deliveryPhotoIds, order);
    const draft = { activeChannelKey: platform, selectedChannels: [platform], selectedPhotos: references,
      channelContent: { [platform]: imported } };
    const saved = unpackNewsDraft(JSON.parse(JSON.stringify(packNewsDraft(draft, key))), key);
    const content = saved.channelContent[platform];
    const reopened = socialNote(content, platform, saved.selectedPhotos);
    assert.deepEqual(ids(reopened.photos), [22, 44]);
    assert.deepEqual(reopened.missingPhotoPositions, [1, 3]);
    assert.deepEqual(reopened.missingPhotoIds, [11, 33]);
    assert.deepEqual(ids(socialNote(content, platform, [...references, photo(33), photo(11)]).photos), [11, 22, 33, 44]);
    const replaced = editSocialNote(content, reopened, { photos: [photo(44), photo(22)] });
    const resolved = socialNote(replaced, platform, [...references, photo(11)]);
    assert.deepEqual(resolved.deliveryPhotoIds, [44, 22]);
    assert.deepEqual(ids(resolved.photos), [44, 22]);
    assert.deepEqual(resolved.missingPhotoIds, []);
  }
});

test('仅缺内页时封面不动，撤销使用剩余图可恢复缺图提醒', () => {
  const { recordNewsEdit, stepNewsEdit } = load('src/utils/newsWriterState.js');
  const draft = { markdownText: text, photos: [photo(3), photo(7)],
    extra: { plainBody: true, deliveryPhotoIds: [7, 9, 3] } };
  const note = socialNote(draft, 'weibo');
  assert.deepEqual(ids(note.photos), [7, 3]);
  assert.deepEqual(note.missingPhotoPositions, [2]);
  const accepted = recordNewsEdit(draft, editSocialNote(draft, note, { photos: note.photos }));
  const undone = stepNewsEdit(accepted, 'undo');
  assert.deepEqual(socialNote(undone, 'weibo').missingPhotoIds, [9]);
  assert.deepEqual(ids(socialNote(undone, 'weibo', [photo(9)]).photos), [7, 9, 3]);
});

test('全部缺图与主动清空不同，只有明确清空才改为纯文字', () => {
  const draft = { markdownText: text, extra: { plainBody: true, deliveryPhotoIds: [4, 8] } };
  const note = socialNote(draft, 'xiaohongshu', [photo(99)]);
  assert.deepEqual(note.photos, []);
  assert.deepEqual(note.missingPhotoIds, [4, 8]);
  const edited = editSocialNote(draft, note, { title });
  assert.deepEqual(edited.extra.deliveryPhotoIds, [4, 8]);
  const cleared = editSocialNote(edited, note, { photos: [] });
  assert.deepEqual(cleared.extra.deliveryPhotoIds, []);
  const reopened = socialNote(cleared, 'xiaohongshu', [photo(4)]);
  assert.deepEqual(reopened.photos, []);
  assert.deepEqual(reopened.missingPhotoPositions, []);
  assert.deepEqual(socialNote({ markdownText: text }, 'weibo').missingPhotoIds, []);
});

test('an AI result photo is resolved before the unrelated 30-photo selection', () => {
  const selection = Array.from({ length: 30 }, (_, index) => photo(index + 1));
  const draft = { markdownText: '![现场](PHOTO:31)', photos: [photo(31)],
    extra: { photoCoverage: { selected: 1, included: 1 } } };
  assert.deepEqual(ids(notePhotos(draft, selection)), [31]);
  assert.deepEqual(notePhotos({ ...draft, photos: [] }, selection), []);
});

test('旧稿先按正文或原封面取图，满额参考图不能挤掉发布图或冒充缺图', () => {
  const selection = Array.from({ length: 30 }, (_, i) => photo(i + 1));
  const cover = { ...photo(31), manuscriptCaption: '手写封面' };
  const draft = { markdownText: text, photos: [cover] };
  const restored = socialNote(draft, 'weibo', selection);
  assert.deepEqual(ids(restored.photos), [31]);
  assert.equal(restored.photos[0].manuscriptCaption, '手写封面');
  const rich = { ...draft, markdownText: '![末张](PHOTO:30)\n\n![封面](PHOTO:31)' };
  assert.deepEqual(ids(notePhotos(rich, selection)), [30, 31]);
  assert.deepEqual(notePhotos(rich, selection).map(p => p.manuscriptCaption), ['末张', '封面']);
  assert.deepEqual(ids(notePhotos({ ...rich, extra: { plainBody: true } }, selection)), [31]);
  assert.deepEqual(ids(notePhotos({ ...draft, extra: { deliveryPhotoIds: [30, 31] } }, selection)), [30, 31]);
  const lost = socialNote({ ...draft, photos: [{ id: 31 }, photo(1)] }, 'weibo', selection);
  assert.deepEqual(ids(lost.photos), [1]);
  assert.deepEqual(lost.missingPhotoPositions, [1]);
  assert.deepEqual(editSocialNote(draft, lost, { text: '修改' }).extra.deliveryPhotoIds, [31, 1]);
  assert.deepEqual(notePhotos({ ...draft, photos: [{ id: 31 }] }, selection), []);
  assert.deepEqual(notePhotos({ markdownText: '![缺图](PHOTO:31)' }, selection), []);
  assert.deepEqual(notePhotos({ markdownText: '![未关联](/other)' }, selection), []);
  assert.deepEqual(notePhotos({ markdownText: text, manual: true, photos: [] }, selection), []);
  const oversized = socialNote({ ...draft, photos: [cover, ...selection] }, 'weibo', selection);
  assert.equal(oversized.photos.length, 30);
  assert.deepEqual(oversized.missingPhotoPositions, [31]);
});

test('only the exact generated headline is separated, with one title in the Weibo body', () => {
  for (const prefix of [title, `# ${title}`]) {
    const generated = { title, sourceJobId: 81, markdownText: `${prefix}\r\n\r\n${text}\r\n\r\n${title}` };
    const note = socialNote(generated, 'xiaohongshu');
    assert.equal(note.title, title);
    assert.equal(note.text, `${text}\r\n\r\n${title}`);
    const weibo = socialNote({ ...generated, markdownText: `${prefix}\n\n${text}` }, 'weibo');
    assert.equal(weibo.title, '');
    assert.equal(weibo.text, `${title}\n\n${text}`);
  }
  const similar = { title, sourceJobId: 81, markdownText: `${title}开始报名。\n\n${text}` };
  assert.equal(socialNote(similar, 'xiaohongshu').text, similar.markdownText);
});

test('manual drafts and explicit edits keep the first line and inline topics', () => {
  const initial = { title, markdownText: `${title}\n\n${text}`, sourceJobId: 81, manual: true };
  assert.equal(socialNote(initial, 'xiaohongshu').text, initial.markdownText);
  const generated = { ...initial, manual: false };
  const note = socialNote(generated, 'xiaohongshu');
  const manualText = `  ${title}\n\n报名详情 #摄影挑战。\n`;
  const edited = editSocialNote(generated, note, { text: manualText, hashtags: ['摄影挑战'] });
  const restored = socialNote(edited, 'xiaohongshu');
  assert.equal(restored.text, manualText);
  assert.equal(restored.body, manualText);
  assert.deepEqual(restored.hashtags, ['摄影挑战']);
  assert.deepEqual(restored.inlineHashtags, ['摄影挑战']);
  const removed = socialNote(editSocialNote(edited, restored, { hashtags: [] }), 'xiaohongshu');
  assert.deepEqual(removed.hashtags, []);
  assert.equal(removed.body, manualText);
});

test('inline topic detection understands punctuation, fullwidth forms and link fragments', () => {
  const body = '（＃ＡＩ开放日）请看 https://example.test/story#新闻 和 #校园摄影挑战。';
  const hashtags = ['AI开放日', '新闻', '校园'];
  const note = socialNote({ markdownText: body, extra: { plainBody: true, hashtags } }, 'xiaohongshu');
  assert.deepEqual(note.hashtags, hashtags);
  assert.deepEqual(note.inlineHashtags, ['AI开放日']);
  assert.equal(note.body, body + '\n\n#新闻 #校园');
  assert.equal(withTopics('请看 #摄影挑战#，欢迎报名。', ['摄影挑战', '校园'], 'weibo'),
    '请看 #摄影挑战#，欢迎报名。\n\n#校园#');
});

test('Weibo closes only selected inline topics without touching the editing source', () => {
  const text = '（＃ＡＩ开放日）参见 https://example.test/post#校园。\\#校园与 ##校园保留。#校园摄影不截断。#开放日##校园';
  const hashtags = ['AI开放日', '校园', '开放日', '待发布'];
  const note = socialNote({
    title: '旧微博标题',
    markdownText: text,
    extra: { plainBody: true, hashtags },
  }, 'weibo');
  assert.equal(note.text, text);
  assert.deepEqual(note.inlineHashtags, ['AI开放日', '校园', '开放日']);
  assert.deepEqual(socialDeliveryText(note), {
    title: '',
    body: '（#ＡＩ开放日#）参见 https://example.test/post#校园。\\#校园与 ##校园保留。#校园摄影不截断。#开放日##校园#\n\n#待发布#',
  });
  assert.equal(withTopics(socialDeliveryText(note).body, hashtags, 'weibo'), note.body);
  assert.equal(withTopics('查看 #开放日，欢迎报名。', ['开放日'], 'xiaohongshu'), '查看 #开放日，欢迎报名。');
  assert.deepEqual(socialDeliveryText(socialNote({
    title: '人工改过的标题', markdownText: text, extra: { plainBody: true, hashtags: ['待发布'] },
  }, 'xiaohongshu')), { title: '人工改过的标题', body: text + '\n\n#待发布' });
});

test('移除已选话题时保留未选话题的闭合符和后面的普通正文', () => {
  const text = '🎓#迎新#校园，快讯。＃开放日＃校园。#校园#';
  const matches = inlineTopicMatches(text, ['校园']);
  assert.deepEqual(matches.map(({ start, end }) => text.slice(start, end)), ['#校园#']);
  const removed = matches.reverse().reduce((s, { start, end }) => s.slice(0, start) + s.slice(end), text);
  assert.equal(removed, '🎓#迎新#校园，快讯。＃开放日＃校园。');
  for (const platform of ['weibo', 'xiaohongshu']) {
    assert.equal(withTopics('#迎新#校园，快讯', ['校园'], platform),
      '#迎新#校园，快讯\n\n' + (platform === 'weibo' ? '#校园#' : '#校园'));
  }
});

test('相邻话题仅选后一个时，交付和重开都不重复，链接和字面井号保持原样', () => {
  const prefix = '##校园 \\#校园 https://example.test/a#校园，';
  const text = prefix + '#迎新#＃校园＃开始';
  for (const platform of ['weibo', 'xiaohongshu']) {
    const draft = { markdownText: text, extra: { plainBody: true, hashtags: ['校园'] } };
    const note = socialNote(draft, platform);
    assert.deepEqual(note.inlineHashtags, ['校园']);
    const expected = platform === 'weibo' ? prefix + '#迎新##校园#开始' : text;
    assert.equal(socialDeliveryText(note).body, expected);
    assert.equal(socialNote(editSocialNote(draft, note, {}), platform).body, expected);
    assert.deepEqual(inlineTopicMatches(text, note.hashtags).map(m => m.start), [text.indexOf('＃校园')]);
  }
});

test('粘贴相邻的完整话题时分别添加，保留话题内空格并去重', () => {
  assert.deepEqual(parseTopics('#迎新##AI 交流＃＃校园＃，迎新'), ['迎新', 'AI 交流', '校园']);
});

test('开放话题后的正文、转义符和双井号不吞掉下一个完整话题', () => {
  const text = '#活动 欢迎参加#招新#。\\#示例#招新#。##示例#招新#';
  assert.equal(withTopics(text, ['活动', '招新'], 'weibo'), text.replace('#活动 ', '#活动# '));
  assert.equal(withTopics(text, ['活动', '招新'], 'xiaohongshu'), text);
  assert.equal(inlineTopicMatches(text, ['活动', '招新']).length, 4);
  assert.deepEqual(inlineTopicMatches('#AI 交流#校园，快讯', ['AI', '校园']), []);
});

test('带 [话题] 的闭合标记不借用正文，保留表情、换行和标记原文', () => {
  const marker = '#迎新[话题]#';
  const text = '🎓👩‍🎓\r\n\r\n' + marker + '校园，欢迎！\n📷 [话题] 说明\n';
  assert.deepEqual(inlineTopicMatches(text, ['校园']), []);
  for (const hashtags of [['迎新'], parseTopics(marker)]) {
    const matches = inlineTopicMatches(text, hashtags);
    assert.deepEqual(matches.map(m => text.slice(m.start, m.end)), [marker]);
    assert.equal(matches[0].closed, true);
    for (const platform of ['weibo', 'xiaohongshu']) {
      const note = socialNote({ markdownText: text, extra: { plainBody: true, hashtags } }, platform);
      assert.equal(note.text, text);
      assert.equal(socialDeliveryText(note).body, text);
      assert.deepEqual(note.insertedClosers, []);
      assert.equal(restoreSocialDeliveryText(note, platform, text.replace(/\r\n/g, '\n')).text, text);
    }
  }
});

test('全角空格、相邻标记与表情均保留，换行不能拼成话题', () => {
  const text = '📢#AI\u3000交流[话题]##开放日#✨\n#AI\n交流[话题]#';
  const tags = ['AI 交流', '开放日'];
  assert.deepEqual(inlineTopicMatches(text, tags).map(m => text.slice(m.start, m.end)),
    ['#AI\u3000交流[话题]#', '#开放日#']);
  assert.equal(withTopics(text, tags, 'weibo'), text);
  assert.deepEqual(inlineTopicMatches('#AI\u3000交流#校园，', ['校园']), []);
  assert.equal(withTopics('#活动 欢迎参加#招新[话题]#', ['活动', '招新'], 'weibo'),
    '#活动# 欢迎参加#招新[话题]#');
});

test('delivery text restores only a matching draft and preserves a deleted footer', () => {
  for (const platform of ['xiaohongshu', 'weibo']) {
    const text = '# Markdown 标题留在正文\n\n（#活动）。';
    const note = socialNote({
      title, markdownText: text, extra: { plainBody: true, hashtags: ['活动', '专题报道', 'AI 交流'] },
    }, platform);
    assert.deepEqual(restoreSocialDeliveryText(note, platform, note.body.replace(/\n/g, '\r\n')),
      { title: note.title, text, hashtags: ['活动', '专题报道', 'AI 交流'] });
    const tag = name => '#' + name + (platform === 'weibo' ? '#' : '');
    assert.deepEqual(restoreSocialDeliveryText(note, platform, note.body.replace(tag('专题报道') + ' ', '')),
      { title: note.title, text, hashtags: ['活动', 'AI 交流'] });
    assert.deepEqual(restoreSocialDeliveryText(note, platform, note.body.split('\n\n').slice(0, -1).join('\n\n')),
      { title: note.title, text, hashtags: ['活动'] });
    assert.equal(restoreSocialDeliveryText(note, platform, '# 另一篇 Markdown 标题\n\n' + tag('专题报道')), null);
    assert.equal(restoreSocialDeliveryText(note, platform, note.body.replace(tag('专题报道'), tag('已删旧话题'))), null);
  }
});
