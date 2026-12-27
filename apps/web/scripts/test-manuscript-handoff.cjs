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

const { manuscriptAvailability, manuscriptTopics, normalizeManuscriptHandoff } = load('src/utils/manuscriptHandoff.js');
const { includeLayoutCover, layoutCoverChoices, layoutManuscriptSource, matchesLayoutCover } = load('src/wechat/layoutManuscriptTransfer.js');
const { coverIdentity, setCoverSlot } = load('src/wechat/coverIdentity.js');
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

const card = (id, caption, fields = {}) => ({ kind: 'styled', type: 'imageCard', photoId: id,
  src: photo(id).url, caption, ...fields });
const handoff = (layout, target) => normalizeManuscriptHandoff({
  markdown: layout.markdownText, photos: layout.photos, target,
});

test('同图同图题按首次位置合并，排版和新闻稿共用提示，不重写源稿或正文图位', () => {
  const doc = [card(2, '会场'), card(1, '发言'), card(2, '会场'), card(2, '会场')];
  const before = structuredClone(doc);
  const source = layoutManuscriptSource({ doc }).read();
  assert.equal(source.repeatedPhotos, false);
  assert.equal(source.photoReview.count, 2);
  assert.match(source.photoReview.message, /首次/);
  const body = '开头![会场](PHOTO:2)图后\n\n![发言](PHOTO:1)\n\n中段![会场](/api/image/2.jpg)仍在\n\n![会场](PHOTO:2)末段';
  const photos = [photo(1), photo(2, { caption: '旧图题' })];
  const original = structuredClone(photos);
  const article = normalizeManuscriptHandoff({ markdown: body, photos, target: 'social', limit: 2 });
  for (const result of [article, handoff(source, 'social')]) {
    assert.equal(result.ok, true);
    assert.deepEqual(result.photoReview, source.photoReview);
    assert.deepEqual(result.photos.map(p => [p.id, p.caption]), [[2, '会场'], [1, '发言']]);
    assert.deepEqual(imageCards(result).map(p => p.photoId), [2, 1, 2, 2]);
  }
  assert.equal(article.markdown.replaceAll('/api/image/2.jpg#mamage-photo=2', 'PHOTO:2')
    .replaceAll('/api/image/1.jpg#mamage-photo=1', 'PHOTO:1'), body);
  assert.deepEqual(doc, before);
  assert.deepEqual(photos, original);
});

test('各处图题冲突含主动留空时拦截社交合并，图文保留各处图题', () => {
  for (const [first, last] of [
    [card(2, '开场'), card(2, '闭幕')],
    [card(2, ''), card(2, '闭幕')],
    [card(2, '开场'), card(2, '')],
  ]) {
    const source = layoutManuscriptSource({ doc: [first, card(1, '中间'), last] }).read();
    assert.equal(source.repeatedPhotos, true);
    const blocked = handoff(source, 'social');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'PHOTO_TEXT_CONFLICT');
    assert.equal(blocked.message, source.photoReview.message);
    assert.match(blocked.message, /图题|图片说明/);
    const article = handoff(source, 'article');
    assert.deepEqual(imageCards(article).map(p => p.caption), [first.caption, '中间', last.caption]);
  }
  const news = normalizeManuscriptHandoff({ markdown: '前![](PHOTO:2)后\n\n另![有字](PHOTO:2)一段',
    photos: [photo(2)], target: 'social' });
  assert.equal(news.code, 'PHOTO_TEXT_CONFLICT');
});

test('图文可分别保存图题，但不能拿第一处图片说明覆盖其他位置的说明', () => {
  const doc = [card(1, '开场', { altText: '第一处说明' }), card(1, '闭幕', { altText: '第二处说明' })];
  const source = layoutManuscriptSource({ doc }).read();
  assert.equal(source.repeatedPhotos, true);
  for (const target of ['article', 'social', undefined]) {
    const result = handoff(source, target);
    assert.equal(result.ok, false);
    assert.equal(result.message, source.photoReview.message);
    assert.match(result.message, /图片说明/);
  }
  const same = layoutManuscriptSource({ doc: [doc[0], { ...doc[1], altText: doc[0].altText }] }).read();
  assert.deepEqual(imageCards(handoff(same, 'article')).map(p => [p.caption, p.altText]),
    [['开场', '第一处说明'], ['闭幕', '第一处说明']]);
});

