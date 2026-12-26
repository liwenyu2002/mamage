const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { test } = require('node:test');
const babel = require('@babel/core');

const modules = new Map();
function load(filename) {
  const file = path.resolve(__dirname, '..', filename);
  if (modules.has(file)) return modules.get(file).exports;
  const instance = new Module(file, module);
  modules.set(file, instance);
  instance.filename = file;
  instance.paths = Module._nodeModulePaths(path.dirname(file));
  instance.require = name => name.startsWith('.')
    ? load(path.resolve(path.dirname(file), path.extname(name) ? name : name + '.js')) : require(name);
  instance._compile(babel.transformSync(fs.readFileSync(file, 'utf8'), {
    filename: file, configFile: false, babelrc: false,
    presets: [[require.resolve('@babel/preset-env'), { targets: { node: 'current' } }]],
  }).code, file);
  return instance.exports;
}

const { manuscriptTopics, normalizeManuscriptHandoff } = load('src/utils/manuscriptHandoff.js');
const { freezeContent } = load('src/utils/wechatWorkflow.js');
const { editorDocument, editorPhotoGroups } = load('src/utils/newsEditorModel.js');
const photo = (id, fields = {}) => ({ id, url: `/api/image/${id}.jpg`, ...fields });
const imageCards = result => freezeContent(result).source.doc.filter(block => block.type === 'imageCard');

test('social delivery order becomes editable WeChat image blocks with authored captions', () => {
  const result = normalizeManuscriptHandoff({
    markdown: '两张配图随正文转移。',
    photos: [{ id: 2, caption: '第二张 [现 场]', altText: '会场画面' }, photo(1, { caption: '', description: '不应用作图题' })],
    selectedPhotos: [photo(1), photo(2, { url: '/api/image/1.jpg' }), photo(3)],
    deliveryPhotoIds: ['2', 1, '2'],
    appendUnplaced: true,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.photos.map(item => item.id), [2, 1]);
  assert.ok(result.markdown.startsWith('两张配图随正文转移。\n\n'));
  const groups = editorPhotoGroups(editorDocument(result.markdown));
  assert.equal(groups.flatMap(group => group.items).length, 2, 'the writer recognizes real image blocks');
  assert.deepEqual(imageCards(result).map(block => [block.photoId, block.caption, block.altText]), [
    [2, '第二张 [现 场]', '会场画面'], [1, '', undefined],
  ]);
});

test('references across unlimited candidate pools win before the transfer limit', () => {
  const selectedPhotos = Array.from({ length: 30 }, (_, index) => photo(index + 1));
  const result = normalizeManuscriptHandoff({
    markdown: '![末张提前](PHOTO:31)\n\n![另一张](/api/image/1.jpg)\n\n![重复位置](PHOTO:31)',
    photos: [photo(31)], selectedPhotos, limit: 2,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.photos.map(item => item.id), [31, 1]);
  assert.deepEqual(imageCards(result).map(block => [block.photoId, block.caption]), [
    [31, '末张提前'], [1, '另一张'], [31, '重复位置'],
  ]);
});

test('explicit empty delivery leaves hand-removed attachments out and retains real body references', () => {
  const markdown = '已经手动清空照片。\n\n```md\n![示例](PHOTO:2)\n```';
  assert.deepEqual(normalizeManuscriptHandoff({
    markdown, photos: [photo(1)], selectedPhotos: [photo(2)], deliveryPhotoIds: [], appendUnplaced: true,
  }), { ok: true, markdown, photos: [] });
  const stillReferenced = normalizeManuscriptHandoff({
    markdown: '![仍在正文](PHOTO:1)', photos: [photo(1), photo(2)], deliveryPhotoIds: [], appendUnplaced: true,
  });
  assert.deepEqual(imageCards(stillReferenced).map(block => block.photoId), [1]);
});

test('only unplaced delivery photos are appended, leaving existing references and captions in place', () => {
  const markdown = '正文。\n\n![正文图题](/api/image/2.jpg)\n\n结尾。';
  const result = normalizeManuscriptHandoff({
    markdown, photos: [photo(1, { caption: '随稿图题' }), photo(2, { caption: '不能覆盖正文图题' }), photo(3)],
    deliveryPhotoIds: [1, 2], appendUnplaced: true,
  });
  assert.ok(result.markdown.startsWith(markdown + '\n\n'));
  assert.deepEqual(imageCards(result).map(block => [block.photoId, block.caption]), [[2, '正文图题'], [1, '随稿图题']]);
});

test('overflow rejects the whole transfer without truncating, for references and for delivery photos', () => {
  const photos = Array.from({ length: 31 }, (_, index) => photo(index + 1));
  for (const options of [
    { markdown: photos.map(item => `![图](PHOTO:${item.id})`).join('\n\n') },
    { markdown: '社会平台稿件。', deliveryPhotoIds: photos.map(item => item.id), appendUnplaced: true },
  ]) {
    assert.deepEqual(normalizeManuscriptHandoff({ ...options, photos }), {
      ok: false, code: 'PHOTO_LIMIT_EXCEEDED', count: 31, limit: 30,
      message: '这份稿件需要转入 31 张照片，目标最多支持 30 张。请减少配图后再转稿。',
    });
  }
});

test('unavailable internal photos are reported while external images and examples are preserved', () => {
  assert.deepEqual(normalizeManuscriptHandoff({ markdown: '![遗失的照片](PHOTO:12)' }), {
    ok: false, code: 'PHOTO_UNAVAILABLE', photoIds: ['12'],
    message: '有 1 张配图缺少可用地址，请重新选图后再转稿。',
  });
  const markdown = '![外部图题](https://images.example.test/open.jpg)\n\n`![示例](PHOTO:8)`';
  assert.deepEqual(normalizeManuscriptHandoff({ markdown, selectedPhotos: [photo(8)] }),
    { ok: true, markdown, photos: [] });
});

test('caption edits and explicit removals survive a social cover change and return to WeChat', () => {
  const first = normalizeManuscriptHandoff({
    markdown: '![甲 & 乙 \\[对话\\]](PHOTO:2)\n\n![](/api/image/1.jpg)\n\n![再次使用](PHOTO:2)',
    photos: [photo(1, { caption: '旧图题' }), photo(2, { caption: '旧标题', description: '不应用作图题' })],
  });
  assert.equal(first.ok, true);
  assert.deepEqual(first.photos.map(p => [p.id, p.caption]), [[2, '甲 & 乙 [对话]'], [1, '']]);
  const second = normalizeManuscriptHandoff({ photos: first.photos, deliveryPhotoIds: [1, 2], appendUnplaced: true });
  assert.deepEqual(imageCards(second).map(p => [p.photoId, p.caption]), [[1, ''], [2, '甲 & 乙 [对话]']]);
});

test('handoff topics keep the supplied order, with an explicit empty list overriding legacy metadata', () => {
  const legacy = { extra: { hashtags: ['旧话题'] } };
  assert.deepEqual(manuscriptTopics(legacy), ['旧话题']);
  assert.deepEqual(manuscriptTopics({ ...legacy, hashtags: ['第二话题', '第一话题'] }), ['第二话题', '第一话题']);
  assert.deepEqual(manuscriptTopics({ ...legacy, hashtags: [] }), []);
  assert.equal(manuscriptTopics({}), undefined);
});
