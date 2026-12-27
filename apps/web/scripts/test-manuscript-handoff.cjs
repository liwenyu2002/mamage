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

test('选段保留缩进、全角空行和相邻段间距，跨搜索按原序取用', () => {
  const { excerptRows, selectedExcerpt } = load('src/utils/newsExcerpt.js');
  const body = '　　报名通知\r\n　\r\n内部备注\r\n \t\r\n\r\n　　报名通知\n\n';
  const rows = excerptRows(body);
  assert.deepEqual(rows.map(row => row.text), ['　　报名通知', '内部备注', '　　报名通知']);
  const select = (...indices) => selectedExcerpt(body, rows, new Set(indices));
  assert.equal(select(0), '　　报名通知');
  assert.equal(select(2, 0), '　　报名通知\n\n　　报名通知');
  assert.equal(select(2, 1), '内部备注\r\n \t\r\n\r\n　　报名通知');
  assert.equal(select(2, 0, 1), body);
  assert.equal(select(), '');
});

test('追加保留已有空行，按后端 UTF-16 长度计算分隔符和表情', () => {
  const { appendExcerpt } = load('src/utils/newsExcerpt.js');
  for (const tail of ['\n\n', '\n\n\n', '\r\n　\r\n', '\n \t\n']) {
    assert.equal(appendExcerpt('原稿' + tail, '　更新'), '原稿' + tail + '　更新');
  }
  assert.equal(appendExcerpt('', '　开头'), '　开头');
  assert.equal(appendExcerpt('原稿\n', '更新'), '原稿\n\n更新');
  const body = '甲'.repeat(19997) + '\n\n';
  assert.equal(appendExcerpt(body, '乙').length, 20000);
  assert.equal(appendExcerpt(body, '🎓').length, 20001);
});