test('预览地址相同也不能把两张不同原片合成一张', () => {
  const photos = [photo(1, { fullUrl: '/full?v=1' }), photo(1, { fullUrl: '/full?v=2' })];
  const source = layoutManuscriptSource({ doc: [card(1, '现场'), card(1, '现场')], sourceDocument: { photos } }).read();
  assert.equal(source.code, 'PHOTO_VERSION_CONFLICT');
  const markdown = '![现场](PHOTO:1)\n\n![现场](PHOTO:1)';
  for (const pool of [photos, [photo(1), ...photos]]) {
    const result = normalizeManuscriptHandoff({ markdown, photos: pool, target: 'social' });
    assert.equal(result.code, source.code);
    assert.equal(result.message, source.message);
  }
});

test('同编号不同版本不能复用第一张原片，相同地址的不同编号不合并', () => {
  const versions = [photo(2, { url: '/image?version=1' }), photo(2, { url: '/image?version=2' })];
  const source = layoutManuscriptSource({ doc: versions.map(p => card(2, '会场', { src: p.url })) }).read();
  for (const markdown of ['![甲](PHOTO:2)\n\n![乙](PHOTO:2)', '![甲](/image?version=1)\n\n![乙](/image?version=2)']) {
    for (const target of ['social', 'article']) {
      const result = normalizeManuscriptHandoff({ markdown, photos: versions, target });
      assert.equal(result.code, 'PHOTO_VERSION_CONFLICT');
      assert.equal(result.message, source.message);
      assert.match(result.message, /不同版本/);
      assert.equal(result.photos, undefined);
    }
  }
  const shared = normalizeManuscriptHandoff({ markdown: '![甲](PHOTO:1)\n\n![乙](PHOTO:2)',
    photos: [photo(1), photo(2, { url: photo(1).url })], target: 'social' });
  assert.deepEqual(shared.photos.map(p => p.id), [1, 2]);
  assert.equal(shared.photoReview, undefined);
});

test('仅正文真实图位参与重复判断，未使用的版本、重复交付编号和代码样例不计入', () => {
  const result = normalizeManuscriptHandoff({ markdown: '![会场](PHOTO:1)\n\n`![代码](PHOTO:1)`',
    photos: [photo(1), photo(2), photo(2, { url: '/other' })], target: 'social',
    deliveryPhotoIds: [1, 1], appendUnplaced: true });
  assert.equal(result.ok, true);
  assert.equal(result.photoReview, undefined);
  assert.deepEqual(result.photos.map(p => p.id), [1]);
});

test('目标后选时仍复核已解析的正文，纯文字里的图片例子不当作配图', t => {
  // This test exercises availability and the real image parser without a DOM renderer.
  t.mock.method(load('src/utils/newsPlainText.js'), 'newsPlainText', () => '正文');
  for (const [second, edit] of [['首图', true], ['另一处的文字', false], ['', false]]) {
    const { markdown, photos } = normalizeManuscriptHandoff({
      markdown: '甲![首图](PHOTO:1)乙\n\n丙![' + second + '](PHOTO:1)丁', photos: [photo(1)],
    });
    const incoming = { markdown, photos, target: 'social' };
    const result = manuscriptAvailability(incoming);
    assert.equal(result.edit, edit);
    assert.equal(result.material, true);
    assert.equal(result.photoReview.code, edit ? 'PHOTO_REPEATED' : 'PHOTO_TEXT_CONFLICT');
    assert.match(result.photoReview.message, edit ? /首次/ : /图题/);
    assert.equal(manuscriptAvailability({ ...incoming, target: 'article' }).edit, true);
    assert.equal(manuscriptAvailability({ ...incoming, plain: true }).photoReview, undefined);
  }
});

