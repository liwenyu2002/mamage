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

const { editSocialNote, notePhotos, restoreSocialDeliveryText, socialDeliveryText, socialNote, withTopics } = load('src/utils/socialNote.js');
const photo = id => ({ id, url: `/api/image/${id}.jpg` });
const ids = photos => photos.map(item => item.id);
const title = '校园摄影挑战';
const text = '欢迎同学们提交作品。';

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

test('an AI result photo is resolved before the unrelated 30-photo selection', () => {
  const selection = Array.from({ length: 30 }, (_, index) => photo(index + 1));
  const draft = { markdownText: '![现场](PHOTO:31)', photos: [photo(31)],
    extra: { photoCoverage: { selected: 1, included: 1 } } };
  assert.deepEqual(ids(notePhotos(draft, selection)), [31]);
  assert.deepEqual(notePhotos({ ...draft, photos: [] }, selection), []);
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