test('微博转小红书再转回时，相邻行内话题不重复追加到文末', () => {
  const { socialNote } = load('src/utils/socialNote.js');
  const text = '#迎新##校园#开始';
  const hashtags = ['校园', '迎新', '报名'];
  let source = { text, hashtags };
  for (const platform of ['weibo', 'xiaohongshu', 'weibo']) {
    source = socialNote({ markdownText: source.text,
      extra: { plainBody: true, hashtags: manuscriptTopics(source) } }, platform);
    assert.deepEqual(source.inlineHashtags, ['校园', '迎新']);
    assert.equal(source.body, text + (platform === 'weibo' ? '\n\n#报名#' : '\n\n#报名'));
  }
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

test('社交稿重选调序只换图库签名，转稿仍用新授权地址和手写图题', t => {
  const previous = global.window;
  global.window = { location: { origin: 'http://localhost' } };
  t.after(() => { if (previous === undefined) delete global.window; else global.window = previous; });
  const { restoreManuscriptCaptions } = load('src/utils/manuscriptHandoff.js');
  const signed = (id, version) => photo(id, { url: '/api/image/' + id + '?v=2&ma=' + version });
  const old = normalizeManuscriptHandoff({ markdown: '![交流](PHOTO:7)\n\n![合影](PHOTO:9)',
    photos: [signed(7, 'old'), signed(9, 'old')].map(p => ({ ...p, photographerName: '旧署名' })) });
  const ordered = [9, 7].map(id => signed(id, 'current'));
  const checked = restoreManuscriptCaptions(ordered, old.photos);
  const sent = normalizeManuscriptHandoff({ photos: checked, deliveryPhotoIds: [9, 7], appendUnplaced: true });
  assert.deepEqual(imageCards(sent).map(p => [p.photoId, p.caption]), [[9, '合影'], [7, '交流']]);
  assert.deepEqual(sent.photos.map(p => p.url), ordered.map(p => p.url));
  assert.doesNotMatch(JSON.stringify(sent), /ma=old|旧署名/);
  for (const url of ['/api/image/9?v=3&ma=current', '/api/image/9?v=2&ma=current&original=1',
    '/api/image/9?v=2&ma=current#mamage-photo=8', '/outside?v=2&ma=current']) {
    assert.deepEqual(restoreManuscriptCaptions([photo(9, { url })], old.photos), [photo(9, { url })]);
  }
});

test('旧稿只有手写图题时转回图文稿带入原文，主动清空的图题不回填', () => {
  const result = normalizeManuscriptHandoff({ deliveryPhotoIds: [9, 7], appendUnplaced: true,
    photos: [photo(7, { caption: '', manuscriptCaption: '旧图题' }), photo(9, { manuscriptCaption: '封面手写' })] });
  assert.deepEqual(imageCards(result).map(p => [p.photoId, p.caption]), [[9, '封面手写'], [7, '']]);
});

test('满额素材外手动插入的照片随正文保存，同批接稿后仍能按正文顺序转出', () => {
  const { retainArticlePhotos, retainSiblingPhotos } = load('src/utils/manuscriptHandoff.js');
  const pool = Array.from({ length: 30 }, (_, i) => photo(i + 1));
  const body = { markdownText: '![首图](/api/image/31.jpg)\n\n![旧稿手写](PHOTO:2)', photos: [] };
  const added = retainArticlePhotos(body, [photo(31)]);
  assert.deepEqual(added.photos.map(p => p.id), [31]);
  const channels = { report_brief: added, press_release: { title: '正在替换' },
    weibo: { markdownText: '快讯', photos: [photo(9)], extra: { deliveryPhotoIds: [3, 9] } },
    xiaohongshu: { markdownText: '纯文字', photos: [], extra: { deliveryPhotoIds: [] } } };
  const kept = retainSiblingPhotos(channels, 'press_release', pool);
  assert.equal(kept.press_release, channels.press_release);
  assert.deepEqual(kept.weibo.photos.map(p => p.id), [3, 9]);
  assert.equal(kept.xiaohongshu, channels.xiaohongshu);
  const reopened = JSON.parse(JSON.stringify(kept.report_brief));
  const sent = normalizeManuscriptHandoff({ markdown: reopened.markdownText, photos: reopened.photos,
    deliveryPhotoIds: [], reportUnlinkedImages: true });
  assert.equal(sent.ok, true);
  assert.equal(sent.unlinkedImages, undefined);
  assert.deepEqual(sent.photos.map(p => [p.id, p.manuscriptCaption]), [[31, '首图'], [2, '旧稿手写']]);
  assert.deepEqual(body.photos, []);
  assert.deepEqual(added.photos.map(p => p.id), [31]);
  const full = retainArticlePhotos({ ...body, photos: pool }, [photo(31)]);
  assert.equal(full.photos.length, 30);
  assert.deepEqual(full.photos.slice(0, 2).map(p => p.id), [31, 2]);
  const unlinked = { markdownText: '![未关联](/other#mamage-photo=31)\n\n`![示例](PHOTO:31)`' };
  assert.equal(retainArticlePhotos(unlinked, [photo(31)]), unlinked);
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

test('小红书转稿只传独立原片，保留终稿图卡文字，隔离底图、本机文件和待确认话题', () => {
  const { prepareTransfer } = load('src/utils/manuscriptHandoff.js');
  const { socialNote } = load('src/utils/socialNote.js');
  const xhsPages = [
    { kind: 'card', id: 'card-cover', title: '校园', body: '活动预告\n现场体验', theme: 'paper', photoIds: [64, 13] },
    { kind: 'local', id: 'never-send', name: '私有海报.jpg', mime: 'image/jpeg', size: 20 },
    { kind: 'photo', photoId: 21 },
    { kind: 'card', id: 'card-next', title: '安排', body: '九点集合\n/api/image/64\n![私密](PHOTO:64)', theme: 'ink', photoIds: [] },
    { kind: 'photo', photoId: 13 },
  ];
  const photos = [photo(64), photo(13), photo(21), photo(45)];
  const content = { title: '校园', markdownText: '活动预告', pendingTopic: '未提交',
    extra: { xhsPages, plainBody: true, deliveryPhotoIds: [64, 13, 21], hashtags: ['体验'] } };
  const source = 'xiaohongshu';
  const note = socialNote(content, source, photos);
  const data = { source, content, note, photos };
  assert.equal(prepareTransfer({ ...data, open: false }), null);
  const result = prepareTransfer({ ...data, open: true });
  const text = '活动预告\n\n现场体验\n\n安排\n九点集合';
  assert.equal(result.social.draft.markdown, text);
  assert.deepEqual(result.social.draft.hashtags, ['体验']);
  assert.deepEqual(result.video.draft, { name: '小红书笔记', title: '校园', text });
  for (const { draft } of [result.social, result.article]) {
    assert.deepEqual(draft.photos.map(p => p.id), [21, 13]);
    assert.equal(draft.text, text);
  }
  assert.deepEqual(imageCards(result.article.draft).map(block => block.photoId), [21, 13]);
  assert.doesNotMatch(JSON.stringify(result), /card-cover|card-next|never-send|私有|私密|未提交|image\/(64|45)|xhsPages/);
});

test('无正文图卡可直接转稿和从本机选段，只有本机图片时不生成文案', t => {
  const { prepareTransfer } = load('src/utils/manuscriptHandoff.js');
  const { socialNote } = load('src/utils/socialNote.js');
  const { currentManuscriptSources, currentVideoSources } = load('src/utils/videoManuscripts.js');
  const { newsDraftKey } = load('src/utils/newsWriterState.js');
  const source = 'xiaohongshu';
  const local = { kind: 'local', id: 'private-key', name: '内部名单.png', mime: 'image/png', size: 23 };
  const card = { kind: 'card', id: 'hidden', theme: 'paper', title: '行程', body: '上车\nfile:///tmp/fixture.png', photoIds: [] };
  const content = { title: '', markdownText: '', extra: { plainBody: true, hashtags: [], xhsPages: [local, card] } };
  const previous = global.localStorage;
  global.localStorage = { getItem: key => key === newsDraftKey(11, 12, source)
    ? JSON.stringify({ channelContent: { [source]: content }, topicDrafts: { [source]: '待确认' } }) : null };
  t.after(() => { if (previous === undefined) delete global.localStorage; else global.localStorage = previous; });
  const transfer = () => prepareTransfer({ source, content, note: socialNote(content, source), open: true, photos: [photo(12)] });
  const expected = '行程\n上车';
  const result = transfer();
  for (const target of ['article', 'social', 'video']) assert.equal(result[target].draft.text, expected);
  assert.deepEqual(result.social.draft.photos, []);
  assert.deepEqual(currentManuscriptSources(11, 12, 'weibo').map(row => row.body), [expected]);
  assert.deepEqual(currentVideoSources(11, 12).map(row => row.body), [expected]);
  assert.deepEqual(currentVideoSources(11, 13), []);
  content.extra.xhsPages = [local];
  assert.deepEqual(currentVideoSources(11, 12), []);
  assert.deepEqual(transfer(), { article: null, social: null, video: null });
});

test('普通小红书转稿保留原始文字、链接与选图顺序，畸形图卡不回退到底图', () => {
  const { prepareTransfer } = load('src/utils/manuscriptHandoff.js');
  const { socialNote } = load('src/utils/socialNote.js');
  const source = 'xiaohongshu';
  const content = { title: '通知', markdownText: '详见 https://example.org', extra: { plainBody: true, deliveryPhotoIds: [9, 7] } };
  const photos = [photo(7), photo(8), photo(9)];
  const transfer = () => prepareTransfer({ source, content, note: socialNote(content, source, photos), photos, open: true });
  const result = transfer();
  assert.equal(result.video.draft.text, content.markdownText);
  assert.deepEqual(result.article.draft.photos.map(item => item.id), [9, 7]);
  content.extra.xhsPages = [{ kind: 'card', photoIds: [9, 7] }];
  assert.deepEqual(transfer(), {});
});