test('封面复用正文图时不伪造空图题冲突，也不覆盖正文图题', t => {
  t.mock.method(load('src/utils/newsPlainText.js'), 'newsPlainText', () => '正文');
  const article = normalizeManuscriptHandoff({ markdown: '![发言](PHOTO:2)\n\n![会场](PHOTO:1)',
    photos: [photo(1, { fullUrl: '/original', altText: '现场说明' }), photo(2)] });
  const originalUrl = '/api/image/1.jpg?ma=renewed&original=1';
  const covered = includeLayoutCover(article, photo(1, { caption: '旧题', altText: '旧说明' }), { originalUrl });
  const review = manuscriptAvailability({ ...covered, markdown: '正文', plain: true, target: 'social' });
  assert.equal(review.edit, true);
  assert.equal(covered.photos[0].caption, '会场');
  assert.equal(covered.photos[0].fullUrl, originalUrl + '#mamage-photo=1');
  assert.equal(covered.photos[0].altText, '现场说明');
  assert.ok(covered.markdown.endsWith(article.markdown));
  for (const replacement of [photo(1, { url: '/other' }), photo(1, { url: '/api/image/1.jpg?v=2' })]) {
    const conflict = includeLayoutCover(article, replacement);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'PHOTO_VERSION_CONFLICT');
    assert.equal(manuscriptAvailability({ ...conflict, target: 'social' }).edit, false);
    assert.deepEqual(conflict.photos, article.photos);
    assert.equal(conflict.markdown, article.markdown);
  }
  assert.deepEqual(article.photos.map(p => p.id), [2, 1]);
});

test('封面身份独立于裁切和短签名，拒绝冲突标记并保持大小槽独立', () => {
  const origin = 'https://fixture.invalid';
  const src = '/api/image/7.jpg?v=1&ma=old#mamage-photo=7';
  const crop = 'data:image/png;base64,Y3JvcA==';
  assert.deepEqual(coverIdentity(src, '8'), { id: null, conflict: true });
  assert.deepEqual(coverIdentity(src + '&mamage-photo=7', '7'), { id: null, conflict: true });
  assert.equal(coverIdentity(crop, '9007199254740992').id, null);
  assert.equal(coverIdentity(crop, '1e2').id, null);
  const meta = setCoverSlot(setCoverSlot({}, 'coverBig', crop, 7), 'coverSmall', src, 7);
  const [big, small] = layoutCoverChoices({ doc: [], meta });
  assert.equal(big.id, 7);
  assert.equal(big.cropped, true);
  assert.equal(matchesLayoutCover(big, photo(7), origin), true);
  assert.equal(matchesLayoutCover(big, photo(8), origin), false);
  assert.equal(matchesLayoutCover(small, photo(7, { url: '/api/image/7.jpg?v=1&ma=new' }), origin), true);
  assert.equal(matchesLayoutCover(small, photo(7, { url: '/api/image/7.jpg?v=2&ma=new' }), origin), false);
  assert.deepEqual(setCoverSlot(meta, 'coverBig', '', 7), { coverBig: '', coverSmall: src, coverSmallPhotoId: '7' });
  assert.equal(layoutCoverChoices({ doc: [], meta: { coverBig: crop } })[0].id, null);
});

test('排版稿同图有多份历史说明时保留各处说明，以画布上实际填写的内容为准', () => {
  const sourceDocument = { photos: [photo(1, { altText: '甲' }), photo(1, { altText: '乙' })] };
  const doc = [card(1, '图'), card(1, '图', { src: photo(1).url + '#mamage-photo=1' })];
  const source = layoutManuscriptSource({ doc, sourceDocument }).read();
  assert.deepEqual(source.photos.map(p => p.altText), ['甲', '乙']);
  assert.equal(handoff(source, 'social').code, 'PHOTO_TEXT_CONFLICT');
  const cleared = layoutManuscriptSource({ doc: doc.map(block => ({ ...block, altText: '' })), sourceDocument }).read();
  assert.equal(handoff(cleared, 'social').photos[0].altText, '');
});

test('正文混用占位符和编辑器标记时仍核对图题，标记不能替陌生地址认领图库编号', () => {
  const options = { photos: [photo(1)], target: 'social', reportUnlinkedImages: true };
  const check = url => normalizeManuscriptHandoff({ ...options, markdown: '![初次](PHOTO:1)\n\n![再次](' + url + '#mamage-photo=1)' });
  assert.equal(check(photo(1).url).code, 'PHOTO_TEXT_CONFLICT');
  assert.equal(check('/unknown').unlinkedImages, 1);
});

test('第三处才出现的不同说明要定位准确，不能借用已被替换的旧原片', () => {
  const doc = [card(1, '图'), card(1, '图'), card(1, '图', { altText: '只在第三处写的说明' })];
  const sourceDocument = { photos: [photo(1, { url: '/old', fullUrl: '/old-original', altText: '旧图说明' })] };
  const source = layoutManuscriptSource({ doc, sourceDocument }).read();
  assert.equal(source.photos[0].fullUrl, undefined);
  assert.equal(source.photos[0].altText, undefined);
  assert.match(source.photoReview.message, /1、3/);
  assert.equal(handoff(source, 'social').message, source.photoReview.message);
  assert.equal(sourceDocument.photos[0].fullUrl, '/old-original');
  const mismatch = layoutManuscriptSource({ doc: [card(2, '图', { src: '/old' })], sourceDocument }).read();
  assert.match(mismatch.message, /编号和图片地址不一致/);
});

test('社交稿重新选图只补同编号同原片的作者图题，保留主动留空与重新核对的图库记录', () => {
  const { restoreManuscriptCaptions } = load('src/utils/manuscriptHandoff.js');
  const original = photo(7, { manuscriptCaption: '图题', altText: '现场说明', description: '过期的图库说明' });
  const current = photo(7, { url: original.url + '#mamage-photo=7', description: '最新图库说明' });
  const [restored] = restoreManuscriptCaptions([current], [original]);
  assert.deepEqual(restored, { ...current, caption: '图题', manuscriptCaption: '图题', altText: '现场说明' });
  assert.equal(current.caption, undefined);
  for (const candidate of [photo(7, { caption: '' }), photo(7, { caption: '改题' }),
    photo(8, { url: original.url }), photo(7, { url: original.url + '?v=2' }), photo(7, { fullUrl: '/other' })]) {
    assert.deepEqual(restoreManuscriptCaptions([candidate], [original]), [candidate]);
  }
  assert.deepEqual(restoreManuscriptCaptions([current], [original, photo(7)]), [current]);
  assert.deepEqual(restoreManuscriptCaptions([current], [photo(7, { caption: '图库默认图题' })]), [current]);
});

test('正文和候选池同号时以已核对的正文图为准，不能把候选地址替换为另一版本', () => {
  const input = { target: 'social', photos: [photo(1)], selectedPhotos: [photo(1, { url: '/other' })] };
  const own = normalizeManuscriptHandoff({ ...input, markdown: '![图](PHOTO:1)\n\n![图](/api/image/1.jpg)' });
  assert.equal(own.ok, true);
  assert.equal(own.photos[0].url, photo(1).url);
  const other = normalizeManuscriptHandoff({ ...input, markdown: '![图](/other)\n\n![图](/other)' });
  assert.equal(other.code, 'PHOTO_VERSION_CONFLICT');
  const marked = layoutManuscriptSource({ doc: [card(1, '图'), card(1, '图', {
    src: photo(1).url + '#mamage-photo=1',
  })] }).read();
  assert.equal(marked.photoReview.code, 'PHOTO_REPEATED');
  assert.equal(handoff(marked, 'social').ok, true);
});
