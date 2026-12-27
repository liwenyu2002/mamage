const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const babel = require('@babel/core');
const loaded = new Map();
function load(relativePath) {
  const file = path.resolve(__dirname, '..', relativePath);
  if (loaded.has(file)) return loaded.get(file).exports;
  const instance = new Module(file, module);
  loaded.set(file, instance);
  instance.filename = file;
  instance.paths = Module._nodeModulePaths(path.dirname(file));
  instance.require = name => name.startsWith('.')
    ? load(path.relative(path.resolve(__dirname, '..'), path.resolve(path.dirname(file), path.extname(name) ? name : `${name}.js`))) : require(name);
  instance._compile(babel.transformSync(fs.readFileSync(file, 'utf8'), {
    filename: file, presets: [[require.resolve('@babel/preset-env'), { targets: { node: 'current' } }]],
  }).code, file);
  return instance.exports;
}
const { newsDraftKey, importLegacyNewsDraft, formatNewsDate, archiveNewsContent,
  hasNewsSource, newsMaterialReviewInput, canSubmitNewsMaterial, newsMaterialFromForm, restoreNewsForm, recordNewsEdit, stepNewsEdit, NEWS_EDIT_LIMIT,
  splitNewsDraft, withoutActivityReviews } = load('src/utils/newsWriterState.js');
const { pollNewsBatch } = load('src/services/newsBatchPolling.js');
const { normalizeNewsPhoto, mergeNewsPhotos, newsAlbumDefaults } = load('src/utils/newsPhotoSelection.js');
const { wechatDraftKey, wechatAiDraftKey, wechatImportKey, hasWechatDraft } = load('src/utils/wechatDraftState.js');
const { articleBlocks, resolveNewsPhotos, changeArticleBlock, articleBodyMarkdown, withoutImageCaptions, withoutImageGroupMarkers, normalizeReviewCredits, renderDraftArticle } = load('src/utils/newsArticle.js');
const { freezeContent, materializeLayout, templateLayout, contentSignature, workflowKey, addObservedBrandAssets, normalizeLayoutLibrary, mergeContentIntoLayout, layoutToMarkdown, writeLayoutToContent, workflowDraftForStorage } = load('src/utils/wechatWorkflow.js');
const { revisionSource, revisionPhotoReferences, applyRevision, revisionTarget, contextualRevisionTarget, revisionContinuation, REVISION_ACTIONS } = load('src/utils/newsRevision.js');
const { sourceRanges, floatingPosition, editorInsertionGaps } = load('src/utils/newsEditorSelection.js');
const { editorDocument, editorMarkdown, editorSelection, editorPhotoGroups, changeEditorImageGroup, moveEditorPhoto } = load('src/utils/newsEditorModel.js');
const { photoDropPlacement } = load('src/utils/newsEditorPhotoDrag.js');
const { imageGroupMarker, parseImageGroupMarker, MAX_WECHAT_GROUP_PHOTOS } = load('src/utils/newsImageGroups.js');
const { EditorState, TextSelection } = require('prosemirror-state');
const { THEME_PRESETS } = load('src/wechat/themes.js');
const { docToHtmlRaw, createHistory } = load('src/wechat/docModel.js');
const { imageRuns, setImageRunColumns, splitGallery, mergeGallery } = load('src/wechat/imageGroups.js');
const { GALLERY_STYLES, galleryLayoutTree } = load('src/wechat/galleryStyles.js');
const { replaceBlockStyle, styleDropBlock } = load('src/wechat/styleReplacement.js');
const { missingRequiredFields } = load('src/utils/wechatRequiredFields.js');
const { referenceFindings } = load('src/utils/wechatReferences.js');
const { referenceText, usedReferenceSnapshot } = require('../../server/lib/news_reference_provenance');
const { compositionBackupKind, compositionName } = load('src/utils/wechatDraftState.js');

const { toNameList, extractFaceNames } = load('src/utils/photoPeople.js');
const { newsPhotoSupplyLine } = load('src/utils/newsArticle.js');
const { countVisibleChars, normalizeDraftMarkdown } = load('src/utils/newsArticlePreview.js');
test('canvas, preview and exported paragraphs share typography and resolve missing styles consistently', () => {
  const { paragraphTypography, renderWechatHtmlRaw, lookupBlock, DEFAULT_BLOCK_IDS, BUILTIN_BLOCKS_BY_ID } = load('src/wechat/themes.js');
  const body = { fontSize: 17, lineHeight: 1.9, color: '#234567', justify: false, textIndent: true, letterSpacing: 0, paraSpacing: 0 };
  const style = paragraphTypography(body);
  assert.equal(style.letterSpacing, '0px');
  assert.equal(style.marginBottom, '0px');
  const expected = `font-size:${style.fontSize};line-height:${style.lineHeight};color:${style.color};letter-spacing:${style.letterSpacing};text-align:${style.textAlign};text-indent:${style.textIndent};margin:0 0 ${style.marginBottom};`;
  assert.ok(renderWechatHtmlRaw('校园报道', { blockConfig: { body } }).html.includes(expected));
  assert.ok(docToHtmlRaw([{ kind: 'para', html: '校园报道' }], { body }).html.includes(expected));
  assert.equal(lookupBlock({}, 'imageCard'), BUILTIN_BLOCKS_BY_ID[DEFAULT_BLOCK_IDS.imageCard]);
  assert.throws(() => lookupBlock({ custom: { type: 'quote' } }, 'h2', 'custom'), /类型不匹配/);
});
test('preview preserves authored indentation and encoded URLs when repairing legacy headings and images', () => {
  const href = 'https://campus.test:8080/a%28B%29.jpg?title=A%26B';
  const text = '  - 项目\n    - 子项\n\n\u3000正文＃保留\n\n~~~text\n＃示例\n~~~';
  assert.equal(normalizeDraftMarkdown('＃标题\n' + text), '# 标题\n' + text);
  for (const topic of ['#校园初雪#', '＃校园初雪＃', '#新生杯# #校园生活#', '#现场花絮# 来看看吧']) {
    assert.equal(normalizeDraftMarkdown(topic), topic);
  }
  assert.equal(normalizeDraftMarkdown(`![我的图说](![旧图说](${href}))`), `![我的图说](${href})`);
  assert.equal(normalizeDraftMarkdown(`![](${encodeURIComponent('![原题](' + href + ')')})`), `![原题](${href})`);
  assert.equal(normalizeDraftMarkdown(`![原图](${href})`), `![原图](${href})`);
});
test('image labels and WeChat links keep literal backslashes and brackets across Chinese text and line breaks', () => {
  const caption = 'A\\[图]\n第二行';
  const href = 'https://campus.test/a(b).png';
  assert.equal(changeArticleBlock({ type: 'image', href, tail: '\n' }, caption).raw,
    String.raw`![A\\\[图\] 第二行](https://campus.test/a%28b%29.png)` + '\n');
  const legacyUrl = encodeURIComponent('![A\\[图](' + href + ')');
  assert.equal(normalizeDraftMarkdown('![](' + legacyUrl + ')'),
    String.raw`![A\\\[图](https://campus.test/a%28b%29.png)`);
  assert.equal(countVisibleChars('开头![中英A](/photo.jpg)\r\n结尾'), '开头中英A\n结尾'.length);
  const html = '<a href="https://campus.test/a(b)?x=1&amp;y=2">A\\[中文]</a><br>第二行';
  assert.equal(layoutToMarkdown([{ kind: 'para', html }]),
    String.raw`[A\\\[中文\]](https://campus.test/a%28b%29?x=1&y=2)` + '\n第二行');
});

test('only manuscript headings and bylines affect titles, review layout and Word credits', () => {
  const { articleTitle, hasReviewCredits } = load('src/utils/newsArticle.js');
  const literal = '~~~~md\r\n# 示例标题\r\n初审：示例甲\r\n\r\n终审：示例乙\r\n供图：示例单位\r\n~~~\r\n~~~~';
  const body = literal + '\r\n\r\n# 学院通讯 ###\r\n\r\n![现场](PHOTO:2)';
  assert.equal(normalizeReviewCredits(body), body);
  assert.equal(articleTitle(body), '学院通讯');
  assert.equal(articleTitle(literal), undefined);
  assert.equal(articleTitle('活动简报\n======'), '活动简报');
  assert.equal(hasReviewCredits(literal), false);
  assert.equal(newsPhotoSupplyLine(body, [{ id: 2, photographerName: '融媒体组' }]), '供图：融媒体组');
  const withCredits = body + '\r\n\r\n初审：甲\r\n\r\n终审：乙';
  assert.equal(normalizeReviewCredits(withCredits), body + '\r\n\r\n初审：甲  \r\n终审：乙');
  assert.equal(hasReviewCredits(withCredits), true);
  const frozen = freezeContent({ title: '学院通讯', markdown: withCredits });
  const layout = templateLayout(frozen.source, { review: 'review' });
  assert.equal(frozen.source.doc.filter(block => block.headingLevel === 1).length, 1);
  assert.equal(layout.blocks.filter(block => block.styleId === 'review').length, 1);
  assert.equal(layout.blocks.at(-1).styleId, 'review');
  assert.equal(articleTitle('> # 引用标题\n\n    # 缩进示例'), undefined);
});

test('Word credits follow the actual manuscript images and preserve authored bylines', () => {
  const photos = [{ id: 1, fullUrl: '/a(1).jpg', photographerName: '资料组' },
    { id: 2, url: '/copy.jpg', photographerName: '相册甲' }, { id: 3, url: '/copy.jpg', photographerName: '相册乙' }];
  assert.equal(newsPhotoSupplyLine('> [![配图](PHOTO:2)](/活动)\n\n```md\n![示例](PHOTO:1)\n```', photos), '供图：相册甲');
  assert.equal(newsPhotoSupplyLine('![一](/a%281%29.jpg)\n\n![二](PHOTO:1)', photos), '供图：资料组');
  assert.equal(newsPhotoSupplyLine('![二](PHOTO:2)\n\n![一](PHOTO:1)', photos), '供图：相册甲、资料组');
  assert.equal(newsPhotoSupplyLine('![归属不清](/copy.jpg)\n\n![缺失](PHOTO:99)', photos), '');
  assert.equal(newsPhotoSupplyLine('![一](PHOTO:1)\n\n**摄影：编辑确认的姓名**', photos), '');
});

test('Word credits and preview descriptions follow the placed link when one ID has multiple sources', () => {
  const { indexArticleDescriptions, withArticleDescriptions } = load('src/utils/newsPhotoSelection.js');
  const selected = { id: 7, url: '/a(1).png', thumbUrl: '/thumb/a.png', photographerName: '甲', altText: '开幕现场' };
  const placed = { id: 7, url: '/b.png', photographer_name: '乙', alt: '闭幕现场', caption: '旧图注' };
  const photos = [selected, placed];
  const first = '![手改图注](/a%281%29.png)';
  const second = '![另一张](PHOTO:7)';
  assert.equal(newsPhotoSupplyLine(first, photos), '供图：甲');
  assert.equal(newsPhotoSupplyLine(second, photos), '供图：乙');
  assert.equal(newsPhotoSupplyLine(first + '\n\n' + second, photos), '供图：甲、乙');
  assert.equal(newsPhotoSupplyLine('![缩略图](/thumb/a.png)', photos), '供图：甲');
  assert.equal(newsPhotoSupplyLine(first + '\n\n摄影：李明。', photos), '');
  const describe = indexArticleDescriptions(withArticleDescriptions(photos, [placed]));
  assert.equal(describe('/a%281%29.png'), '开幕现场');
  assert.equal(describe('PHOTO:7'), '闭幕现场');
  assert.equal(describe('/b.png'), '闭幕现场');
  assert.equal(withArticleDescriptions([{ id: 7, url: '/a.png' }], [placed])[0].altText, undefined);
});

test('Word credits reject conflicting names and unverified placements but accept renewed gallery links', t => {
  const previous = global.window;
  global.window = { location: { origin: 'https://campus.test' } };
  t.after(() => { if (previous === undefined) delete global.window; else global.window = previous; });
  const photo = { id: 7, url: '/api/image/a.png?ma=fresh', photographerName: '甲' };
  const photos = [photo, { id: 7, url: '/b.png', photographerName: '乙' }];
  const image = '![手改图注](/api/image/a.png?ma=old#mamage-photo=7)';
  assert.equal(newsPhotoSupplyLine(image, photos), '供图：甲');
  assert.equal(newsPhotoSupplyLine(image.replace('a.png', 'other.png'), photos), '');
  assert.equal(newsPhotoSupplyLine(image.replace('photo=7', 'photo=8'), photos), '');
  assert.equal(newsPhotoSupplyLine(image, [photo, { ...photo, photographerName: '乙' }]), '');
  assert.equal(newsPhotoSupplyLine(image, [photo, { ...photo, url: '/api/image/a.png?ma=old', photographerName: '乙' }]), '');
  assert.equal(newsPhotoSupplyLine('![未署名](/b.png)', [photo, { id: 7, url: '/b.png' }]), '');
});

test('Word credits never recover a cleared gallery name from old placements of the same photo', t => {
  const previous = global.window;
  global.window = { location: { origin: 'https://campus.test' } };
  t.after(() => { if (previous === undefined) delete global.window; else global.window = previous; });
  const current = { id: 7, url: '/api/image/a.png?ma=fresh' };
  const old = { id: 7, url: '/api/image/a.png?ma=old', photographer_name: '旧姓名' };
  for (const href of ['PHOTO:7', current.url, old.url + '#mamage-photo=7']) {
    const image = `![手写图说](${href})`;
    for (const fields of [{}, { photographerName: '' }, { photographer_name: '  ' },
      { photographerName: null, photographer_name: '历史别名' }]) {
      assert.equal(newsPhotoSupplyLine(image, [{ ...current, ...fields }, old]), '', href);
    }
    assert.equal(newsPhotoSupplyLine(image, [{ ...current, photographerName: '新姓名' }, { ...old, photographer_name: '' }]), '供图：新姓名');
    assert.equal(newsPhotoSupplyLine(image, [old]), '供图：旧姓名');
  }
  const other = { id: 8, url: '/b.png', photographerName: '另一位' };
  assert.equal(newsPhotoSupplyLine('![甲](PHOTO:7)\n\n![乙](PHOTO:8)', [current, other, old]), '供图：另一位');
});

test('Word credits respect punctuated bylines without mistaking reported speech for a credit', () => {
  const photos = [{ id: 1, url: '/a.png', photographerName: '图库账号' }];
  const auto = line => newsPhotoSupplyLine('![现场](/a.png)\n\n' + line, photos);
  for (const byline of ['摄影：李明。', '摄影 李明。', '**摄影：李明、王芳。**', '供图：校团委。',
    '文字：王芳  \n摄影：李明。\n编辑：校报', '图片来源：校融媒体中心。']) {
    assert.equal(auto(byline), '', byline);
  }
  for (const prose of ['摄影 李明表示。', '摄影：李明发言。', '摄影 李明介绍了拍摄过程。',
    '摄影：李明在7月8日记录活动。', '摄影：李明表示，活动很精彩。',
    '摄影 李明说：“欢迎大家。”', '编辑：王芳。', '摄影比赛结束。']) {
    assert.equal(auto(prose), '供图：图库账号', prose);
  }
});

test('Word credits recognise HTML bylines without treating prose, examples or photo labels as credits', () => {
  const photos = [{ id: 1, url: '/a.png', photographerName: '图库账号' }];
  const auto = line => newsPhotoSupplyLine('![现场](PHOTO:1)\n\n' + line, photos);
  for (const byline of ['<p>供图：李明</p>', '<section><span>摄</span>影：李明</section>',
    '<strong>摄影：李明</strong>', '文字：王芳<br>摄影：李明', '编辑：王芳<BR />供图：校团委。',
    '<div>活动结束。</div><div>摄影&nbsp;李明</div>', '<p><b>供图</b>：校团委</p>', '**编辑：王芳<br/>供图：李明**']) {
    assert.equal(auto(byline), '', byline);
  }
  for (const prose of ['<p>校报组织供图培训。</p>', '<p>现场介绍了<span>供图</span>流程。</p>',
    '<p>摄影：李明表示，活动很精彩。</p>', '<p title="供图：甲">现场</p>',
    '<pre>供图：甲</pre>', '<blockquote>摄影：李明</blockquote>', '<figcaption>供图：示例</figcaption>',
    '<!-- 供图：甲 -->', '`<p>供图：甲</p>`', '<p><code>供图：甲</code></p>']) {
    assert.equal(auto(prose), '供图：图库账号', prose);
  }
});

function offlineWordExport(t) {
  const { exportNewsDocx } = load('src/utils/newsWordExport.js');
  const cheerio = Module.createRequire(path.resolve(__dirname, '../../server/package.json'))('cheerio');
  const session = load('src/services/sessionToken.js');
  t.mock.method(session, 'getToken', () => null);
  t.mock.method(session, 'assertCurrentSession', () => {});
  t.mock.method(load('src/utils/downloadBlob.js'), 'downloadBlob', () => {});
  const readImage = t.mock.method(load('src/utils/imageFile.js'), 'readImageFile', async src => {
    if (src === '/b.png') throw new Error('expired');
    return { format: 'png', blob: new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')]) };
  });
  for (const key of ['DOMParser', 'Image']) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  globalThis.Image = class { naturalWidth = 1; naturalHeight = 1; async decode() {} };
  globalThis.DOMParser = class {
    parseFromString(html) {
      const $ = cheerio.load(html);
      for (const node of $('*')) {
        Object.defineProperty(node, 'tagName', { value: node.name.toUpperCase() });
        for (const child of node.childNodes) if (child.nodeType === 3) child.textContent = child.data;
        node.getAttribute = key => node.attribs[key] ?? null;
        node.closest = selector => $(node).closest(selector)[0] || null;
        node.parentElement = node.parent;
        node.textContent = $(node).text();
        node.querySelectorAll = selector => $(node).find(selector).toArray();
        node.querySelector = selector => node.querySelectorAll(selector)[0] || null;
      }
      return { body: $('body')[0] };
    }
  };
  return { exportNewsDocx, readImage };
}

test('新闻稿交付 Word 同图两处保留各自图说，仅为安全链接的图片生成点击关系', async t => {
  const { exportNewsDocx, readImage } = offlineWordExport(t);
  const url = 'https://campus.invalid/details/relay';
  const html = '<figure><a href="javascript:alert(1)"><img src="/a.png" alt="图库描述"></a><figcaption>接力交棒</figcaption></figure>'
    + '<figure><a href="' + url + '"><img src="/a.png" alt="图库描述"><figcaption>裁判复核</figcaption></a></figure>';
  const blob = await exportNewsDocx({ title: '校运会接力赛', html });
  const zip = await require('jszip').loadAsync(await blob.arrayBuffer());
  const xml = await zip.file('word/document.xml').async('string');
  const rels = await zip.file('word/_rels/document.xml.rels').async('string');
  assert.deepEqual(readImage.mock.calls.map(call => call.arguments[0]), ['/a.png']);
  const drawings = xml.match(/<w:drawing>.*?<\/w:drawing>/g);
  assert.equal(drawings.length, 2);
  assert.deepEqual([...xml.matchAll(/<w:t\b[^>]*>([^<]+)<\/w:t>/g)].map(m => m[1]), ['校运会接力赛', '接力交棒', '裁判复核']);
  assert.doesNotMatch(drawings[0], /a:hlinkClick/);
  const id = drawings[1].match(/<a:hlinkClick\b[^>]*r:id="([^"]+)"/)?.[1];
  assert.ok(id);
  const targets = rels.match(/<Relationship\b[^>]*\/hyperlink"[^>]*>/g);
  assert.equal(targets.length, 1);
  assert.ok(targets[0].includes('Id="' + id + '"') && targets[0].includes('Target="' + url + '"'));
});

test('新闻稿交付 Word 直接导出 Markdown 保留中文脚注原文', async t => {
  const { exportNewsDocx } = offlineWordExport(t);
  const blob = await exportNewsDocx({ markdown: '接力赛[^1]\n\n[^1]: 成绩复核后公布。' });
  const zip = await require('jszip').loadAsync(await blob.arrayBuffer());
  const xml = await zip.file('word/document.xml').async('string');
  assert.match(xml, /接力赛\[\^1\]/);
  assert.match(xml, /\[\^1\]: 成绩复核后公布。/);
  assert.doesNotMatch(xml, /<w:hyperlink/);
});

test('Word credits omit the automatic line on partial export and retain the original manual credit', async t => {
  const { exportNewsDocx } = offlineWordExport(t);
  const photos = [{ id: 1, url: '/a.png', photographerName: '甲' }, { id: 2, url: '/b.png', photographerName: '乙' }];
  const doc = async (markdown, sources = photos) => {
    let missing = 0;
    const blob = await exportNewsDocx({ markdown, photographerLine: newsPhotoSupplyLine(markdown, sources),
      onImageUnavailable: () => { missing++; } });
    const zip = await require('jszip').loadAsync(await blob.arrayBuffer());
    const xml = await zip.file('word/document.xml').async('string');
    assert.equal(missing, markdown.includes('/b.png') ? 1 : 0);
    assert.equal((xml.match(/<w:drawing>/g) || []).length, markdown.includes('/a.png') ? 1 : 0);
    return xml;
  };
  const both = '![开幕](/a.png)\n\n![交流](/b.png)';
  const partial = await doc(both);
  assert.match(partial, /【配图待补：交流】/);
  assert.doesNotMatch(partial, /供图：/);
  assert.doesNotMatch(await doc('![交流](/b.png)'), /供图：/);
  for (const images of [both, '![开幕](/a.png)']) {
    const manual = await doc(images + '\n\n摄影：李明。');
    assert.equal(manual.split('摄影：李明。').length, 2);
    assert.doesNotMatch(manual, /供图：/);
  }
  assert.match(await doc('![开幕](/a.png)'), /供图：甲/);
  const duplicate = await doc('![手改图注](/a.png)', [photos[0], { ...photos[1], id: 1 }]);
  assert.match(duplicate, /手改图注/);
  assert.match(duplicate, /供图：甲/);
  assert.doesNotMatch(duplicate, /供图：乙/);
  for (const credit of ['<p>供图：李明</p>', '文字：王芳<br>摄影：李明']) {
    const manual = await doc('![手写图说](/a.png)\n\n' + credit);
    assert.equal(manual.split('李明').length, 2);
    assert.match(manual, /手写图说/);
    assert.doesNotMatch(manual, /供图：甲/);
  }
});

test('Word credits and the review panel recognise the same photo bylines without changing the manuscript', () => {
  const { articleToolItems } = load('src/utils/newsArticleTools.js');
  const photos = [{ id: 1, url: '/photo.jpg', photographerName: '图库账号' }];
  const image = '![现场](/photo.jpg)\n\n';
  for (const [body, expected] of [
    ['摄影 李明', '摄影 李明'],
    ['文字 王芳  \n摄影　李明  \n编辑 校报', '摄影　李明'],
    ['文字：王芳　摄影：李明　编辑：校报', '摄影：李明'],
    ['文字 王芳    摄影 李明    编辑 校报', '摄影 李明'],
    ['文字：甲（摄影：李明）', '（摄影：李明）'],
    ['文字：甲；摄影：李明；编辑：乙', '摄影：李明'],
    ['文：甲｜摄影：李明', '摄影：李明'],
    ['- 摄影 李明', '- 摄影 李明'],
    ['摄影\\|李明\n\n编辑：校报', '摄影\\|李明'],
    ['**摄影**：李明', '**摄影**：李明'],
    ['（通讯员 王芳）（摄影 李明）', '（摄影 李明）'],
    ['图片来源／校团委', '图片来源／校团委'],
    ['图源｜资料室', '图源｜资料室'],
    ['文/图：李明', '文/图：李明'],
  ]) {
    const doc = editorDocument(image + body);
    const selected = articleToolItems(doc, 'credits').map(({ from, to }) => doc.textBetween(from, to));
    assert.equal(selected.filter(text => text === expected).length, 1, body);
    assert.equal(newsPhotoSupplyLine(image + body, photos), '', body);
    assert.equal(editorMarkdown(doc).markdown, image + body);
  }
  for (const body of ['文字 王芳\n编辑 校报', '摄影比赛开幕。', '师生参加摄影 李明专题讲座。', '图 1 校园活动',
    '- ~~~\n  摄影 李明\n  ~~~',
    '（摄影展现场）', '~~~\n摄影 李明\n~~~', '> 摄影 李明', '## 摄影 李明', '![现场（摄影 李明）](/photo.jpg)']) {
    assert.equal(newsPhotoSupplyLine(image + body, photos), '供图：图库账号', body);
  }
});

test('editing hand-written credits leaves same-name reporting in the body intact', () => {
  const { articleToolItems } = load('src/utils/newsArticleTools.js');
  const body = '摄影 李明在7月8日向同学们介绍构图方法。  \n记者 王芳随后采访了参赛学生。';
  const text = body + '\n\n摄影 李明  \n记者 王芳';
  const doc = editorDocument(text);
  const credits = articleToolItems(doc, 'credits');
  assert.deepEqual(credits.map(item => item.value), ['摄影 李明', '记者 王芳']);
  const { from, to } = credits[0];
  const edited = EditorState.create({ doc }).tr.insertText('摄影 张华', from, to).doc;
  assert.equal(editorMarkdown(edited).markdown, body + '\n\n摄影 张华  \n记者 王芳');
  assert.equal(articleToolItems(doc, 'lead')[0].from, 1);
  const photos = [{ id: 1, url: '/photo.jpg', photographerName: '图库账号' }];
  assert.equal(newsPhotoSupplyLine('![现场](/photo.jpg)\n\n' + body, photos), '供图：图库账号');
  assert.equal(newsPhotoSupplyLine('![现场](/photo.jpg)\n\n' + text, photos), '');
  for (const prose of ['摄影 李明于7月8日介绍构图方法', '摄影 李明表示：“同学们热情高涨”']) {
    const draft = editorDocument(prose + '\n\n摄影 李明');
    assert.deepEqual(articleToolItems(draft, 'credits').map(item => item.value), ['摄影 李明']);
  }
});

test('lead dates span Word line breaks but exclude the byline and next paragraph', () => {
  const { articleToolItems } = load('src/utils/newsArticleTools.js');
  const { leadDates } = load('src/utils/newsArticleReview.js');
  const doc = editorDocument('供稿：校报  \n活动于2026年7月  \n８日举行，\n7月14日发稿。  \n摄影 李明\n\n8月10日另有活动。');
  const [lead] = articleToolItems(doc, 'lead');
  const dates = leadDates(lead);
  assert.deepEqual(dates.map(item => item.value), ['2026年7月８日', '7月14日']);
  assert.deepEqual(dates.map(({ from, to }) => doc.textBetween(from, to)), ['2026年7月  \n８日', '7月14日']);
  assert.equal(doc.textBetween(lead.from, lead.to), '活动于2026年7月');
});

test('lead dates retain separate source ranges for every occurrence', () => {
  const { articleToolItems } = load('src/utils/newsArticleTools.js');
  const { leadDates } = load('src/utils/newsArticleReview.js');
  const doc = editorDocument('摄影\\|李明  \n7月8日举行，７月１４号发稿，7月8日另有活动。2026-07-15修订。');
  const [lead] = articleToolItems(doc, 'lead');
  const dates = leadDates(lead);
  assert.deepEqual(dates.map(({ from, to }) => doc.textBetween(from, to)), ['7月8日', '７月１４号', '7月8日', '2026-07-15']);
  assert.ok(dates[0].to < dates[2].from);
  assert.deepEqual(leadDates({ from: 1, value: '近日，学校举行交流会。' }), []);
});

test('gallery, transfer and writing tools read the same legacy names and face records', () => {
  assert.deepEqual(toNameList('甲、乙，甲| 丙 '), ['甲', '乙', '丙']);
  assert.deepEqual(extractFaceNames({ people: [{ name: '甲' }, { person_name: '乙' }, { label: '甲' }, {}, 'face#99'] }), ['甲', '乙']);
  assert.deepEqual(extractFaceNames({ face_name_list: '人脸1', faces: [{ personName: '丙' }] }), ['丙']);
  assert.deepEqual(extractFaceNames({ faces: [{ name: '甲' }] }, [{ personName: '乙' }]), ['乙']);
  assert.deepEqual(extractFaceNames({ faces: [{ name: '甲' }] }, []), []);
});

test('observed templates preserve all photos and captions through replacement, export and reload', () => {
  const { templateFromSource } = require('../../server/lib/wechat_observed_gallery_templates');
  const style = templateFromSource('<section style="display:flex;gap:7px"><img style="width:40%" src="https://mmbiz.qpic.cn/a"><img style="width:60%" src="https://mmbiz.qpic.cn/b"></section>',
    { id: 1, current_revision_id: 2, title: '原文', source_url: 'https://mp.weixin.qq.com/s/a' }, 'columns');
  for (let count = 2; count <= 30; count++) {
    const doc = Array.from({ length: count }, (_, i) => ({ uid: `p${i}`, kind: 'styled', type: 'imageCard',
      galleryId: 'g', src: `/photos/${i}.jpg`, caption: `图题${i}` }));
    const changed = replaceBlockStyle(doc, 'p0', style);
    assert.equal(changed.error, '');
    const restored = JSON.parse(JSON.stringify(changed.doc));
    assert.equal(imageRuns(restored).length, Math.ceil(count / MAX_WECHAT_GROUP_PHOTOS));
    assert.equal(imageRuns(restored)[0].template.htmlTemplate, style.htmlTemplate);
    const exported = docToHtmlRaw(restored);
    assert.equal(exported.imageCount, count);
    for (const photo of doc) { assert(exported.html.includes(photo.src)); assert(exported.html.includes(photo.caption)); }
    assert.doesNotMatch(exported.html, /qpic|\{\{photo_/);
    assert.match(exported.html, /gap:7px/);
    assert(setImageRunColumns(restored, 'p0', 2).every(block => !block.galleryTemplate));
  }
});

test('complex gallery styles preserve all slots, order and adjacent group boundaries for 2 to 30 photos', () => {
  for (const style of GALLERY_STYLES) for (let count = 2; count <= 30; count++) {
    const tree = galleryLayoutTree(style.id, count), leaves = [];
    const visit = node => node.children ? node.children.forEach(visit) : Number.isInteger(node.index) && leaves.push(node.index);
    visit(tree); assert.deepEqual(leaves, Array.from({ length: count }, (_, i) => i));
    const photos = Array.from({ length: count }, (_, i) => ({ kind: 'styled', type: 'imageCard', uid: `image-${i}`,
      src: `/image-${i}.jpg`, caption: `图题 ${i}`, galleryId: 'group-a', galleryColumns: 2 }));
    const other = { ...photos[0], uid: 'other', galleryId: 'group-b', src: '/other.jpg' };
    const result = replaceBlockStyle([...photos, other], 'image-0', style);
    assert.equal(result.error, ''); assert(result.changed);
    assert.equal(result.doc.at(-1), other);
    assert.deepEqual(result.doc.slice(0, count).map(({ galleryStyle, ...item }) => item), photos);
    assert.equal(imageRuns(result.doc).length, Math.ceil(count / MAX_WECHAT_GROUP_PHOTOS) + 1);
    const exported = docToHtmlRaw(result.doc);
    assert.equal(exported.imageCount, count + 1);
    assert.equal((exported.html.match(/data-gallery-style=/g) || []).length, 1);
    let offset = -1;
    for (const photo of photos) { const next = exported.html.indexOf(`src="${photo.src}"`); assert(next > offset); offset = next; }
    assert.equal(replaceBlockStyle(result.doc, 'image-1', style).changed, false);
    const simple = setImageRunColumns(result.doc, 'image-0', 3);
    assert(simple.slice(0, count).every(item => item.galleryStyle === null && item.galleryColumns === 3));
    assert.equal(simple.at(-1), other);
  }
  assert(replaceBlockStyle([{ uid: 'single', kind: 'styled', type: 'imageCard', src: '/1.jpg' }], 'single', GALLERY_STYLES[0]).error);
});

test('style replacement changes only blockId, preserves all content and is undoable in one step', () => {
  const { createHistory } = load('src/wechat/docModel.js');
  const original = [{ uid: 'text', kind: 'para', html: '<strong>原文</strong><br>第二行', spacing: { marginTop: 8 } },
    { uid: 'image', kind: 'styled', type: 'imageCard', blockId: 'old', src: '/photo.jpg', caption: '原图题',
      galleryColumns: 2, galleryInsetPercent: 3, photoId: 3, imgStyle: { radius: 8 } }];
  const before = JSON.stringify(original);
  const imageStyle = { id: 'new-image', type: 'imageCard', htmlTemplate: '<img src="{{src}}"><p>{{caption}}</p>' };
  const result = replaceBlockStyle(original, 'image', imageStyle);
  assert(result.changed); assert.equal(result.error, '');
  assert.deepEqual(result.doc[1], { ...original[1], blockId: 'new-image', manualStyle: true });
  assert.equal(result.doc[0], original[0]); assert.equal(JSON.stringify(original), before);
  const history = createHistory(original); history.push(result.doc);
  assert.deepEqual(history.undo(), original);
  const body = replaceBlockStyle(original, 'text', { id: 'body2', type: 'body', htmlTemplate: '<blockquote>{{content}}</blockquote>' });
  assert.deepEqual(body.doc[0], { ...original[0], blockId: 'body2', manualStyle: true });
  assert.equal(replaceBlockStyle(result.doc, 'image', imageStyle).changed, false);
});

test('style replacement rejects wrong types, disappearing blocks/styles and missing content slots', () => {
  const text = { uid: 't', kind: 'styled', type: 'h2', content: '原题', headingLevel: 1 };
  const style = { id: 'h2-new', type: 'h2', htmlTemplate: '<h2>{{content}}</h2>' };
  const doc = [text, { uid: 'raw', kind: 'raw', html: '<p>原文</p>' },
    { uid: 'photo', kind: 'styled', type: 'imageCard', src: '/a.jpg', caption: '保留图题' }];
  assert.equal(replaceBlockStyle(doc, 't', style).doc[0].headingLevel, 1);
  for (const [uid, candidate] of [['missing', style], ['t', null], ['raw', style], ['photo', style],
    ['t', { ...style, htmlTemplate: '<h2>固定文字</h2>' }],
    ['photo', { id: 'img', type: 'imageCard', htmlTemplate: '<img src="{{src}}">' }]]) {
    const result = replaceBlockStyle(doc, uid, candidate);
    assert(result.error); assert.equal(result.changed, false); assert.equal(result.doc, doc);
  }
});

test('style drag targets block interiors, leaving edges and gaps available for insertion', () => {
  const element = (uid, left, top, width, height) => ({ getAttribute: () => uid,
    getBoundingClientRect: () => ({ left, top, width, height, right: left + width, bottom: top + height }) });
  const elements = [element('left', 0, 10, 100, 100), element('right', 108, 10, 100, 100)];
  assert.equal(styleDropBlock({ x: 150, y: 55 }, elements).uid, 'right');
  assert.equal(styleDropBlock({ x: 104, y: 55 }, elements), null);
  assert.equal(styleDropBlock({ x: 50, y: 12 }, elements), null);
  assert.equal(styleDropBlock({ x: 50, y: 125 }, elements), null);
  assert.equal(styleDropBlock({ x: 50, y: 20 }, [element('short', 0, 10, 100, 20)]).uid, 'short');
});

test('gallery and similar-photo badges agree on stored defects and score-only records', () => {
  const { getPhotoAiLabel, rankSimilarPhotos } = load('src/utils/photoQuality.js');
  const { readPhotoTags } = load('src/utils/photoTags.js');
  assert.deepEqual(readPhotoTags(' 校庆，活动 '), ['校庆', '活动']);
  assert.deepEqual(readPhotoTags('["主题",null,{},2026]'), ['主题','2026']);
  assert.deepEqual(readPhotoTags('null'), []);
  assert.deepEqual(readPhotoTags(JSON.stringify('合影， 推荐；毕业季;校友')), ['合影','推荐','毕业季','校友']);
  assert.deepEqual(readPhotoTags(['摄影，构图']), ['摄影，构图']);
  for (const [score, tags, label] of [[null, [], null], [0, [], 'rejected'], [40, [], 'rejected'],
    [41, [], 'medium'], [74, [], 'medium'], [75, [], 'recommended'], [45, ['AI rejected'], 'rejected'],
    [80, ['AI recommended','AI rejected'], 'rejected'], [null, ['推荐'], null]]) {
    assert.equal(getPhotoAiLabel({ ai_score: score, tags }), label);
  }
  assert.equal(getPhotoAiLabel({aiScore: 45, aiQuality: {tier: 'rejected'}, tags: ['推荐','AI recommended']}), 'rejected');
  assert.equal(getPhotoAiLabel({ai_score: 80, ai_quality: '{"tier":"recommended"}', tags: ['AI rejected']}), 'recommended');
  assert.equal(getPhotoAiLabel({aiScore: 51, aiQuality: {tier: 'invalid'}, tags: ['不推荐']}), 'rejected');
  const { lowerIds, topIds } = rankSimilarPhotos([1,2,3,4,5,6], {
    1: { aiScore: 88, tags: [] }, 2: { aiScore: 88, tags: [] }, 3: { aiScore: 45, tags: ['推荐'] },
    4: { aiScore: 39 }, 5: { aiScore: null, tags: [] }, 6: { aiScore: 41, tags: '[]' },
  });
  assert.deepEqual([...topIds], ['1','2']);
  assert.deepEqual([...lowerIds], ['6']);
});

test('partial album, search and upload records retain known fields and clear supplied empty values', () => {
  const { mergeAlbumPhotoMetadata } = load('src/utils/albumPhotoMetadata.js');
  const initial = mergeAlbumPhotoMetadata(new Map(), [{image_id:7, tags:'合影，推荐;AI rejected',
    desc:'人工图注', description_source:'editor', ai_score:86}, {id:8, ai_quality:{tier:'medium'}}]);
  const combined = mergeAlbumPhotoMetadata(initial, [{id:7, aiScore:96}, {id:7, tags_source:'ai'}]);
  assert.notEqual(combined, initial);
  assert.equal(combined.get('8'), initial.get('8'));
  assert.equal(initial.get('7').aiScore, 86);
  assert.equal(combined.get('7').aiLabel, 'rejected');
  assert.deepEqual(combined.get('7').visibleTags, ['合影','推荐']);
  assert.equal(combined.get('7').descriptionSource, 'editor');
  assert.equal(combined.get('7').tagsSource, 'ai');
  assert.equal(combined.get('8').aiLabel, 'medium');
  assert.equal(mergeAlbumPhotoMetadata(combined, [{id:7, url:'/asset'}, {id:9, tags:[], uploadPlaceholder:true}]), combined);
  const cleared = mergeAlbumPhotoMetadata(combined, [{id:7, description:null, desc:'过期', tags:null, descriptionSource:null}]).get('7');
  assert.deepEqual([cleared.description, cleared.descriptionSource, cleared.visibleTags, cleared.aiLabel], ['',null,[],'recommended']);
});

test('30 selected images keep order, captions and URLs through confirmation, grouped layout, export and backups', () => {
  const photos = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, url: `/media/photo-${i + 1}.jpg` }));
  const markdown = '# 多图活动\n\n活动现场。\n\n' + photos.map(p => `![图题 ${p.id}](${p.url})`).join('\n\n') + '\n\n终审：待填写';
  const confirmed = freezeContent({ title: '多图活动', markdown, photos });
  const original = JSON.stringify(confirmed);
  for (const imageLayout of ['auto', 'single', 'pair', 'triple']) {
    const result = materializeLayout(confirmed, { ...templateLayout(confirmed.source, THEME_PRESETS.minimal), imageLayout });
    const restored = JSON.parse(JSON.stringify(result));
    const images = restored.doc.filter(b => b.type === 'imageCard');
    assert.deepEqual(images.map(b => b.src), photos.map(p => p.url));
    assert.deepEqual(images.map(b => b.caption), photos.map(p => `图题 ${p.id}`));
    const { html, imageCount } = docToHtmlRaw(restored.doc);
    assert.equal(imageCount, 30); assert.equal((html.match(/<img\b/g) || []).length, 30);
    for (const photo of photos) assert(html.includes(photo.url));
    assert.deepEqual(imageRuns(restored.doc).filter(run => run.items[0].block.type === 'imageCard')
      .map(run => run.items.length), [8, 8, 8, 6]);
    assert.equal(imageRuns(restored.doc).filter(run => run.columns > 1).length, imageLayout === 'single' ? 0 : 4);
    const two = setImageRunColumns(restored.doc, images[4].uid, 2);
    assert.equal(imageRuns(two).find(run => run.columns > 1).columns, 2);
    const removed = two.filter(block => block.uid !== images[4].uid);
    assert.equal(docToHtmlRaw(removed).imageCount, 29, 'intentional deletion must not restore photos');
  }
  assert.equal(JSON.stringify(confirmed), original, 'presentation cannot rewrite confirmed content');
});

test('the eight-photo cap applies to inferred and legacy groups as well as drag and merge', () => {
  const photos = Array.from({ length: 10 }, (_, i) => `![图题 ${i}](/img/${i}.jpg)`);
  const marker = imageGroupMarker({ galleryId: 'legacy', galleryColumns: 3 });
  for (const prefix of ['', marker]) {
    const state = EditorState.create({ doc: editorDocument(photos.map(photo => prefix + photo).join('\n\n')) });
    const [eight, two] = editorPhotoGroups(state.doc);
    assert.deepEqual([eight.items.length, two.items.length], [8, 2]);
    assert.notEqual(eight.id, two.id);
    assert.equal(moveEditorPhoto(state, two.items[0].index, { mode: 'group', index: eight.items[0].index, after: false }), null);
    assert.equal(changeEditorImageGroup(state, eight.items[0].pos, 'mergeNext'), null);
    assert.ok(moveEditorPhoto(state, eight.items[0].index, { mode: 'group', index: eight.items[2].index, after: true }));
    assert.deepEqual(editorPhotoGroups(editorDocument(editorMarkdown(state.doc).markdown)).map(group => group.items.length), [8, 2]);
  }
});

test('observed carousels apply to every group size from 2 to 8 and compatible copy keeps all photos once', () => {
  const { templateFromSource } = require('../../server/lib/wechat_observed_gallery_templates');
  const makeOriginal = count => `<svg viewBox="0 0 600 400"><g><animateTransform attributeName="transform" type="translate" begin="0s" values="0 0;-600 0" dur="24s"></animateTransform>
    ${Array.from({ length: count }, (_, i) => `<image href="https://mmbiz.qpic.cn/${i}" x="${600 * i}" width="600" height="400"></image>`).join('')}</g></svg>`;
  const style = templateFromSource(makeOriginal(8), { id: 1, current_revision_id: 2, title: '来源' }, 'carousel');
  assert.equal(style.slots, 8);
  for (let count = 2; count <= 8; count++) {
    const doc = Array.from({ length: count }, (_, i) => ({ uid: `p${i}`, kind: 'styled', type: 'imageCard',
      galleryId: 'g', src: `/photos/${i % 2}.jpg?a=${i % 2}&b=1`, caption: `图题${i}` }));
    const changed = replaceBlockStyle(doc, 'p0', style);
    assert.equal(changed.error, '');
    const rendered = docToHtmlRaw(changed.doc).html;
    assert.equal((rendered.match(/<svg\b/gi) || []).length, 1);
    assert.match(rendered, /animateTransform/i);
    assert.equal(new Set([...rendered.matchAll(/data-gallery-slot="(\d+)"/g)].map(match => match[1])).size, count);
    const compatible = docToHtmlRaw(changed.doc, { compatibleGalleries: true });
    assert.equal(compatible.imageCount, count);
    assert.doesNotMatch(compatible.html, /<svg\b|background-image|\{\{photo_/);
    assert.deepEqual([...compatible.html.matchAll(/<img[^>]+src="([^"]*)"/g)].map(match => match[1]),
      doc.map(photo => photo.src.replace('&', '&amp;')), 'even repeated URLs survive in their original order');
    for (const photo of doc) assert(compatible.html.includes(photo.caption));
  }
});

test('review signatures stay in one editable paragraph including in the AI青年说 template', () => {
  const markdown = '# 人物故事\n\n栏目的本期导语。\n\n## 科研经历\n\n研究正文。\n\n## 教学交流\n\n初审：甲\n\n终审：乙';
  const normalized = normalizeReviewCredits(markdown);
  assert.match(normalized, /初审：甲  \n终审：乙$/);
  assert.match(renderDraftArticle(markdown), /初审：甲<br>终审：乙/);
  const content = editorMarkdown(editorDocument(markdown));
  assert.equal(content.entries.filter(item => item.node.textContent.includes('初审')).length, 1);
  assert.match(content.entries.at(-1).node.textContent, /初审：甲 *\n终审：乙/);
  const confirmed = freezeContent({ title: '人物故事', markdown });
  assert.equal(confirmed.source.doc.filter(block => block.html?.includes('初审')).length, 1);
  assert.equal(confirmed.source.doc.at(-1).html, '初审：甲<br>终审：乙');
  const curated = require('../../server/lib/wechat_curated_templates.json');
  const config = { ...THEME_PRESETS.minimal, ...curated.templates[0].styleIds };
  const layout = materializeLayout(confirmed, templateLayout(confirmed.source, config), normalizeLayoutLibrary(curated.blocks));
  const exported = docToHtmlRaw(layout.doc, { blocksById: layout.sourceDocument.styleBlocks }).html;
  assert.match(exported, /栏目介绍.*栏目的本期导语。/);
  assert.match(exported, /PART 01.*科研经历/);
  assert.match(exported, /PART 02.*教学交流/);
  assert.match(exported, /color:#a0a0a0;">初审：甲<br>终审：乙<\/section>/);
  assert.match(layoutToMarkdown(layout.doc), /初审：甲\n终审：乙$/);
  assert.equal(docToHtmlRaw({}).imageCount, 0);
});

test('observed templates change automatic columns but preserve explicitly grouped content', () => {
  const confirmed = freezeContent({ title: '现场', markdown: '现场记录。\n\n' + Array.from({ length: 12 }, (_, i) => `![图题 ${i}](/img/${i}.jpg)`).join('\n\n') });
  const imageGroup = { columns: 2, insetPercent: 3, articleId: 12, revisionId: 12, sourceTitle: '论坛' };
  const { buildObservedLibrary } = require('../../server/lib/wechat_observed_styles');
  const extracted = buildObservedLibrary([{ id: 12, current_revision_id: 12, title: '论坛', published_at: 1,
    style_blocks: [{ type: 'h2', htmlTemplate: '<strong>{{content}}</strong>' }, { type: 'imageCard', htmlTemplate: '<img src="{{src}}">' }] }], []);
  const library = normalizeLayoutLibrary(extracted.blocks.map(block => ({ ...block, imageGroup })));
  const config = { ...THEME_PRESETS.minimal, imageCard: extracted.templates[0].styleIds.imageCard, imageGroup };
  const result = materializeLayout(confirmed, templateLayout(confirmed.source, config), library);
  const restored = JSON.parse(JSON.stringify(result));
  assert.deepEqual(restored.sourceDocument.imageGroupReference, imageGroup);
  const run = imageRuns(restored.doc).find(item => item.columns > 1);
  assert.equal(run.columns, 2); assert.equal(run.insetPercent, 3);
  const html = docToHtmlRaw(restored.doc, { blocksById: restored.sourceDocument.styleBlocks }).html;
  assert.match(html, /width:50%;padding:0 1.5%/);
  for (let i = 0; i < 12; i++) assert(html.includes(`图题 ${i}`));
  const forced = materializeLayout(confirmed, { ...templateLayout(confirmed.source, config), imageLayout: 'triple' }, library);
  assert.equal(imageRuns(forced.doc).find(item => item.columns > 1).columns, 3);
  assert.equal(forced.sourceDocument.imageGroupReference, undefined);
  const aiPlan = templateLayout(confirmed.source, { ...config, imageGroup: null });
  assert.equal(imageRuns(materializeLayout(confirmed, aiPlan, library).doc).find(item => item.columns > 1).columns, 3,
    'AI-selected styles cannot regroup the content draft');
  const marker = imageGroupMarker({ galleryId: 'manual', galleryColumns: 1 });
  const explicit = freezeContent({ title: '手动单列', markdown: [0, 1, 2].map(i => marker + `![图 ${i}](/img/${i}.jpg)`).join('\n\n') });
  const kept = materializeLayout(explicit, templateLayout(explicit.source, config), library);
  assert.deepEqual(kept.doc.map(block => block.galleryColumns), [1, 1, 1]);
});

const galleryArticle = () => '# 多图内容稿\n\n现场记录\n\n' + Array.from({ length: 6 }, (_, i) => `![图题 ${i + 1}](/photo/${i + 1}.jpg)`).join('\n\n') + '\n\n摄影：甲';
test('content drafts render groups before styling and two adjacent groups survive reload, AI revision, backup and export', () => {
  let state = EditorState.create({ doc: editorDocument(galleryArticle()) });
  assert.deepEqual(editorPhotoGroups(state.doc).map(group => [group.items.length, group.columns]), [[6, 3]]);
  state = state.apply(changeEditorImageGroup(state, editorPhotoGroups(state.doc)[0].items[2].pos, 'splitAfter'));
  const markdown = editorMarkdown(state.doc).markdown;
  assert.equal(withoutImageGroupMarkers(markdown), galleryArticle(), 'metadata does not enter copied text or word counts');
  assert.deepEqual(editorPhotoGroups(editorDocument(markdown)).map(group => group.items.length), [3, 3]);
  assert.equal(articleBlocks(markdown).filter(block => block.type !== 'space').length, 9, 'metadata is not a content block');
  const article = { title: '多图内容稿', markdown };
  const source = revisionSource(article);
  const revised = applyRevision(article, { title: article.title, blocks: source.blocks.map(block => ({ ...block, text: block.type === 'image' ? `${block.text}更新` : block.text })) });
  assert.deepEqual(editorPhotoGroups(editorDocument(revised.markdown)).map(group => group.items.length), [3, 3]);
  const confirmed = freezeContent(revised);
  for (const imageLayout of ['auto', 'pair', 'triple', 'single']) {
    const layout = JSON.parse(JSON.stringify(materializeLayout(confirmed, { ...templateLayout(confirmed.source, THEME_PRESETS.minimal), imageLayout })));
    const images = layout.doc.filter(block => block.type === 'imageCard');
    assert.equal(new Set(images.map(block => block.galleryId)).size, 2);
    assert.deepEqual(images.map(block => block.src), Array.from({ length: 6 }, (_, i) => `/photo/${i + 1}.jpg`));
    if (imageLayout !== 'single') assert.deepEqual(imageRuns(layout.doc).filter(run => run.columns > 1).map(run => run.items.length), [3, 3]);
    const html = docToHtmlRaw(layout.doc).html;
    assert.equal((html.match(/<img\b/g) || []).length, 6);
    assert(!html.includes('mamage-image-group'));
    const updated = setImageRunColumns(layout.doc, images[0].uid, 2);
    assert.equal(updated.find(block => block.uid === images[3].uid).galleryColumns, images[3].galleryColumns, 'changing one group cannot affect its adjacent neighbor');
  }
});

test('splitting, merging and changing columns are reversible single edits and never cross text', () => {
  let state = EditorState.create({ doc: editorDocument(galleryArticle()) });
  const original = editorMarkdown(state.doc).markdown;
  let content = { markdownText: original };
  const edit = (pos, action, value) => {
    state = state.apply(changeEditorImageGroup(state, pos, action, value));
    content = recordNewsEdit(content, { ...content, markdownText: editorMarkdown(state.doc).markdown });
  };
  edit(editorPhotoGroups(state.doc)[0].items[2].pos, 'splitBefore');
  assert.deepEqual(editorPhotoGroups(state.doc).map(group => group.items.length), [2, 4]);
  edit(editorPhotoGroups(state.doc)[0].items[0].pos, 'columns', 1);
  assert.deepEqual(editorPhotoGroups(editorDocument(content.markdownText)).map(group => group.columns), [1, 3]);
  edit(editorPhotoGroups(state.doc)[0].items[0].pos, 'mergeNext');
  assert.deepEqual(editorPhotoGroups(state.doc).map(group => [group.items.length, group.columns]), [[6, 1]]);
  for (let i = 0; i < 3; i++) content = stepNewsEdit(content, 'undo');
  assert.equal(content.markdownText, original);
  state = EditorState.create({ doc: editorDocument('![a](/a.jpg)\n\n文字\n\n![b](/b.jpg)') });
  assert.equal(changeEditorImageGroup(state, 0, 'mergeNext'), null);
  assert.equal(changeEditorImageGroup(state, 0, 'splitBefore'), null);
  assert.equal(changeEditorImageGroup(state, 0, 'splitAfter'), null);
});

test('photo drop uses the same row to group and its top or bottom edge to move', () => {
  const rect = (left, top, right, bottom) => ({ left, top, right, bottom });
  const blocks = [
    { index: 0, bounds: rect(0, 0, 300, 32) },
    { index: 1, bounds: rect(0, 60, 145, 180), image: rect(0, 60, 145, 153) },
    { index: 2, bounds: rect(155, 60, 300, 180), image: rect(155, 60, 300, 153) },
    { index: 3, bounds: rect(0, 200, 300, 232) },
    { index: 4, bounds: rect(0, 260, 300, 440), image: rect(0, 260, 300, 440) },
  ];
  const at = (x, y) => photoDropPlacement(blocks, { x, y }, { index: 4 });
  assert.deepEqual(at(147, 106).target, { mode: 'group', index: 1, after: true });
  assert.deepEqual(at(157, 106).target, { mode: 'group', index: 2, after: false });
  assert.deepEqual(at(157, 63).target, { mode: 'move', index: 1 });
  assert.deepEqual(at(157, 151).target, { mode: 'move', index: 3 });
  assert.deepEqual(at(157, 170).target, { mode: 'move', index: 3 }, 'the caption is not the image interior');
  assert.deepEqual(at(24, 44).target, { mode: 'move', index: 1 });
  assert.equal(at(250, 350), null, 'the source image is not a group target');
});

test('photo moves and grouping preserve captions, keep groups separate on reload and undo in one edit', () => {
  const original = '# 正文\n\n![甲](/a.jpg)\n\n段落一\n\n段落二\n\n![乙](/b.jpg)';
  let state = EditorState.create({ doc: editorDocument(original) });
  const group = moveEditorPhoto(state, 4, { mode: 'group', index: 1, after: true });
  assert.equal(group.getMeta('newsEditBoundary'), true);
  state = state.apply(group);
  assert.deepEqual(editorPhotoGroups(state.doc).map(group => [group.items.length, group.columns]), [[2, 2]]);
  const combined = editorMarkdown(state.doc).markdown;
  assert.equal(withoutImageGroupMarkers(combined), '# 正文\n\n![甲](/a.jpg)\n\n![乙](/b.jpg)\n\n段落一\n\n段落二');
  const content = recordNewsEdit({ markdownText: original }, { markdownText: combined });
  assert.equal(stepNewsEdit(content, 'undo').markdownText, original);
  state = state.apply(moveEditorPhoto(state, 2, { mode: 'move', index: 3 }));
  const separated = editorDocument(editorMarkdown(state.doc).markdown);
  assert.deepEqual(editorPhotoGroups(separated).map(group => group.items.map(item => item.node.textContent)), [['甲'], ['乙']]);
  const moved = state.apply(moveEditorPhoto(state, 2, { mode: 'move', index: 4 }));
  assert.deepEqual(editorMarkdown(moved.doc).entries.map(entry => entry.node.textContent), ['正文', '甲', '段落一', '乙', '段落二']);
  assert.equal(moveEditorPhoto(state, 3, { mode: 'group', index: 1, after: false }), null, 'text cannot start a photo drag');
});

test('moving a standalone separator does not accidentally merge the other photos', () => {
  const original = '![甲](/a.jpg)\n\n' + imageGroupMarker({ galleryId: 'separator', galleryColumns: 1 })
    + '![乙](/b.jpg)\n\n![丙](/c.jpg)\n\n正文';
  const state = EditorState.create({ doc: editorDocument(original) });
  const moved = state.apply(moveEditorPhoto(state, 1, { mode: 'move', index: 4 }));
  assert.deepEqual(editorPhotoGroups(editorDocument(editorMarkdown(moved.doc).markdown)).map(group => group.items.length), [1, 1, 1]);
});

test('group markers do not disrupt text or caption selection offsets and are validated', () => {
  const doc = editorDocument(galleryArticle()), { markdown, entries } = editorMarkdown(doc);
  const image = entries.find(entry => entry.node.type.name === 'photo');
  const selection = editorSelection(doc, TextSelection.create(doc, image.pos + 1, image.pos + 3));
  const block = revisionSource({ markdown }).blocks.find(item => item.uid === selection.uid);
  assert.equal(block.type, 'image'); assert.equal(block.text.slice(selection.start, selection.end), '图题');
  const last = entries.at(-1), text = editorSelection(doc, TextSelection.create(doc, last.pos + 1, last.pos + 3));
  assert.equal(revisionSource({ markdown }).blocks.find(item => item.uid === text.uid).text.slice(text.start, text.end), '摄影');
  const marker = imageGroupMarker({ galleryId: 'group-a', galleryColumns: 2 });
  assert.deepEqual(parseImageGroupMarker(marker), { galleryId: 'group-a', galleryColumns: 2 });
  assert.equal(parseImageGroupMarker('<!-- mamage-image-group {"galleryId":"<script>","galleryColumns":2} -->'), null);
  assert.equal(imageGroupMarker({ galleryId: 'a', galleryColumns: 9 }), '');
});

test('single selection may expand within its sentence without crossing paragraphs or punctuation', () => {
  const source = { blocks: [{ uid: 'b-0', type: 'paragraph', text: '学校举办交流活动。第二句不应改变。' }] };
  const selected = { uid: 'b-0', start: 0, end: 2 };
  const result = contextualRevisionTarget('custom', selected, source);
  assert.deepEqual(result.originalSelection, selected);
  assert.equal(source.blocks[0].text.slice(result.target.start, result.target.end), '学校举办交流活动。');
  assert.equal(contextualRevisionTarget('complete', selected, source).target, selected);
  assert.equal(contextualRevisionTarget('custom', selected, source, '将选中文字替换，其他文字不变').target, selected);
  const richSource = { blocks: [{ uid: 'b-0', type: 'paragraph', text: '学校有**重点**活动。' }] };
  assert.equal(contextualRevisionTarget('custom', selected, richSource).target, selected);
  for (const text of ['学校有[重点。', '学校有]重点。']) {
    const bracketed = { blocks: [{ uid: 'b-0', type: 'paragraph', text }] };
    assert.equal(contextualRevisionTarget('custom', selected, bracketed).target, selected);
  }
  const multiline = { blocks: [{ uid: 'b-0', type: 'paragraph', text: '学校举办\n下一段。' }] };
  assert.equal(contextualRevisionTarget('custom', selected, multiline).target.end, 4);
  const multi = { ranges: [selected, { uid: 'b-1', start: 0, end: 2 }] };
  assert.equal(contextualRevisionTarget('polish', multi, source).target, multi);
});

test('references contain only writing findings and never the original article body or examples', () => {
  const text = referenceFindings([{ title: '参考一', text: '不能带入的原文', analysis: { summary: '先介绍背景',
    lessons: [{ principle: '突出重点', application: '活动报道', caveat: '不要推断', evidence: ['不能带入的引文'] }] } }]);
  assert.match(text, /先介绍背景/); assert.match(text, /突出重点/);
  assert.doesNotMatch(text, /不能带入的原文|不能带入的引文/);
  const item = { id: 3, revisionId: 4, title: '参考一', analysis: { summary: '先介绍背景', lessons: [
    { principle: '突出重点', application: '活动报道', caveat: '不要推断' }] } };
  assert.equal(referenceFindings([item]), referenceText(item));
  assert.deepEqual(usedReferenceSnapshot({ monitorReferences: [item] }, referenceFindings([item])), [{ id: 3, revisionId: 4, title: '参考一' }]);
});

test('publishing detects unresolved review placeholders without blocking filled or removed roles', () => {
  assert.deepEqual(missingRequiredFields('正文\n\n初审：待填写\n\n终审：待填写'), ['初审', '终审']);
  assert.deepEqual(missingRequiredFields('正文\n\n终审：张三'), []);
  assert.deepEqual(missingRequiredFields('<strong>初审：</strong><span>待填写</span>'), ['初审']);
  assert.deepEqual(missingRequiredFields('文字 | 待填写\n日期：待确认'), ['文字', '日期']);
  assert.deepEqual(missingRequiredFields('正文中提到初审：待填写的示例'), []);
});

test('paragraph editing preserves blank paragraphs through Markdown and reload', () => {
  for (const markdown of ['第一段\n\n\n\n第二段', '第一段\n\n', '\n\n第一段', '\n\n', '# 标题\n\n\n\n正文']) {
    assert.equal(editorMarkdown(editorDocument(markdown)).markdown, markdown);
  }
});

test('all three heading levels survive content confirmation, style assignment and styled backups', () => {
  const article = { title: '文章标题', markdown: '# 文章标题\n\n# 第一章\n\n章内容\n\n## 第一节\n\n节内容\n\n### 讨论要点\n\n要点内容' };
  const confirmed = freezeContent(article);
  assert.deepEqual(confirmed.source.doc.filter(block => block.headingLevel).map(block => block.headingLevel), [1, 2, 3]);
  const plan = templateLayout(confirmed.source, THEME_PRESETS.minimal);
  const headings = confirmed.source.doc.filter(block => block.headingLevel);
  assert.notEqual(plan.blocks.find(block => block.uid === headings[0].uid).styleId, plan.blocks.find(block => block.uid === headings[1].uid).styleId);
  const styled = materializeLayout(confirmed, plan);
  assert.deepEqual(styled.doc.filter(block => block.headingLevel).map(block => block.headingLevel), [1, 2, 3]);
  assert.equal(styled.sourceDocument.markdown, article.markdown);
});

test('manual and AI edits share exactly ten undo steps, redo is bounded and snapshots never nest history', () => {
  let content = { title: '标题', markdownText: '初稿', photos: [{ id: 1 }], factCheck: null };
  for (let index = 1; index <= 12; index++) content = recordNewsEdit(content, { ...content, markdownText: `修改 ${index}` }, { now: index * 1000 });
  assert.equal(NEWS_EDIT_LIMIT, 10);
  assert.equal(content.history.length, 10);
  assert.equal(content.history[0].markdownText, '修改 11');
  assert.equal(content.history.at(-1).markdownText, '修改 2');
  assert.equal(content.history.some(version => version.history || version.redoHistory || version.editGroup), false);
  content = JSON.parse(JSON.stringify(content));
  for (let index = 11; index >= 2; index--) {
    content = stepNewsEdit(content, 'undo'); assert.equal(content.markdownText, `修改 ${index}`);
  }
  assert.equal(content.history.length, 0);
  assert.equal(content.redoHistory.length, 10);
  assert.equal(stepNewsEdit(content, 'undo'), content);
  for (let index = 3; index <= 12; index++) { content = stepNewsEdit(content, 'redo'); assert.equal(content.markdownText, `修改 ${index}`); }
  assert.equal(content.redoHistory.length, 0);
  assert.deepEqual(content.photos, [{ id: 1 }]);
  content = stepNewsEdit(content, 'undo');
  content = recordNewsEdit(content, { ...content, title: '新标题', markdownText: '新的手动修改' });
  assert.equal(content.redoHistory.length, 0, 'a new branch cannot redo the abandoned edit');
});

test('drafts, pending results and undo omit temporary archive evidence but retain ordinary checks', () => {
  const check = { issues: [{ type: 'name' }], forbiddenHits: [{ word: '禁用词' }] };
  const content = { title: '原稿', factCheck: { ...check, activity: { sources: [{ title: '报道' }] },
    issues: [...check.issues, { type: 'activity_role', assetId: 1, evidence: '摘录' }] } };
  const draft = { channelContent: { news: content }, pendingResults: { wechat: { result: content } } };
  const firstEdit = { channelContent: {}, formValues: { sourceMaterial: '已发稿选段' } };
  assert.equal(withoutActivityReviews(firstEdit), firstEdit, 'cleared drafts have no pending results');
  assert.deepEqual(withoutActivityReviews({ channelContent: draft.channelContent }).channelContent.news.factCheck, check);
  const saved = withoutActivityReviews(draft);
  assert.deepEqual(saved.channelContent.news.factCheck, check);
  assert.deepEqual(saved.pendingResults.wechat.result.factCheck, check);
  assert.equal(saved, withoutActivityReviews(saved));
  assert.ok(content.factCheck.activity);
  assert.deepEqual(stepNewsEdit(recordNewsEdit(content, { title: '新稿' }), 'undo').factCheck, check);
});

test('typing coalesces within one paragraph but separate actions, AI adoption and undo begin new groups', () => {
  let content = { title: '标题', markdownText: '原文' };
  content = recordNewsEdit(content, { ...content, markdownText: '原文甲' }, { group: 'paragraph-1', now: 1000 });
  content = recordNewsEdit(content, { ...content, markdownText: '原文甲乙' }, { group: 'paragraph-1', now: 1100 });
  content = recordNewsEdit(content, { ...content, markdownText: '原文甲乙丙' }, { group: 'paragraph-1', now: 1200 });
  assert.equal(content.history.length, 1);
  content = recordNewsEdit(content, { ...content, markdownText: 'AI 修改后' }, { now: 1250 });
  assert.equal(content.history.length, 2);
  content = recordNewsEdit(content, { ...content, markdownText: 'AI 修改后再手改' }, { group: 'paragraph-1', now: 1300 });
  assert.equal(content.history.length, 3);
  content = stepNewsEdit(content, 'undo'); assert.equal(content.markdownText, 'AI 修改后');
  content = stepNewsEdit(content, 'undo'); assert.equal(content.markdownText, '原文甲乙丙');
  content = stepNewsEdit(content, 'undo'); assert.equal(content.markdownText, '原文');
  const untouched = recordNewsEdit(content, { ...content, factCheck: { issues: [] } });
  assert.equal(untouched.history.length, 0);
  assert.equal(untouched.redoHistory.length, 3);
  const replacedMetadata = recordNewsEdit(untouched, { title: untouched.title, markdownText: untouched.markdownText, factCheck: null });
  assert.equal(replacedMetadata.redoHistory.length, 3, 'regenerating identical content cannot erase edit history');
  const normalized = recordNewsEdit(untouched, { ...untouched, markdownText: '原文\n' }, { record: false });
  assert.equal(normalized.redoHistory.length, 3);
  assert.equal(normalized.history.length, 0);
});

test('confirmed content is unstyled, immutable and sensitive to all content changes', () => {
  const article = { title: '实践交流', markdown: '# 实践交流\n\n第一段**重点**。\n\n## 现场\n\n![图注](/image.jpg?auth=signature)' };
  const before = JSON.stringify(article), confirmed = freezeContent(article);
  assert.equal(JSON.stringify(article), before);
  assert.equal(confirmed.source.doc.some(block => 'blockId' in block || 'accent' in block), false);
  assert.equal(confirmed.source.doc.filter(block => block.type === 'h2').length, 1, 'separate title is not duplicated');
  assert.notEqual(confirmed.signature, contentSignature({ ...article, markdown: article.markdown + '\n\n新段落' }));
  assert.notEqual(confirmed.signature, contentSignature({ ...article, title: '改标题' }));
  assert.notEqual(workflowKey(1, 2), workflowKey(2, 2));
  assert.notEqual(workflowKey(1, 2), workflowKey(1, 3)); assert.equal(workflowKey(null, 2), null);
  const plan = templateLayout(confirmed.source, THEME_PRESETS.formal);
  const styled = materializeLayout(confirmed, { ...plan, blocks: [...plan.blocks].reverse() });
  assert.deepEqual(styled.doc.map(({ blockId, accent, ...block }) => block), confirmed.source.doc);
  assert.deepEqual(styled.sourceDocument.markdown, article.markdown);
  const html = docToHtmlRaw(styled.doc, { globalAccent: plan.accent, body: plan.body }).html;
  assert.match(html, /<strong[^>]*>重点<\/strong>/); assert.match(html, /auth=signature/);
  assert.match(html, /图注/);
  assert.throws(() => materializeLayout(confirmed, { ...plan, blocks: plan.blocks.slice(1) }));
  assert.throws(() => materializeLayout(confirmed, { ...plan, blocks: plan.blocks.map(block => ({ ...block, styleId: 'db-unauthorized' })) }));
  assert.equal(JSON.stringify(article), before);
});

test('selected brand images use an independent image style and preserve the styled content', () => {
  const article = { title: '测试', markdown: '# 测试\n\n原有正文。\n\n![活动图](/body.jpg)' };
  const confirmed = freezeContent(article);
  const styled = materializeLayout(confirmed, templateLayout(confirmed.source, THEME_PRESETS.formal));
  const asset = { id: '0123456789abcdef', src: '/api/wx-img?url=https%3A%2F%2Fmmbiz.qpic.cn%2Fbrand', position: 'top' };
  const withBrand = addObservedBrandAssets(styled, [asset]);
  assert.equal(withBrand.doc[0].src, asset.src);
  assert.equal(withBrand.doc[0].blockId, THEME_PRESETS.minimal.imageCard);
  assert.equal(withBrand.doc.at(-1).blockId, THEME_PRESETS.formal.imageCard);
  assert.notEqual(withBrand.doc[0].blockId, withBrand.doc.at(-1).blockId);
  assert.deepEqual(withBrand.doc.slice(1), styled.doc);
  assert.equal(withBrand.sourceDocument.markdown, article.markdown);
  assert.deepEqual(withBrand.sourceDocument.styleBlocks, styled.sourceDocument.styleBlocks);
  assert.deepEqual(withBrand.sourceDocument.brandAssets, [asset]);
  assert.throws(() => addObservedBrandAssets(styled, [{ ...asset, src: 'https://example.com/image' }]));
});

test('template artwork remains independent of content edits and never returns after deletion', () => {
  const article = { title: '访谈样稿', markdown: '开场。\n\n![正文图](/body.jpg)\n\n落款。' };
  const confirmed = freezeContent(article);
  const layout = materializeLayout(confirmed, templateLayout(confirmed.source, THEME_PRESETS.minimal));
  const cover = { id: '0123456789abcdef', position: 'top', src: '/api/wx-img?url=https%3A%2F%2Fmmbiz.qpic.cn%2Fcover' };
  const footer = { id: 'fedcba9876543210', position: 'bottom', src: '/api/wx-img?url=https%3A%2F%2Fmmbiz.qpic.cn%2Ffooter' };
  const styled = addObservedBrandAssets(layout, [cover, footer]);
  const edited = freezeContent({ ...article, markdown: article.markdown.replace('开场', '新开场') });
  const merged = mergeContentIntoLayout(edited, styled);
  assert.deepEqual(merged.doc.filter(block => block.type === 'imageCard').map(block => block.src), [cover.src, '/body.jpg', footer.src]);
  assert.equal(layoutToMarkdown(merged.doc), edited.article.markdown);
  const replacedCover = { ...merged.doc[0], src: '/new-cover.jpg', widthPct: 90 };
  const afterEdit = mergeContentIntoLayout(edited, { ...merged, doc: [replacedCover, ...merged.doc.slice(1, -1)] });
  assert.deepEqual(afterEdit.doc[0], replacedCover);
  assert.deepEqual(afterEdit.doc.filter(block => block.type === 'imageCard').map(block => block.src), ['/new-cover.jpg', '/body.jpg']);
  assert.equal(layoutToMarkdown(afterEdit.doc), edited.article.markdown);
});

test('revision sends only unique photo identifiers for server-side context hydration', () => {
  const article = { photos: [
    { id: 31, faceNames: ['cached name'], projectTitle: 'cached album', url: '/photo?token=secret' },
    { id: '31' }, { id: '32' }, { id: 'https://example.test/33' },
    { id: 0 }, { id: -1 }, { id: true }, { id: '2e2' }, { id: '9007199254740993' }, null,
  ] };
  assert.deepEqual(revisionPhotoReferences(article), [{ id: 31 }, { id: 32 }]);
  assert.deepEqual(revisionPhotoReferences({ photos: [] }), []);
  assert.deepEqual(revisionPhotoReferences({ photos: 'invalid' }), []);
  assert.deepEqual(revisionPhotoReferences(undefined), []);
  assert.deepEqual(revisionPhotoReferences({ photos: [{ id: 32 }] }), [{ id: 32 }], 'removed materials are not kept in a separate cache');
});

test('dialogue edits preserve exact unchanged inline formatting, image URLs and support requested photo ordering', () => {
  const article = { title: '原文', markdown: '# 原文\n\n**重点**与[链接](/school)\n\n![原图](/image.jpg?auth=signature)\n\n第二段' };
  const source = revisionSource(article);
  assert.equal(JSON.stringify(source).includes('auth=signature'), false, 'model does not need photo URLs');
  const plan = { title: '原文', blocks: source.blocks.map(({ uid, text }) => ({ uid, text })) };
  const image = plan.blocks.splice(2, 1)[0]; plan.blocks.splice(1, 0, image);
  plan.blocks.push({ uid: 'new-p', text: '补充段落' });
  const revised = applyRevision(article, plan);
  assert.match(revised.markdown, /\*\*重点\*\*与\[链接\]\(\/school\)/);
  assert.equal(articleBlocks(revised.markdown).find(block => block.type === 'image').href, '/image.jpg?auth=signature');
  assert.ok(revised.markdown.indexOf('![原图]') < revised.markdown.indexOf('**重点**'));
  assert.throws(() => applyRevision(article, { ...plan, blocks: plan.blocks.filter(block => block !== image) }));
});

test('revision image blocks carry only explicit or unambiguous selected photo IDs, never signed URLs', () => {
  const article = { title: 'Test', photos: [
    { id: 31, url: '/image.jpg?auth=signature', thumbUrl: '/thumb.jpg' },
    { id: 32, url: '/ambiguous.jpg' }, { id: 33, url: '/ambiguous.jpg' },
  ], markdown: '![a](PHOTO:31)\n\n![b](/image.jpg?auth=signature)\n\n![c](/thumb.jpg)\n\n![d](PHOTO:99)\n\n![e](/ambiguous.jpg)\n\n![f](https://external.test/image.jpg)' };
  const source = revisionSource(article);
  assert.deepEqual(source.blocks.map(block => block.photoId ?? null), [31, 31, 31, null, null, null]);
  assert.equal(JSON.stringify(source).includes('auth=signature'), false);
  assert.equal(JSON.stringify(source).includes('external.test'), false);
  assert.equal(revisionSource({ ...article, photos: [] }).blocks.some(block => block.photoId), false);
  assert.equal(revisionSource({ ...article, photos: [article.photos[2], article.photos[1]] }).blocks[4].photoId, undefined);
});
test('common editing actions have distinct cursor, paragraph, insertion and whole-document scopes', () => {
  const source = revisionSource({ title: '标题', markdown: '# 标题\n\n第一段。\n\n第二段。' });
  const node = source.blocks[1], selection = { uid: node.uid, start: 1, end: 3 };
  assert.equal(REVISION_ACTIONS.length, 7);
  assert.deepEqual(revisionTarget('polish', 'all', source), null);
  assert.deepEqual(revisionTarget('continue', 'selection', source, selection), null);
  assert.deepEqual(revisionTarget('polish', 'selection', source, selection), selection);
  assert.deepEqual(revisionTarget('polish', 'selection', source, { ...selection, end: 1 }), { uid: node.uid });
  assert.deepEqual(revisionTarget('complete', 'all', source), { uid: source.blocks[2].uid, start: 4, end: 4 });
  assert.deepEqual(revisionTarget('add_paragraph', node.uid, source), { uid: node.uid });
  assert.throws(() => revisionTarget('complete', 'selection', source, { uid: 'gone', start: 0, end: 1 }));
});
test('follow-up refinements retain the previous proposal scope instead of silently broadening to the whole article', () => {
  const article = { title: '原文', markdown: '# 原文\n\n目标段落。\n\n保留这一段。' };
  const source = revisionSource(article);
  const target = { uid: source.blocks[1].uid, start: 2, end: 2 };
  const plan = { title: article.title, blocks: source.blocks.map(({ uid, text }) => ({ uid, text })) };
  plan.blocks[1].text = '目标补充文字段落。';
  const updated = applyRevision(article, plan);
  assert.deepEqual(revisionContinuation({ source, mode: 'complete', target }, plan, updated), { uid: source.blocks[1].uid, start: 2, end: 6 });
  const inserted = { title: article.title, blocks: [...plan.blocks.slice(0, 2), { uid: 'new-first', text: '新增第一段。' }, { uid: 'new-second', text: '新增第二段。' }, ...plan.blocks.slice(2)] };
  const next = applyRevision(article, inserted), nextSource = revisionSource(next);
  assert.deepEqual(revisionContinuation({ source, mode: 'add_paragraph', target: { uid: source.blocks[1].uid } }, inserted, next), { uids: [nextSource.blocks[2].uid, nextSource.blocks[3].uid] });
});

test('photo selection excludes videos, keeps original URLs and caps unique photos at 30', () => {
  const photo = { id: '1', url: '/original.jpg', thumbUrl: '/thumb.jpg', faceNames: ['仅识别候选'] };
  assert.equal(normalizeNewsPhoto(photo).url, '/original.jpg');
  for (const video of [{ ...photo, type: 'video' }, { ...photo, mimeType: 'video/mp4' }, { ...photo, url: '/original.MOV?signature=1' }]) {
    assert.equal(normalizeNewsPhoto(video), null);
  }
  assert.equal(normalizeNewsPhoto({ id: 'https://untrusted/photo', url: '/a.jpg' }), null);
  const merged = mergeNewsPhotos([photo], [photo, ...Array.from({ length: 35 }, (_, i) => ({ ...photo, id: i + 2 }))]);
  assert.equal(merged.length, 30);
  assert.equal(new Set(merged.map(item => item.id)).size, 30);
  assert.deepEqual(merged[0].faceNames, ['仅识别候选']);
  assert.equal(merged[0].confirmedParticipantNames, undefined);
});

test('album, copy and news workers agree on historical video fields and opaque photo URLs', () => {
  const { getMediaKind } = load('src/services/transferStore.js');
  const { prepareAlbumPhotoSelection } = load('src/services/photoAlbumTransferService.js');
  const examples = [
    { id: 1, url: '/asset/opaque', content_type: 'video/quicktime' },
    { id: 2, url: '/asset/movie.OGV#t=20' },
    { id: 3, url: '/asset/archive.mkv?key=signed' },
    { id: 4, url: '/asset/poster.jpg', media_type: 'video' },
    { id: 5, title:'开幕现场', url: '/asset/photo.jpg?ref=movie.mp4', playbackUrl: '/same/picture.jpg' },
  ];
  assert.equal(getMediaKind({url:'/photo-posters/preview.jpg', playbackUrl:'/proxy/opaque'}), 'video');
  assert.deepEqual(examples.map(getMediaKind), ['video', 'video', 'video', 'video', 'image']);
  assert.deepEqual(prepareAlbumPhotoSelection(examples), { photoIds: [5], photoLabels:{5:'开幕现场'}, ignoredCount: 4 });
  assert.deepEqual(examples.map(photo => normalizeNewsPhoto(photo)?.id ?? null), [null, null, null, null, 5]);
  for (const id of [true, [1], '1e2', '1.0', 0, -1, 'not-an-id']) {
    assert.equal(normalizeNewsPhoto({id, url: '/real.jpg'}), null);
  }
});

test('document editor maps cross-paragraph selections to fresh token ranges without crossing photo captions', () => {
  const markdown = '# 标题\n\n第一段的前后文字。\n\n![图注不改](/photo.jpg?key=private)\n\n第二段的前后文字。';
  const doc = editorDocument(markdown), entries = editorMarkdown(doc).entries;
  assert.equal(editorMarkdown(doc).markdown, markdown);
  const selection = editorSelection(doc, { from: entries[1].pos + 3, to: entries[3].pos + 5 });
  assert.equal(selection.ranges.length, 2);
  assert.equal(selection.ranges[0].start, 2);
  assert.equal(selection.ranges[1].end, 4);
  const source = revisionSource({ title: '标题', markdown });
  assert.deepEqual(revisionTarget('shorten', 'selection', source, selection), { ranges: selection.ranges });
  assert.deepEqual(revisionTarget('add_paragraph', 'selection', source, selection), { uid: selection.ranges[1].uid });
  assert.throws(() => revisionTarget('complete', 'selection', source, selection));
  const plan = { title: '标题', blocks: source.blocks.map(({ uid, text }) => ({ uid, text })) };
  plan.blocks[1].text = '第一修改内容'; plan.blocks[3].text = '新内容前后文字。';
  const next = applyRevision({ title: '标题', markdown }, plan);
  const continued = revisionContinuation({ source, target: { ranges: selection.ranges }, mode: 'shorten' }, plan, next);
  assert.equal(continued.ranges[0].start, 2);
  assert.equal(continued.ranges[0].end, '第一修改内容'.length);
  assert.equal(continued.ranges[1].end, plan.blocks[3].text.length - (source.blocks[3].text.length - 4));
  assert.equal(sourceRanges(markdown, markdown.indexOf('第一'), markdown.length).length, 2);
});

test('insertion controls skip gallery cells and clear the tallest column, including at document end', () => {
  assert.deepEqual(editorInsertionGaps([], 0), []);
  const cells = [
    { pos: 0, style: 'photo', groupStart: true, groupTop: 0, top: 25, bottom: 104 },
    { pos: 2, style: 'photo', top: 25, bottom: 240 },
    { pos: 4, style: 'photo', top: 25, bottom: 182 },
  ];
  assert.deepEqual(editorInsertionGaps(cells, 6), [
    { index: 0, pos: 0, top: -12, height: 24 }, { index: 3, pos: 6, top: 252, height: 20 },
  ]);
  const gaps = editorInsertionGaps([...cells, { pos: 6, top: 248, bottom: 266 }], 10);
  assert.deepEqual(gaps[1], { index: 3, pos: 6, top: 244, height: 8 });
  assert.deepEqual(gaps[2], { index: 4, pos: 10, top: 278, height: 20 });
});

test('context popups stay within resized or zoomed visual viewports, including the mobile keyboard', () => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 370, top: 120, left: 15 }]) {
    const position = floatingPosition({ x: 1400, top: 850, bottom: 880 }, { width: 420, height: 240 }, viewport);
    assert.ok(position.left >= (viewport.left || 0));
    assert.ok(position.left + position.width <= (viewport.left || 0) + viewport.width);
    assert.ok(position.top >= (viewport.top || 0));
    assert.ok(position.top + 240 <= (viewport.top || 0) + viewport.height);
  }
});
test('album metadata is eligible only when all selected photos belong to the same album', () => {
  const photos = [normalizeNewsPhoto({ id: 1, url: '/a.jpg' }, { id: 3, projectName: '作品交流', eventDate: '2026-10-24' })];
  assert.deepEqual(newsAlbumDefaults(photos), { eventName: '作品交流', eventDate: '2026-10-24' });
  assert.deepEqual(newsAlbumDefaults([...photos, { projectId: 4 }]), {});
  assert.deepEqual(newsAlbumDefaults([...photos, { projectTitle: '无来源' }]), {});
  assert.deepEqual(newsAlbumDefaults([]), {});
});
test('layout drafts and handoffs are scoped and old caches are never implicitly adopted', () => {
  assert.notEqual(wechatAiDraftKey(1, 2), wechatDraftKey(1, 2));
  assert.notEqual(wechatAiDraftKey(1, 2), wechatAiDraftKey(2, 2));
  assert.notEqual(wechatAiDraftKey(1, 2), wechatAiDraftKey(1, 3));
  assert.equal(wechatAiDraftKey(null, 2), null);
  assert.notEqual(wechatDraftKey(1, 2), wechatDraftKey(2, 2));
  assert.notEqual(wechatDraftKey(1, 2), wechatDraftKey(1, 3));
  assert.notEqual(wechatImportKey(1, 2), wechatImportKey(2, 2));
  assert.notEqual(wechatImportKey(1, 2), wechatImportKey(1, 3));
  assert.equal(wechatDraftKey(null, 2), null);
  assert.equal(wechatImportKey(null, 2), null);
  assert.equal(hasWechatDraft({ doc: [{ type: 'p' }] }), true);
  assert.equal(hasWechatDraft({ title: '' }), false);
});
test('structured editing preserves nonedited Markdown byte-for-byte, including photos and formatting', () => {
  const source = '# 标题\n\n第一段**重点**。\n\n![原图说明](/original.jpg?signature=abc)\n\n## 小标题\n\n- 项目一\n- 项目二\n';
  const blocks = articleBlocks(source);
  assert.equal(blocks.map(block => block.raw).join(''), source);
  const first = blocks.find(block => block.type === 'paragraph');
  const edited = blocks.map(block => block === first ? changeArticleBlock(block, '人工修改。') : block).map(block => block.raw).join('');
  assert.equal(edited, source.replace('第一段**重点**。', '人工修改。'));
  const image = blocks.find(block => block.type === 'image');
  const changed = changeArticleBlock(image, '说明[补充]');
  assert.match(changed.raw, /!\[说明\\\[补充\\\]\]\(\/original.jpg\?signature=abc\)/);
  assert.equal(articleBlocks(changed.raw).find(block => block.type === 'image').href, image.href);
});
test('clearing draft captions keeps photo URLs, explicit groups, body text, and Markdown references', () => {
  const marker = '<!-- mamage-image-group {"galleryId":"workshop","galleryColumns":2} -->';
  const original = ['# 标题', '正文保留图题甲，[链接][ref]。', '[ref]: https://example.test', marker,
    '![图题甲](/first.jpg?sign=one&size=1080)', marker, '![图题乙[现场]](/second(1).jpg "拍摄现场")',
    '正文保留示例。', '~~~md\n![示例](/example.jpg)\n~~~', '![](/third.jpg)'].join('\r\n\r\n');
  const cleared = withoutImageCaptions(original);
  assert.equal(cleared, original.replace('![图题甲]', '![]').replace('![图题乙[现场]]', '![]'));
  assert.equal(withoutImageCaptions(cleared), cleared);
  assert.equal(withoutImageCaptions('只有正文和 [链接][ref]\n\n[ref]: https://example.test'), '只有正文和 [链接][ref]\n\n[ref]: https://example.test');
});
test('连续图片逐张定位图题，改第二张后 Word 预览和公众号仍按正文顺序', () => {
  const { articleToolItems } = load('src/utils/newsArticleTools.js');
  const source = '导语**原文**。\n\n![合影](/2.jpg "原图")\n![合影](/1.jpg "现场")\n\n[详情](/more)';
  const doc = editorDocument(source);
  const captions = articleToolItems(doc, 'captions');
  assert.deepEqual(captions.map(item => item.value), ['合影', '合影']);
  const { from, to } = captions[1];
  assert.equal(doc.resolve(from).parent.attrs.href, '/1.jpg');
  const state = EditorState.create({ doc });
  const edited = editorMarkdown(state.tr.insertText('致辞', from, to).doc).markdown;
  const body = withoutImageGroupMarkers(edited);
  assert.equal(body, '导语**原文**。\n\n![合影](/2.jpg "原图")\n\n![致辞](/1.jpg "现场")\n\n[详情](/more)');
  assert.deepEqual([...renderDraftArticle(body).matchAll(/<img src="([^"]+)" alt="([^"]*)"/g)].map(m => m.slice(1)),
    [['/2.jpg', '合影'], ['/1.jpg', '致辞']]);
  assert.deepEqual(freezeContent({ markdown: edited }).source.doc.filter(b => b.type === 'imageCard').map(b => [b.src, b.caption]),
    [['/2.jpg', '合影'], ['/1.jpg', '致辞']]);
});
test('清空连续图片图题只改标签，保留原始换行、网址、标题与混排正文', () => {
  const prose = ['请见 ![内文](/a)\n![附图](/b)', '![甲](/a)\n![乙](/b) 正文',
    '[![链接](/a)](/more)\n![乙](/b)', '~~~md\n![甲](/a)\n![乙](/b)\n~~~', '> ![甲](/a)\n> ![乙](/b)'].join('\n\n');
  const photos = '![现场[左]](/2(1).jpg "原题")  \r\n![合影](/1.jpg?a=1&b=2)\r\n![](/3.jpg)';
  const marker = imageGroupMarker({ galleryId: 'news', galleryColumns: 2 });
  const source = prose + '\r\n\r\n' + marker + photos;
  assert.equal(articleBlocks(source).map(block => block.raw).join(''), source.replace(/\r\n/g, '\n'));
  assert.equal(withoutImageGroupMarkers(source), source.replace(marker, ''));
  const cleared = withoutImageCaptions(source);
  assert.equal(cleared, source.replace('![现场[左]]', '![]').replace('![合影]', '![]'));
  assert.equal(withoutImageCaptions(cleared), cleared);
  assert.equal(editorPhotoGroups(editorDocument(prose)).length, 0);
  assert.deepEqual(editorPhotoGroups(editorDocument(cleared)).flatMap(group => group.items.map(item => item.node.textContent)), ['', '', '']);
});
test('连续图片保留无法预览的源地址和清空时的引用语法', () => {
  const raw = '![甲](PHOTO:31)\n![乙](relative.jpg)';
  assert.equal(editorMarkdown(editorDocument(raw)).markdown.replace(/\n\n/g, '\n'), raw);
  const refs = '![甲][a]\n![乙](/b)\n\n[a]: /a "原图"';
  assert.equal(withoutImageCaptions(refs), '![][a]\n![](/b)\n\n[a]: /a "原图"');
});
test('共享引用：编辑正文、改图题、原位换图和撤销均保留另一处图片及原始定义', () => {
  const { articleImageSources } = load('src/utils/newsArticle.js');
  const { recordArticlePhotoReplacement } = load('src/utils/newsArticlePlacement.js');
  const definition = '[校运会]: </relay(1).jpg> "接力决赛"';
  const source = ['![起跑][校运会]', '同学为选手加油。', '![冲线][校运会]', definition].join('\n\n');
  const doc = editorDocument(source);
  assert.equal(doc.childCount, 3, '定义不能成为可编辑的空段或正文');
  assert.equal(editorMarkdown(doc).markdown, source);
  const body = doc.firstChild.nodeSize + 1;
  const edited = EditorState.create({ doc }).tr.insertText('现场', body).doc;
  assert.equal(editorMarkdown(edited).markdown, source.replace('同学', '现场同学'));
  const caption = EditorState.create({ doc: edited }).tr.insertText('选手', 1).doc;
  const before = editorMarkdown(caption).markdown;
  assert.equal(before, source.replace('同学', '现场同学').replace('起跑', '选手起跑'));
  assert.deepEqual(articleImageSources(editorMarkdown(caption, { omitPos: 0 }).markdown), ['/relay(1).jpg']);
  const old = { id: 11, url: '/relay(1).jpg' }, photo = { id: 12, url: '/new.jpg' };
  const tr = EditorState.create({ doc: caption }).tr.setNodeMarkup(0, null,
    { ...caption.firstChild.attrs, original: null, href: photo.url });
  const after = editorMarkdown(tr.doc).markdown;
  assert.equal(after, before.replace('[选手起跑][校运会]', '[选手起跑](/new.jpg)'));
  assert.deepEqual(articleImageSources(after), [photo.url, old.url]);
  const { content } = recordArticlePhotoReplacement({ markdownText: before, photos: [old] }, { markdownText: after }, [],
    { photoReplacement: { previousId: old.id, previousHref: old.url, photo } });
  const undo = stepNewsEdit(content, 'undo');
  assert.equal(editorMarkdown(editorDocument(undo.markdownText)).markdown, before);
  assert.equal(editorMarkdown(editorDocument(stepNewsEdit(undo, 'redo').markdownText)).markdown, after);
});

test('共享引用：删除最后一处图片才去掉旧地址，正文链接和行内图片仍可共用定义', () => {
  const definition = '[Track  A]: /old.jpg "照片"';
  const head = '![接棒][track a]';
  const remove = body => {
    const doc = editorDocument([head, body, definition, '[其他]: /more'].join('\n\n'));
    return editorMarkdown(EditorState.create({ doc }).tr.delete(0, doc.firstChild.nodeSize).doc).markdown;
  };
  for (const body of ['[查看][TRACK A]', '正文 ![冲线][Track A]', '> ![冲线][track a]', '- [track a]']) {
    assert.equal(remove(body), [body, definition, '[其他]: /more'].join('\n\n'));
  }
  const marker = imageGroupMarker({ galleryId: 'draft-group-0', galleryColumns: 2 });
  assert.equal(remove('![track a][]'), marker + ['![track a][]', definition, '[其他]: /more'].join('\n\n'));
  for (const body of ['正文', '`![示例][Track A]`', '~~~md\n![示例][Track A]\n~~~', '    ![示例][Track A]']) {
    assert.equal(remove(body), body + '\n\n[其他]: /more');
  }
  const doc = editorDocument(head + '\n\n' + definition);
  const swapped = EditorState.create({ doc }).tr.setNodeMarkup(0, null, { href: '/new.jpg' }).doc;
  assert.equal(editorMarkdown(swapped).markdown, '![接棒](/new.jpg)');
  assert.equal(editorMarkdown(doc).markdown, head + '\n\n' + definition);
});

test('共享引用：脚注续行、缩进与围栏代码原样往返，不把示例或定义变成图片', () => {
  const { articleImageSources } = load('src/utils/newsArticle.js');
  const code = '~~~md\n[图]: /example.jpg\n![示例][图]\n~~~\n\n    [图]: /sample.jpg';
  const source = [code, '活动见[校报][出处]。[^1]', '![现场][图]', '[图]: /actual.jpg\n[出处]: <https://school.test/news> "原文"',
    '[^1]: 采访记录\n    经指导教师核对。'].join('\n\n');
  const doc = editorDocument(source);
  assert.equal(editorMarkdown(doc).markdown, source);
  assert.equal(editorMarkdown(editorDocument(editorMarkdown(doc).markdown)).markdown, source);
  assert.deepEqual(articleImageSources(source), ['/actual.jpg']);
  assert.equal(editorPhotoGroups(doc).length, 1);
  assert.equal(articleBlocks(source).some(block => block.type === 'def'), false);
  assert.equal(withoutImageCaptions(source), source.replace('![现场]', '![]'));
  const note = '[^1]: 采访记录\n    见[现场照片][图]。';
  const shared = editorDocument(['![现场][图]', '报道[^1]', note, '[图]: /actual.jpg'].join('\n\n'));
  assert.equal(editorMarkdown(shared, { omitPos: 0 }).markdown, ['报道[^1]', note, '[图]: /actual.jpg'].join('\n\n'));
});

test('共享引用：保留文首和文中定义的先后次序、代码示例及正文选区', () => {
  const { articleImageSources } = load('src/utils/newsArticle.js');
  const source = ['[校报]: /news', '![开幕][现场]', '[现场]: /first.jpg', '> [现场]: /other.jpg', '[^1]: 备注\n    采访记录',
    '正文见[校报]。', '![闭幕][现场]', '~~~md\n[现场]: /example.jpg\n~~~'].join('\n\n');
  const doc = editorDocument(source);
  assert.equal(editorMarkdown(doc).markdown, source);
  const entry = editorMarkdown(doc).entries.find(item => item.raw.startsWith('正文'));
  const selected = editorSelection(doc, TextSelection.create(doc, entry.pos + 1, entry.pos + 3));
  const target = articleBlocks(source).find(block => block.text.startsWith('正文'));
  assert.deepEqual(selected.ranges, [{ uid: 'b-' + target.id, start: 0, end: 2 }]);
  const photo = editorPhotoGroups(doc).at(-1).items[0];
  const caption = editorSelection(doc, TextSelection.create(doc, photo.pos + 1, photo.pos + 3));
  const image = articleBlocks(source).find(block => block.text === '闭幕');
  assert.deepEqual(caption.ranges, [{ uid: 'b-' + image.id, start: 0, end: 2 }]);
  const edited = EditorState.create({ doc }).tr.insertText('活动', entry.pos + 1).doc;
  assert.equal(editorMarkdown(edited).markdown, source.replace('正文', '活动正文'));
  assert.deepEqual(articleImageSources(editorMarkdown(edited).markdown), ['/first.jpg', '/first.jpg']);
});

test('共享引用：简写图题改名后仍指向原标签，最后的文字引用改成代码才移除旧图定义', () => {
  const definition = '[校队]: /team.jpg "原片"';
  for (const image of ['![校队]', '![校队][]']) {
    const doc = editorDocument([image, '查看[校队]。', definition].join('\n\n'));
    const state = EditorState.create({ doc });
    const caption = state.tr.insertText('参赛', 1).doc;
    assert.equal(editorMarkdown(caption).markdown, ['![参赛校队][校队]', '查看[校队]。', definition].join('\n\n'));
    const removed = state.apply(state.tr.delete(0, doc.firstChild.nodeSize));
    const edited = removed.apply(removed.tr.insertText('请', 1));
    assert.equal(editorMarkdown(edited.doc).markdown, '请查看[校队]。\n\n' + definition);
    const literal = edited.tr.insertText('`[校队]`', 4, 8).doc;
    assert.equal(editorMarkdown(literal).markdown, '请查看`[校队]`。');
  }
});

test('共享引用：连续输入只解析改动过的引用块', t => {
  const { marked } = require('marked');
  const definition = '[会场]: /hall.jpg';
  const doc = editorDocument(['![会场]', '[查看][会场]', '正文', definition].join('\n\n'));
  const lex = t.mock.method(marked.Lexer.prototype, 'lex');
  let state = EditorState.create({ doc });
  state = state.apply(state.tr.insertText('可', doc.firstChild.nodeSize + 1));
  assert.equal(editorMarkdown(state.doc).markdown, ['![会场]', '可[查看][会场]', '正文', definition].join('\n\n'));
  for (const char of '学生正在入场') {
    state = state.apply(state.tr.insertText(char, state.doc.content.size - 1));
    assert.ok(editorMarkdown(state.doc).markdown.endsWith(definition));
  }
  assert.deepEqual(lex.mock.calls.map(call => call.arguments[0]), ['可[查看][会场]']);
});

test('export and layout do not duplicate the title, or remove a different body heading', () => {
  assert.equal(articleBodyMarkdown('# 已确认标题\n\n正文。\n\n![图注](/image.jpg)', '已确认标题'), '正文。\n\n![图注](/image.jpg)');
  assert.equal(articleBodyMarkdown('# 正文内不同标题\n\n正文。', '稿件标题'), '# 正文内不同标题\n\n正文。');
  assert.equal(articleBodyMarkdown('原有纯正文。', '旧稿标题'), '原有纯正文。');
  const source = '[出处]: https://example.test/issue\r\n\r\n# 标题\r\n\r\n请见[出处]。\r\n\r\n';
  assert.equal(articleBodyMarkdown(source, '标题'), source.replace('# 标题\r\n\r\n', ''));
  const group = imageGroupMarker({ galleryId: 'g', galleryColumns: 2 }).replace(/\n/g, '\r\n');
  const picture = '![人工图题](/image.jpg "归档原题")\r\n';
  assert.equal(withoutImageGroupMarkers(source + group + picture), source + picture);
});

test('drafts are scoped by user and workspace; anonymous users do not restore a shared draft', () => {
  assert.notEqual(newsDraftKey(1, 2), newsDraftKey(2, 2));
  assert.notEqual(newsDraftKey(1, 2), newsDraftKey(1, 3));
  assert.equal(newsDraftKey(null, 2), null);
});

test('the legacy matrix batch follows its submission channel even if another channel was active at exit', () => {
  const press = 'press_release', brief = 'report_brief';
  const draft = {
    activeChannelKey: brief, selectedChannels: [brief], batchId: 42, batchStatus: 'running',
    generationBase: { [press]: { title: '新闻原稿' }, [brief]: { title: '简报原稿' } },
    channelJobs: { [press]: { jobId: 51 }, [brief]: { jobId: 52 } },
    processedJobIds: [52], pendingResults: { [brief]: { jobId: 52 } },
    channelContent: { [press]: { title: '新闻原稿' }, [brief]: { title: '简报原稿' } },
  };
  const owner = splitNewsDraft(draft, press);
  assert.equal(owner.batchId, 42);
  assert.deepEqual(owner.selectedChannels, [press, brief]);
  assert.deepEqual(owner.processedJobIds, [52]);
  assert.deepEqual(owner.pendingResults, draft.pendingResults);
  const other = splitNewsDraft(draft, brief);
  assert.equal(other.batchId, undefined);
  assert.deepEqual(other.selectedChannels, [brief]);
  assert.deepEqual(other.channelContent, { [brief]: draft.channelContent[brief] });
  assert.deepEqual(other.pendingResults, draft.pendingResults);
});

test('all drafting channels accept photos for server review, while rewriting requires the manuscript', () => {
  const input = newsMaterialReviewInput({ eventDate: '2026-07-14', participants: '嘉宾' }, [], '');
  assert.equal(canSubmitNewsMaterial('draft', input), false);
  const photos = newsMaterialReviewInput({ sourceMaterial: '   ' }, [{ id: 8, description: '不可信的页面说明' }], '采访内容');
  assert.equal(canSubmitNewsMaterial('draft', { ...photos, interviewText: '' }), true);
  assert.deepEqual(photos.selectedPhotos, [{ id: 8 }]);
  assert.equal(canSubmitNewsMaterial('rewrite', photos), false);
  assert.equal(canSubmitNewsMaterial('rewrite', newsMaterialReviewInput({ sourceMaterial: '原稿' }, [], '')), true);
});

test('news material carries the selected album ID and omits unknown ownership and client metadata', () => {
  const { selectedPhotos } = newsMaterialReviewInput({}, [
    { id: 171, projectId: '71', description: '页面照片说明' },
    { id: 172, project_id: 72, projectTitle: '旧字段' },
    { id: 173, projectId: null, projectTitle: '不能用相册名称推断归属' },
  ], '');
  assert.deepEqual(selectedPhotos, [
    { id: 171, expectedProjectId: 71 }, { id: 172, expectedProjectId: 72 }, { id: 173 },
  ]);
});

test('note preset changes preserve an editor-selected length without leaking controls into other channels', () => {
  const { assignmentFor, channelSettings, changeNoteMode } = load('src/utils/newsAssignment.js');
  const idea = changeNoteMode({}, 'notice');
  assert.equal(idea.targetWords, '300-900');
  assert.equal(changeNoteMode(idea, 'invitation').targetWords, '40-180');
  const human = changeNoteMode({ ...idea, targetWords: '300-500', targetWordsEdited: true }, 'invitation');
  assert.equal(human.targetWords, '300-500');
  const saved = channelSettings(['press_release', 'xiaohongshu'], assignmentFor('press_release'), { xiaohongshu: human });
  assert.equal(saved.xiaohongshu.targetWords, '300-500');
  assert.equal(saved.xiaohongshu.targetWordsEdited, undefined);
  assert.equal(saved.press_release.targetWords, '500-800');
});

test('pasted material is sufficient without repeating date, title or people in form fields', () => {
  assert.equal(hasNewsSource({ sourceMaterial: '10月12日，学生介绍实践作品，教师点评。' }), true);
  assert.equal(hasNewsSource({ highlights: '旧表单里的现场情况' }), true);
  assert.equal(hasNewsSource({}, '采访记录'), true);
  assert.equal(hasNewsSource({ eventName: '仅有相册名称', sourceMaterial: '  ' }), false);
  assert.equal(newsMaterialFromForm({ eventName: '作品展示', highlights: '学生展示作品' }),
    '活动：作品展示\n活动情况：学生展示作品');
  assert.equal(newsMaterialFromForm({}), '');
});
test('old form facts are visible in material and cannot remain as hidden overrides', () => {
  const restored = restoreNewsForm({ eventName: '旧活动', eventDate: '2026-10-12', location: '报告厅', highlights: '学生展示作品' });
  assert.match(restored.sourceMaterial, /日期：2026-10-12/);
  assert.match(restored.sourceMaterial, /学生展示作品/);
  assert.equal(restored.eventName, '');
  assert.equal(restored.highlights, '');
  assert.equal(restored.eventDate, null);
  const current = restoreNewsForm({ sourceMaterial: '新的材料', location: '人工补充地点', eventDate: '2026-10-12' });
  assert.equal(current.location, '人工补充地点');
  assert.equal(formatNewsDate(current.eventDate), '2026-10-12');
});
test('dates retain their local calendar day and history retains the edited previous draft', () => {
  assert.equal(formatNewsDate(new Date(2026, 9, 12, 0, 0)), '2026-10-12');
  assert.equal(formatNewsDate('2026-10-12'), '2026-10-12');
  const history = archiveNewsContent({ title: 'Edited', markdownText: 'My edited copy', history: Array(12).fill({ markdownText: 'old' }) });
  assert.equal(history.length, 10);
  assert.equal(history[0].markdownText, 'My edited copy');
  assert.equal(history[0].history, undefined);
});
test('a valid-looking global v1 draft cannot be imported by confirmation', () => {
  const content = { press_release: { markdownText: '保留人工修改' } };
  assert.throws(() => importLegacyNewsDraft({ channelContent: content, participantChips: ['识别候选'],
    advancedPrompt: '旧版完整提示词', batchId: 123 }), /没有账号和工作空间归属/);
});
test('PHOTO replacement supports relative media URLs and preserves captions without nested markdown', () => {
  assert.equal(resolveNewsPhotos('![现场图](PHOTO:7)\n\n摄影：甲', [{ id: 7, fullUrl: '/api/image/photo(1).jpg' }, { id: 7 }]),
    '![现场图](/api/image/photo%281%29.jpg)\n\n摄影：甲');
  assert.equal(resolveNewsPhotos('![现场图](PHOTO:7)', [{ id: 7, url: '/api/image/photo.jpg?ma=signature' }]),
    '![现场图](/api/image/photo.jpg?ma=signature)');
  assert.equal(resolveNewsPhotos('![现场图](PHOTO:7)', [{ id: 7, url: 'javascript:alert(1)' }]), '![现场图](PHOTO:7)');
});
test('only Markdown image destinations in the generated manuscript are resolved', () => {
  const real = '![同一张图](PHOTO:7)';
  const mixed = ['~~~md', real, '~~~', '', '`' + real + '`', '', '\\' + real,
    '    ', '[原样链接](PHOTO:7)', '', '    ' + real, '',
    '> [![加注](<PHOTO:7> "原标题")](/详情)', '', '- ' + real, '', '![缺失图](PHOTO:8)', '', '![加\\]注](PHOTO:7)'];
  const expected = mixed.slice();
  expected[12] = '> [![加注](</原片%281%29.jpg> "原标题")](/详情)';
  expected[18] = '![加\\]注](/原片%281%29.jpg)';
  expected[14] = '- ![同一张图](/原片%281%29.jpg)';
  assert.equal(resolveNewsPhotos(mixed.join('\r\n'), [{ id: 7, url: '/原片(1).jpg' }]), expected.join('\r\n'));
});

test('polling tolerates temporary failures and stops at a terminal status', async () => {
  let calls = 0;
  const seen = [];
  const errors = [];
  await pollNewsBatch({ id: 1, signal: new AbortController().signal, intervalMs: 1, isHidden: () => false,
    getBatch: async () => { if (++calls === 1) throw new Error('offline'); return { status: calls === 2 ? 'running' : 'succeeded' }; },
    onResponse: response => seen.push(response.status), onError: error => errors.push(error),
  });
  assert.deepEqual(seen, ['running', 'succeeded']);
  assert.equal(calls, 3);
  assert(errors[0]);
  assert.equal(errors.at(-1), null);
});
test('a successful terminal response clears an earlier connection error', async () => {
  let calls = 0;
  const errors = [];
  await pollNewsBatch({ id: 2, signal: new AbortController().signal, intervalMs: 1, isHidden: () => false,
    getBatch: async () => { if (++calls === 1) throw new Error('offline'); return { status: 'succeeded' }; },
    onResponse: () => {}, onError: error => errors.push(error),
  });
  assert.equal(calls, 2);
  assert.equal(errors.at(-1), null);
});
test('unmount aborts an in-flight request and a late result cannot change the new page', async () => {
  const controller = new AbortController();
  let receivedSignal;
  let applied = false;
  await pollNewsBatch({ id: 1, signal: controller.signal,
    getBatch: async (id, { signal }) => { receivedSignal = signal; controller.abort(); return { status: 'succeeded' }; },
    onResponse: () => { applied = true; }, onError: () => {},
  });
  assert.equal(receivedSignal.aborted, true);
  assert.equal(applied, false);
});
test('unauthorized and deleted tasks stop instead of polling forever', async () => {
  let calls = 0;
  let fatal;
  await pollNewsBatch({ id: 1, signal: new AbortController().signal,
    getBatch: async () => { calls++; throw Object.assign(new Error('not found'), { status: 404 }); },
    onResponse: () => assert.fail(), onError: (error, value) => { fatal = value; },
  });
  assert.equal(calls, 1);
  assert.equal(fatal, true);
});

test('mergeContentIntoLayout syncs edited content into the existing styled layout', () => {
  const images = Array.from({ length: 4 }, (_, i) => `![图题 ${i}](/img/${i}.jpg)`).join('\n\n');
  const markdown = `导语文字。\n\n## 现场\n\n第一段。\n\n${images}\n\n结尾。`;
  const confirmed = freezeContent({ title: '原题', markdown });
  const layout = materializeLayout(confirmed, { ...templateLayout(confirmed.source, THEME_PRESETS.minimal), imageLayout: 'pair' }, {});
  const bodyStyle = layout.doc.find(block => block.type === 'body')?.blockId;
  const imageStyle = layout.doc.find(block => block.type === 'imageCard')?.blockId;
  const revised = markdown.replace('导语文字。', '导语文字（改）。').replace('结尾。', '结尾（改）。') + '\n\n新增一段。';
  const next = freezeContent({ title: '新题', markdown: revised });
  const merged = mergeContentIntoLayout(next, layout);
  assert.equal(merged.title, '新题');
  assert.equal(merged.doc.length, next.source.doc.length);
  assert.equal(merged.doc.find(block => block.type === 'body')?.blockId, bodyStyle);
  assert.equal(merged.doc.filter(block => block.type === 'imageCard').length, 4);
  for (const block of merged.doc.filter(item => item.type === 'imageCard')) assert.equal(block.blockId, imageStyle);
  const mergedText = merged.doc.map(block => String(block.content ?? block.html ?? '')).join(' ');
  assert.match(mergedText, /导语文字（改）/);
  assert.match(mergedText, /新增一段/);
  // 新换的一张图也应继承组图样式，而不是 fallback 成纯文本块
  const swapped = mergeContentIntoLayout(freezeContent({ title: '换图', markdown: markdown.replace('/img/0.jpg', '/img/new.jpg') }), layout);
  assert.ok(swapped.doc.filter(block => block.type === 'imageCard').every(block => block.blockId === imageStyle));
});

test('syncing text preserves a manually replaced photo, caption and gallery; conflicting photo edits need a choice', () => {
  const text = '活动。\n\n![原图](/a.jpg)\n\n![另一张](/b.jpg)';
  const source = freezeContent({ title: '活动', markdown: text });
  const layout = materializeLayout(source, templateLayout(source.source, THEME_PRESETS.minimal));
  const image = layout.doc.find(block => block.src === '/a.jpg');
  const replaced = { ...image, src: '/replacement.jpg', caption: '手动图题', galleryId: 'manual', galleryColumns: 1 };
  const edited = { ...layout, doc: layout.doc.map(block => block === image ? replaced : block) };
  const change = markdown => freezeContent({ title: '活动', markdown });
  assert.deepEqual(mergeContentIntoLayout(change(text.replace('活动。', '活动开始。')), edited).doc.find(b => b.uid === image.uid), replaced);
  const conflict = change(text.replace('/a.jpg', '/other.jpg'));
  assert.throws(() => mergeContentIntoLayout(conflict, edited), { code: 'PHOTO_EDIT_CONFLICT' });
  const chosen = mergeContentIntoLayout(conflict, edited, true).doc.find(b => b.uid === image.uid);
  // The manual caption belongs to /replacement.jpg, not the incoming photo.
  assert.equal(chosen.src, '/other.jpg'); assert.equal(chosen.caption, image.caption);
  assert.equal(chosen.galleryId, 'manual');
  const reordered = change('活动。\n\n![另一张](/b.jpg)\n\n![原图](/a.jpg)');
  assert.deepEqual(mergeContentIntoLayout(reordered, edited).doc.filter(b => b.src).map(b => b.src), ['/b.jpg','/replacement.jpg']);
});

test('WeChat title sync preserves a single edit and resolves competing titles in both directions', () => {
  const article = { title: '团代会', markdown: '大会开幕。' };
  const source = freezeContent(article);
  const layout = materializeLayout(source, templateLayout(source.source, THEME_PRESETS.minimal));
  layout.title = '团代会闭幕';
  const edited = { ...article, markdown: '7 月 8 日，大会开幕。' };
  const merged = mergeContentIntoLayout(freezeContent(edited), layout);
  assert.equal(merged.title, layout.title);
  assert.equal(writeLayoutToContent(edited, merged).snapshot.article.title, layout.title);
  assert.equal(writeLayoutToContent(article, { ...layout, title: '' }).snapshot.article.title, '');
  const competing = { ...edited, title: '团代会现场' };
  let uid;
  assert.throws(() => mergeContentIntoLayout(freezeContent(competing), layout), error => {
    assert.equal(error.code, 'TEXT_EDIT_CONFLICT');
    uid = error.conflicts[0].uid;
    assert.match(error.conflicts[0].content, /团代会现场/);
    assert.match(error.conflicts[0].layout, /团代会闭幕/);
    return true;
  });
  for (const side of ['content', 'layout']) {
    const written = writeLayoutToContent(competing, layout, { text: { [uid]: side } });
    const chosen = side === 'content' ? competing.title : layout.title;
    assert.equal(written.snapshot.article.title, chosen);
    assert.equal(written.layout.title, chosen);
    assert.equal(written.layout.sourceDocument.title, chosen);
  }
});

test('WeChat style selection keeps the edited layout title across imports, restyling and save', () => {
  // Render the actual selection panel without running effects or loading workspace services.
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const file = path.resolve(__dirname, '../src/WechatLayoutPanel.jsx');
  const panel = new Module(file, module);
  const workflow = load('src/utils/wechatWorkflow.js');
  const imports = {
    react: React, './utils/wechatWorkflow': workflow, './wechat/themes': load('src/wechat/themes.js'),
    './wechat/imageGroups': load('src/wechat/imageGroups.js'), './wechat/docModel': load('src/wechat/docModel.js'),
    './services/sessionToken': { getToken: () => null }, './ui/icons': { IconChevronLeft: () => null },
    './ui': { Button: () => null, SegmentedControl: () => null },
  };
  panel.require = name => imports[name] || {};
  panel._compile(babel.transformSync(fs.readFileSync(file, 'utf8'), {
    filename: file, configFile: false, babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' } }], ['@babel/preset-react', { runtime: 'classic' }]],
  }).code, file);

  const original = freezeContent({ title: '团代会', markdown: '大会开幕。' });
  const existing = materializeLayout(original, templateLayout(original.source, THEME_PRESETS.minimal));
  existing.title = '团代会闭幕';
  for (const markdown of [original.article.markdown, '7 月 8 日，大会开幕。\n\n![开幕致辞](/opening.jpg)']) {
    const confirmed = freezeContent({ ...original.article, markdown });
    const html = renderToStaticMarkup(React.createElement(panel.exports.default, { current: true, confirmed, existing }));
    assert.match(html, /<h2>团代会闭幕<\/h2>/);
    const base = mergeContentIntoLayout(confirmed, existing);
    const source = workflow.captureStyleSource(base.doc, base.title);
    const plan = templateLayout(source, { ...THEME_PRESETS.minimal, accent: '#a12536' });
    const styled = workflow.layoutArtwork(workflow.buildStyleTrial(base, { source, plan }), [], '');
    const saved = JSON.parse(JSON.stringify(workflowDraftForStorage({ stage: 'styled', confirmed, styled })));
    assert.equal(saved.styled.blockConfig.accent, '#a12536');
    assert.equal(saved.styled.title, '团代会闭幕');
    assert.equal(saved.styled.sourceDocument.title, '团代会');
    assert.equal(saved.confirmed.article.title, '团代会');
    assert.equal(layoutToMarkdown(saved.styled.doc), markdown);
    assert.equal(writeLayoutToContent(saved.confirmed.article, saved.styled).snapshot.article.title, '团代会闭幕');
  }
});

test('WeChat photo swaps and caption edits on opposite sides require choosing a complete placement', () => {
  const original = { title: '团代会', markdown: '![现场](/opening.jpg)' };
  const source = freezeContent(original);
  const layout = materializeLayout(source, templateLayout(source.source, THEME_PRESETS.minimal));
  const [image] = layout.doc;
  const swapped = { ...image, src: '/voting.jpg' };
  const captioned = { ...image, caption: '开幕发言' };
  const linked = { ...image, linkHref: 'https://campus.test/opening' };
  for (const [incoming, existing] of [[swapped, captioned], [captioned, swapped], [linked, swapped]]) {
    const draft = { ...original, markdown: layoutToMarkdown([incoming]) };
    const canvas = { ...layout, doc: [existing] };
    assert.throws(() => mergeContentIntoLayout(freezeContent(draft), canvas), { code: 'PHOTO_EDIT_CONFLICT' });
    assert.throws(() => writeLayoutToContent(draft, canvas), { code: 'PHOTO_EDIT_CONFLICT' });
    for (const [side, chosen] of [['content', incoming], ['layout', existing]]) {
      const written = writeLayoutToContent(draft, canvas, { photos: { [image.uid]: side } });
      assert.equal(written.snapshot.article.markdown, layoutToMarkdown([chosen]));
    }
  }
});

test('WeChat link target and label edits show both destinations and respect the chosen paragraph', () => {
  const article = { title: '宣讲会', markdown: '[报名](https://campus.test/old)' };
  const source = freezeContent(article);
  const layout = materializeLayout(source, templateLayout(source.source, THEME_PRESETS.minimal));
  const [first] = layout.doc;
  const updated = article.markdown.replace('/old', '/new');
  const renamed = article.markdown.replace('报名', '现场报名');
  assert.equal(writeLayoutToContent({ ...article, markdown: updated }, layout).snapshot.article.markdown, updated);
  for (const [content, canvas] of [[updated, renamed], [renamed, updated], [updated, updated.replace('/new', '/other')]]) {
    const draft = { ...article, markdown: content };
    const html = freezeContent({ ...article, markdown: canvas }).source.doc[0].html;
    const edited = { ...layout, doc: [{ ...first, html }] };
    assert.throws(() => mergeContentIntoLayout(freezeContent(draft), edited), {
      code: 'TEXT_EDIT_CONFLICT', conflicts: [{ uid: first.uid, content, layout: canvas }],
    });
    for (const [side, expected] of [['content', content], ['layout', canvas]]) {
      const written = writeLayoutToContent(draft, edited, { text: { [first.uid]: side } });
      assert.equal(written.snapshot.article.markdown, expected);
      const target = expected.match(/\]\(([^)]+)\)/)[1];
      assert.ok(docToHtmlRaw(written.layout.doc, {}).html.includes('href="' + target + '"'));
    }
  }
});

test('已发稿选段在画布编辑、回写和再次排版后仍是字面文字', () => {
  const { plainTextToManuscriptMarkdown } = load('src/utils/manuscriptHandoff.js');
  const excerpt = '**保留原样**\n# 现场记录\n> 并非引用\n---\n[报名](/join) 与 ![示例](PHOTO:31)\\结束';
  const article = { title: '现场记录', markdown: plainTextToManuscriptMarkdown(excerpt) };
  const source = freezeContent(article);
  const layout = materializeLayout(source, templateLayout(source.source, THEME_PRESETS.minimal));
  assert.equal(layout.doc.length, 1);
  layout.doc[0].html += '，<strong>补充</strong>了<em>时间</em>和<a href="/sign_up?a=1&amp;b=2">入口[一]</a>。';
  const { snapshot } = writeLayoutToContent(article, layout);
  const expected = article.markdown + '，**补充**了*时间*和[入口\\[一\\]](/sign_up?a=1&b=2)。';
  assert.equal(snapshot.article.markdown, expected);
  assert.deepEqual(snapshot.source.doc.map(block => block.type), ['body']);
  assert.equal(renderDraftArticle(snapshot.article.markdown), '<p>' + excerpt.replace('>', '&gt;') +
    '，<strong>补充</strong>了<em>时间</em>和<a href="/sign_up?a=1&b=2">入口[一]</a>。</p>\n');
  const reopened = { ...snapshot.article, markdown: editorMarkdown(editorDocument(snapshot.article.markdown)).markdown };
  const confirmed = freezeContent(reopened);
  const restyled = materializeLayout(confirmed, templateLayout(confirmed.source, THEME_PRESETS.formal));
  assert.equal(writeLayoutToContent(reopened, restyled).snapshot.article.markdown, expected);
});

test('画布标题、引用和分隔线保留编排，块内的字面符号不产生新格式', () => {
  const markdown = String.raw`## 访谈 \*\*原文\*\*

> \# 记录
> \> 回答

---

### [**报名**](/sign_up) 与 *说明*`;
  const source = freezeContent({ title: '开放日', markdown });
  assert.equal(layoutToMarkdown(source.source.doc), markdown);
});

test('两端替换同一链接时，字面星号与真实加粗仍是不同的改稿', () => {
  const article = { title: '开放日', markdown: '## [报名](/join)' };
  const source = freezeContent(article);
  const layout = materializeLayout(source, templateLayout(source.source, THEME_PRESETS.minimal));
  const [heading] = layout.doc;
  layout.doc[0] = { ...heading, content: '**现场报名**', html: undefined };
  const draft = { ...article, markdown: '## **现场报名**' };
  assert.throws(() => writeLayoutToContent(draft, layout), {
    code: 'TEXT_EDIT_CONFLICT',
    conflicts: [{ uid: heading.uid, content: '**现场报名**', layout: String.raw`\*\*现场报名\*\*` }],
  });
});

test('画布回写不改变原稿的列表、代码和表格', () => {
  const markdown = ['- 会场\n- 主持人', '* 讲座\n* 讨论', '1. 签到\n2. 领取 `活动_ID`',
    '日期 | 地点\n--- | ---\n周一 | 礼堂', '~~~md\n# 示例\n**加粗**\n~~~'].join('\n\n');
  const source = freezeContent({ title: '日程', markdown });
  const layout = materializeLayout(source, templateLayout(source.source, THEME_PRESETS.minimal));
  assert.equal(writeLayoutToContent(source.article, layout).snapshot.article.markdown, markdown);
});

test('layoutToMarkdown writes layout text/images back and refuses raw blocks', () => {
  const markdown = '导语。\n\n## 现场\n\n第一段。\n\n![图题](/img/a.jpg)';
  const confirmed = freezeContent({ title: '题', markdown });
  const layout = materializeLayout(confirmed, { ...templateLayout(confirmed.source, THEME_PRESETS.minimal), imageLayout: 'single' }, {});
  const text = layoutToMarkdown(layout.doc);
  assert.match(text, /导语/);
  assert.match(text, /## 现场/);
  assert.match(text, /第一段/);
  assert.match(text, /!\[图题\]\(\/img\/a\.jpg\)/);
  assert.equal(layoutToMarkdown([{ uid: 'r1', kind: 'raw', html: '<p>整文导入</p>' }]), null);
  assert.equal(layoutToMarkdown([]), '');
});

test('both sync directions offer competing paragraph edits and preserve independent edits and styles', () => {
  const article = { title: '活动', markdown: '原段落\n\n## 正文\n\n原文字\n\n## 结尾\n\n原结尾' };
  const source = freezeContent(article);
  const layout = materializeLayout(source, templateLayout(source.source, THEME_PRESETS.minimal));
  const first = layout.doc[0].uid, last = layout.doc.at(-1).uid;
  layout.doc[0] = { ...layout.doc[0], html: '排版稿改动', manualStyle: true, accent: '#912345' };
  layout.doc[layout.doc.length - 1] = { ...layout.doc.at(-1), html: '排版稿结尾' };
  const draft = { ...article, markdown: article.markdown.replace('原段落', '内容稿改动').replace('原文字', '内容稿正文') };
  const conflict = error => {
    assert.equal(error.code, 'TEXT_EDIT_CONFLICT');
    assert.deepEqual(error.conflicts, [{ uid: first, content: '内容稿改动', layout: '排版稿改动' }]);
    return true;
  };
  assert.throws(() => mergeContentIntoLayout(freezeContent(draft), layout), conflict);
  assert.throws(() => writeLayoutToContent(draft, layout), conflict);
  assert.equal(layout.doc[0].html, '排版稿改动');

  const contentChoice = mergeContentIntoLayout(freezeContent(draft), layout, { text: { [first]: 'content' } });
  assert.equal(contentChoice.doc[0].html, '内容稿改动');
  assert.equal(contentChoice.doc[0].accent, '#912345');
  assert.equal(contentChoice.doc[0].manualStyle, true);
  assert.equal(contentChoice.doc.at(-1).uid, last);
  assert.equal(contentChoice.doc.at(-1).html, '排版稿结尾');
  const layoutChoice = writeLayoutToContent(draft, layout, { text: { [first]: 'layout' } });
  assert.equal(layoutChoice.snapshot.article.markdown, '排版稿改动\n\n## 正文\n\n内容稿正文\n\n## 结尾\n\n排版稿结尾');
  assert.equal(layoutChoice.layout.doc[0].blockId, layout.doc[0].blockId);

  const formatOnly = { ...article, markdown: article.markdown.replace('原段落', '**原段落**') };
  assert.equal(mergeContentIntoLayout(freezeContent(formatOnly), layout).doc[0].html, '排版稿改动');
  const removed = { ...draft, markdown: draft.markdown.replace('内容稿改动\n\n', '') };
  assert.throws(() => writeLayoutToContent(removed, layout), {
    code: 'TEXT_EDIT_CONFLICT', conflicts: [{ uid: first, content: null, layout: '排版稿改动' }],
  });
  const withoutFirst = { ...layout, doc: layout.doc.slice(1) };
  assert.throws(() => mergeContentIntoLayout(freezeContent(draft), withoutFirst), {
    code: 'TEXT_EDIT_CONFLICT', conflicts: [{ uid: first, content: '内容稿改动', layout: null }],
  });
  const restored = mergeContentIntoLayout(freezeContent(draft), withoutFirst, { text: { [first]: 'content' } });
  assert.equal(restored.doc[0].html, '内容稿改动');
});

test('cropped photo writeback preserves gallery versions and rejects local-only crops without losing draft content', () => {
  const group = imageGroupMarker({ galleryId: 'side-by-side', galleryColumns: 1 });
  const article = { title: '活动', markdown: `原稿\n\n${group}![旧图题](PHOTO:31)\n\n${group}![第二张](PHOTO:32)`,
    photos: [{ id: 31, url: '/shared.jpg' }, { id: 32, url: '/shared.jpg' }] };
  const source = freezeContent(article);
  const layout = materializeLayout(source, templateLayout(source.source, THEME_PRESETS.minimal));
  const bytes = 'data:image/jpeg;base64,' + 'A'.repeat(128 * 1024);
  const galleryCrop = '/api/image/uploads/crop-31.jpg?ma=authorized';
  const cropped = { ...layout.doc[1], src: galleryCrop, originalImageSrc: '/shared.jpg', caption: '新[图题]',
    altText: '人物站在会场', galleryStyle: 'manual-gallery', manualStyle: true };
  layout.doc[1] = cropped;
  const next = writeLayoutToContent(article, layout);
  assert.doesNotMatch(JSON.stringify(next.snapshot), /data:image/);
  assert.ok(next.snapshot.article.markdown.includes(`${galleryCrop}#mamage-photo=31`));
  assert.doesNotMatch(next.snapshot.article.markdown, /\/shared\.jpg#mamage-photo=31/);
  assert.match(next.snapshot.article.markdown, /\/shared\.jpg#mamage-photo=32/);
  assert.equal(next.snapshot.article.photos.find(photo => Number(photo.id) === 31).url, galleryCrop);
  const images = next.snapshot.source.doc.filter(block => block.type === 'imageCard');
  assert.deepEqual(images.map(block => [block.photoId, block.galleryId, block.galleryColumns]), [
    [31, 'side-by-side', 1], [32, 'side-by-side', 1],
  ]);
  assert.equal(images[0].caption, '新[图题]');
  assert.equal(images[0].altText, '人物站在会场');
  assert.deepEqual(next.layout.doc[1], cropped);
  const { indexArticleDescriptions } = load('src/utils/newsPhotoSelection.js');
  const editor = editorDocument(next.snapshot.article.markdown, indexArticleDescriptions(next.snapshot.article.photos));
  assert.equal(editorPhotoGroups(editor)[0].items[0].node.attrs.altText, '人物站在会场');
  const inEditor = editorMarkdown(editor).markdown;
  assert.deepEqual(freezeContent({ ...next.snapshot.article, markdown: inEditor }).source.doc
    .filter(block => block.type === 'imageCard').map(({ uid, ...block }) => block),
  images.map(({ uid, ...block }) => block));
  const storage = workflowDraftForStorage({ stage: 'content', confirmed: next.snapshot, styled: next.layout });
  assert.deepEqual(storage.confirmed, next.snapshot);
  assert.deepEqual(storage.styled, next.layout);
  assert.doesNotMatch(JSON.stringify(storage), /data:image/);
  const later = freezeContent({ ...next.snapshot.article, markdown: next.snapshot.article.markdown.replace('原稿', '后续文字') });
  assert.deepEqual(mergeContentIntoLayout(later, next.layout).doc[1], cropped);
  const localCrop = { ...cropped, src: bytes };
  const localLayout = { ...layout, doc: layout.doc.map(block => block.uid === cropped.uid ? localCrop : block) };
  const before = JSON.stringify({ article, layout: localLayout });
  const unavailable = /排版裁切版本无法回写.*本次未更新内容稿，排版稿仍保留/;
  assert.throws(() => writeLayoutToContent(article, localLayout), unavailable);
  assert.equal(JSON.stringify({ article, layout: localLayout }), before);
  const localWorkflow = workflowDraftForStorage({ stage: 'styled', confirmed: source, styled: localLayout });
  assert.deepEqual(localWorkflow.confirmed, source);
  assert.equal(localWorkflow.styled, null);
  assert.doesNotMatch(JSON.stringify(localWorkflow), /data:image/);
  const withoutSource = { ...localCrop, photoId: undefined, originalImageSrc: undefined };
  assert.throws(() => writeLayoutToContent(null, { doc: [withoutSource] }), unavailable);
  assert.throws(() => writeLayoutToContent(null, { doc: [{ ...withoutSource, src: '' }] }), /缺少可复用的原图地址/);
});

test('createHistory snapshot/restore keeps the undo stack across reloads', () => {
  const history = createHistory([{ uid: 'a' }]);
  history.push([{ uid: 'b' }]);
  history.push([{ uid: 'c' }]);
  const saved = JSON.parse(JSON.stringify(history.snapshot(10)));
  const restored = createHistory([{ uid: 'stale' }]);
  assert.equal(restored.restore(saved), true);
  assert.equal(restored.canUndo(), true);
  assert.deepEqual(restored.undo(), [{ uid: 'b' }]);
  assert.deepEqual(restored.undo(), [{ uid: 'a' }]);
  assert.equal(restored.canUndo(), false);
});

test('splitGallery/mergeGallery handle layout image groups', () => {
  const doc = [
    { uid: 'p', kind: 'para', type: 'body', html: 'x' },
    { uid: 'i1', kind: 'styled', type: 'imageCard', src: '/1.jpg', galleryId: 'g1', galleryColumns: 2, galleryStyle: 'builtin-gallery-carousel' },
    { uid: 'i2', kind: 'styled', type: 'imageCard', src: '/2.jpg', galleryId: 'g1', galleryColumns: 2, galleryStyle: 'builtin-gallery-carousel' },
    { uid: 'i3', kind: 'styled', type: 'imageCard', src: '/3.jpg', galleryId: 'g1', galleryColumns: 2, galleryStyle: 'builtin-gallery-carousel' },
    { uid: 'i4', kind: 'styled', type: 'imageCard', src: '/4.jpg' },
  ];
  const split = splitGallery(doc, 'i2');
  for (const block of split.slice(1, 4)) {
    assert.equal(block.galleryId, undefined);
    assert.equal(block.galleryColumns, undefined);
    assert.equal(block.galleryStyle, null);
  }
  assert.equal(split[4].uid, 'i4');
  assert.equal(splitGallery(doc, 'i4'), doc, 'single image needs no split');
  const merged = mergeGallery(doc, ['i3', 'i4']);
  assert.equal(merged[3].galleryId, merged[4].galleryId);
  assert.notEqual(merged[3].galleryId, 'g1', 'non-selected neighbors stay in their own group');
  assert.equal(merged[4].galleryColumns, 2);
  assert.equal(mergeGallery(doc, ['i1', 'i4']), doc, 'non-adjacent images cannot merge');
  assert.equal(mergeGallery(doc, ['i1', 'p']), doc, 'non-image blocks cannot merge');
});

test('files and backups retain their purpose across long titles and older archive formats', () => {
  const legacy = name => compositionBackupKind({ name, draftKind: 'layout' });
  assert.equal(legacy('校园活动 · 排版稿 · 2026/11/6 21:50:00'), 'layout');
  assert.equal(legacy('校园活动 · 排版稿 · 2026/11/6'), 'layout');
  assert.equal(legacy('校园活动 · 排版稿 · 会审意见'), null);
  assert.equal(compositionBackupKind({ name: '长'.repeat(120), draftKind: 'content' }), 'content');
  assert.equal(compositionBackupKind({ name: '内容归档', draftKind: 'layout', isBackup: true }), 'layout');
  assert.equal(compositionBackupKind({ name: '活动 · 排版稿 · 2026/11/6', draftKind: 'layout', isBackup: false }), null);
  const suffix = ' · 排版稿 · 2026/11/6 21:50:00';
  const name = compositionName('迎'.repeat(120 - suffix.length - 1) + '🎓毕业', suffix);
  assert.ok(name.length <= 120 && name.endsWith(suffix));
  assert.equal(name.includes('\uFFFD') || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(name), false);
});

test('queued station edits stay with the initiating login even if account events arrive late', async () => {
  const station = load('src/services/transferStore.js');
  const previousWindow = global.window, previousStorage = global.localStorage;
  const data = new Map([['mamage_jwt_token','first-session']]);
  global.localStorage = {getItem:key=>data.get(key), setItem:(key,value)=>data.set(key,value), removeItem:key=>data.delete(key)};
  let release;
  global.window = {navigator:{locks:{request:(_key, work)=>new Promise(resolve=>{ release = () => resolve(work()); })}}};
  try {
    station.setStationUser(7);
    const oldLogin = station.addMany([{id:81}]);
    data.set('mamage_jwt_token','second-session');
    release();
    assert.equal(await oldLogin, null);
    const oldScope = station.addMany([{id:82}]);
    station.setStationUser(9);
    station.setStationUser(7);
    release();
    assert.equal(await oldScope, null);
    assert.equal(station.getCount(), 0);
    assert.equal(data.has('photo-transfer-selection:7'), false);
  } finally {
    station.setStationUser(null);
    if (previousWindow === undefined) delete global.window; else global.window = previousWindow;
    if (previousStorage === undefined) delete global.localStorage; else global.localStorage = previousStorage;
  }
});

test('storing a full album writes and notifies once and counts repeated media IDs across input formats', async () => {
  const station = load('src/services/transferStore.js');
  const previous = global.localStorage;
  const entries = new Map();
  let writes = 0;
  global.localStorage = {
    getItem: key => entries.get(key), setItem: (key, value) => { writes++; entries.set(key, value); },
    removeItem: key => entries.delete(key),
  };
  station.setStationUser(17);
  let notifications = 0;
  const stop = station.subscribe(() => { notifications++; });
  notifications = 0;
  try {
    const batch = Array.from({ length: 1000 }, (_, index) => ({
      id: index + 1, url: '/fixture/shared-original', tags: '["归档","活动"]', projectId: 44, eventDate: '2026-12-02',
    }));
    const result = await station.addMany(batch);
    assert.equal(writes, 1);
    assert.equal(notifications, 1);
    assert.deepEqual(result, { added: 1000, duplicates: 0, full: 0, invalid: 0 });
    assert.deepEqual(await station.addMany([{ ...batch[0], id: '1' }, { id: 1001, url: '/new' }, null]),
      { added: 0, duplicates: 1, full: 1, invalid: 1 });
    assert.equal(writes, 1);
    assert.deepEqual(station.getAll()[0].tags, ['归档', '活动']);
    assert.equal(station.getAll()[0].eventDate, '2026-12-02');
    assert.equal(station.getAll()[0].projectId, 44);
    await station.removeById('1');
    assert.equal(station.getCount(), 999);
    global.localStorage.setItem = () => { throw new Error('fixture storage unavailable'); };
    assert.equal(await station.removeById('2'), false, 'A failed removal write must be reported to the caller');
    assert.equal(station.getCount(), 998);
    assert.equal(await station.clear(), true, 'Clearing frees the storage entry without allocating another one');
    assert.equal(entries.has('photo-transfer-selection:17'), false);
    assert.equal(station.getCount(), 0);
  } finally {
    stop();
    station.setStationUser(null);
    if (previous === undefined) delete global.localStorage; else global.localStorage = previous;
  }
});

test('WeChat image pack skips empty crop spacers without renumbering editable photos or dropping authored images', t => {
  const { listLayoutPhotos, listRawPhotos } = load('src/wechat/docModel.js');
  // Use the existing offline HTML parser for the DOM surface used by the photo list.
  const cheerio = Module.createRequire(path.resolve(__dirname, '../../server/package.json'))('cheerio');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'DOMParser', previous);
    else delete globalThis.DOMParser;
  });
  globalThis.DOMParser = class {
    parseFromString(html) {
      const $ = cheerio.load(html);
      for (const node of $('*')) {
        node.parentElement = node.parent;
        node.localName = node.name;
        node.getAttribute = key => node.attribs[key] ?? null;
        node.querySelectorAll = selector => $(node).find(selector).toArray();
        node.closest = selector => $(node).closest(selector)[0] || null;
        node.style = $(node).css();
        node.remove = () => $(node).remove();
      }
      return { body: $('body')[0] };
    }
  };
  const html = '<section style="background-image:url(/1.png);background-size:40px 20px">'
    + '<span><img src="/spacer.png" style="opacity:0"></span><img src="/2.png">'
    + '<img alt="" src="/blank.png" style="visibility:hidden">'
    + '<img src="/3.png" alt="作者原图" style="opacity:0"><img src="/2.png" style="opacity:0.2">'
    + '<section style="background-image:url(/4.png)"><img src="/5.png" style="opacity:0"></section>'
    + '</section><img src="/6.png" style="opacity:0">';
  const raw = { kind: 'raw', html };
  const card = { kind: 'styled', type: 'imageCard', src: '/7.png', photoId: 7 };
  const pack = listLayoutPhotos([raw, card]);
  assert.deepEqual(pack.map(photo => photo.url), ['/1.png', '/2.png', '/3.png', '/2.png', '/4.png', '/5.png', '/6.png', '/7.png']);
  assert.equal(pack.at(-1).photoId, 7);
  assert.equal(listRawPhotos(html)[2].url, '/2.png');
});

test('cropped images and inline artwork count in the layout and export while saved template slots remain available', () => {
  const { PLACEHOLDER_IMAGE, PREVIEW_IMG, isPlaceholderImage } = load('src/wechat/imagePlaceholders.js');
  const { computeDocStats, markdownToDoc } = load('src/wechat/docModel.js');
  const { ARTICLE_TEMPLATES } = load('src/wechat/articleTemplates.js');
  const legacy = markdownToDoc(ARTICLE_TEMPLATES[0].markdown).filter(block => block.type === 'imageCard');
  assert.ok(legacy.length && legacy.every(block => isPlaceholderImage(block.src)));
  const png = 'data:image/png;base64,ABCD', art = 'data:image/svg+xml,%3Csvg%2F%3E';
  const doc = [PLACEHOLDER_IMAGE, PREVIEW_IMG, '', png, art].map(src => ({ ...legacy[0], src }));
  doc.push({ kind:'raw', html:`<img alt="placeholder" src="${PLACEHOLDER_IMAGE}"><img src='${png}'><img src=/images/art.jpg>` });
  assert.equal(computeDocStats(doc).images, 4);
  assert.equal(docToHtmlRaw(doc).imageCount, 4);
  assert.equal(isPlaceholderImage(png), false);
  assert.equal(isPlaceholderImage(art), false);
});

test('distinct picture descriptions reach the rich text editor, frozen layout and copied HTML without changing the caption', () => {
  const { withArticleDescriptions, indexArticleDescriptions } = load('src/utils/newsPhotoSelection.js');
  const source = [{ id: 1, url: '/a.jpg' }, { id: 2, url: '/b.jpg' }];
  const photos = withArticleDescriptions(source, [{ id: 1, alt: '手指向“入口” & A', caption: '新生报到' }]);
  const altFor = indexArticleDescriptions(photos);
  assert.equal(altFor('/a.jpg'), photos[0].altText);
  assert.equal(altFor('/b.jpg'), undefined);
  assert.equal(indexArticleDescriptions([{...photos[0], altText:''}, ...photos])('/a.jpg'), '');
  assert.deepEqual(withArticleDescriptions(source, null), source);
  assert.equal(indexArticleDescriptions([...photos, {id:3, url:'/a.jpg'}])('/a.jpg'), undefined);
  assert.equal(indexArticleDescriptions([{altText:'缺少编号'}])('/other.jpg'), undefined);
  const markdown = '![新生报到](/a.jpg)\n\n![第二张](/b.jpg)';
  const editor = editorDocument(markdown, altFor);
  assert.equal(editor.firstChild.attrs.altText, photos[0].altText);
  assert.equal(editor.firstChild.textContent, '新生报到');
  const article = { title:'校园', markdown, photos };
  assert.notEqual(contentSignature(article), contentSignature({...article, photos:source}));
  const frozen = freezeContent(article), layout = materializeLayout(frozen, templateLayout(frozen.source, THEME_PRESETS.minimal));
  const html = docToHtmlRaw(layout.doc).html;
  assert.match(html, /<img[^>]*alt="手指向“入口” &amp; A"[^>]*src="\/a.jpg"/);
  assert.match(html, /新生报到/);
  assert(!html.match(/<img[^>]*alt="手指向“入口” &amp; A"[^>]*src="\/b.jpg"/));
  const observed = { type:'imageGroup', source:'observed', galleryKind:'carousel', slots:2,
    htmlTemplate:'<svg><image href="{{photo_0}}" data-gallery-slot="0"></image><image href="{{photo_1}}" data-gallery-slot="1"></image><image href="{{photo_0}}" data-gallery-slot="0"></image></svg>' };
  const { observedGalleryHtml } = load('src/wechat/observedGallery.js');
  const blocks = layout.doc.filter(b => b.type === 'imageCard');
  assert.match(observedGalleryHtml(blocks, observed), /aria-label="手指向“入口” &amp; A"/);
  assert.match(observedGalleryHtml(blocks, observed), /aria-hidden="true"/);
  assert.match(observedGalleryHtml(blocks, observed, { compatible:true }), /alt="手指向“入口” &amp; A"/);
});

test('picture suggestions fill the most slots with distinct sources and preserve earlier editorial choices', async () => {
  const { selectSlotPhotos } = await import('../src/wechat/selectSlotPhotos.mjs');
  const photo = (id, key = id) => ({ id, selectionKey: key });
  const slot = semantic => ({ uid: semantic, semantic });
  const queries = new Map([['stage', { items: [photo('first', 'a'), photo('second', 'b')] }],
    ['podium', { items: [photo('copy', 'a')] }]]);
  const slots = [slot('stage'), slot('podium')];
  assert.deepEqual([...selectSlotPhotos(slots, queries, {})], [['stage', 'second'], ['podium', 'copy']]);
  const previous = { manual: { selectedId: 'chosen', items: [photo('chosen', 'b')] } };
  assert.deepEqual([...selectSlotPhotos(slots, queries, previous)], [['stage', 'first']]);
  previous.manual.skipped = true;
  assert.equal(selectSlotPhotos(slots, queries, previous).size, 2);
  assert.deepEqual([...selectSlotPhotos(slots, queries, previous, new Set(['a']))], [['stage','second']]);
});

test('layout image matches keep external URL parameters and recognize refreshed local image signatures', async () => {
  const { indexLayoutPhotos } = await import('../src/wechat/selectSlotPhotos.mjs');
  const matches = indexLayoutPhotos([
    { url: 'data:image/jpeg;base64,abc', originalUrl: '/api/image/uploads/campus.jpg?ma=before', photoId: 12 },
    { url: 'https://example.test/api/image/uploads/banner.jpg?ma=first' },
    { url: '/render?slide=1' }, { url: '', photoId: 90 },
  ], 'https://mamage.test');
  assert.ok(matches({id: 12, url:'/different-edition'}));
  assert.ok(matches({id: 22, url:'/api/image/uploads/campus.jpg?ma=after'}));
  assert.ok(matches({id: 23, thumbUrl:'https://example.test/api/image/uploads/banner.jpg?ma=first'}));
  assert.ok(!matches({id: 24, url:'https://example.test/api/image/uploads/banner.jpg?ma=other'}));
  assert.ok(!matches({id: 25, url:'/render?slide=2'}));
  assert.ok(!matches({id: 90, url:'/another.jpg'}));
});

test('公众号恢复同批稿时，编辑器加载期间另一标签保存或删除的稿件不会被覆盖', async t => {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const { default: useStorage } = load('src/useNewsDraftStorage.js');
  const { articleKey, readDraftSnapshot } = load('src/utils/wechatDraftState.js');
  const base = newsDraftKey(7, 9), key = articleKey(base, 'school');
  const raw = JSON.stringify({ batchId: 7, selectedChannels: ['wechat_article'],
    channelContent: { wechat_article: { title: '旧标题' } } });
  const data = new Map([[key, raw]]);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: name => data.get(name) ?? null, setItem: (name, value) => data.set(name, value),
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
  const file = path.resolve(__dirname, '../src/useWechatDraftRecovery.js');
  const recovery = new Module(file, module);
  const imports = {
    react: { ...React, useLayoutEffect: React.useMemo },
    './useWechatDraftSnapshots': { useWechatDraftSnapshots: () => ({ snapshots: [{ ...readDraftSnapshot(key), id: 'school' }] }) },
    './services/newsMatrixService': { getBatch: async () => ({ batchId: 7, status: 'succeeded', recovery: {},
      jobs: [{ channelKey: 'wechat_article', jobId: 4, status: 'succeeded' }] }) },
    './services/sessionToken': { getToken: () => null },
    './services/wechatRecoveryPhotosService': { recoveryPhotoReferences: () => [] },
    './ui': { Toast: { error: assert.fail, warning: assert.fail } },
  };
  recovery.require = name => imports[name] || load('src/' + name.slice(2) + (path.extname(name) ? '' : '.js'));
  recovery._compile(babel.transformFileSync(file, { configFile: false, babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' } }]] }).code, file);
  let library, initialDraft;
  renderToStaticMarkup(React.createElement(() => {
    library = recovery.exports.default(base, (draft, id) => { assert.equal(id, 'school'); initialDraft = draft; });
    return null;
  }));
  await library.open(library.drafts[0]);
  assert.equal(initialDraft.batchStatus, 'succeeded');
  assert.ok(!JSON.stringify(initialDraft).includes(key));
  const newer = JSON.stringify({ ...JSON.parse(raw), channelContent: { wechat_article: { title: '新标题' } } });
  for (const current of [newer, null, raw]) {
    if (current === null) data.delete(key);
    else data.set(key, current);
    let storage, failure;
    renderToStaticMarkup(React.createElement(() => {
      storage = useStorage(key, (_, reason) => { failure = reason; });
      return null;
    }));
    const { draft } = storage.readDraft(initialDraft);
    assert.equal(storage.storeDraft(draft), current === raw);
    assert.equal(failure, current === raw ? undefined : 'conflict');
    storage.publish({ ...draft })?.();
    assert.equal(storage.flush(), current === raw);
    if (current !== raw) assert.equal(localStorage.getItem(key), current);
    else assert.equal(JSON.parse(data.get(key)).batchStatus, 'succeeded');
  }
});

// Run the actual writer and its draft store in memory. Server rendering skips browser
// effects, so run the writer's restore/publish callbacks when their dependencies change.
function renameAndReopenWechatDraft(t, content, title, selectedPhotos = []) {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const { default: useStorage } = load('src/useNewsDraftStorage.js');
  const { articleKey } = load('src/utils/wechatDraftState.js');
  const key = articleKey(newsDraftKey(7, 9), 'legacy');
  const channel = 'wechat_article';
  const data = new Map([[key, JSON.stringify({ activeChannelKey: channel, selectedChannels: [channel],
    channelContent: { [channel]: content }, selectedPhotos })]]);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: name => data.get(name) ?? null, setItem: (name, value) => data.set(name, value),
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });

  let storage, editor, toolbar, article;
  const progress = { restoreBatchTracking() {}, generationBaseRef: { current: {} }, channelJobs: {} };
  const imports = {
    react: { ...React, useLayoutEffect: React.useMemo, createElement(type, props) {
      if (props?.onChangeTitle) editor = props;
      if (props?.onCompose) toolbar = props;
      return { type, props };
    } },
    './useNewsDraftStorage': (...args) => (storage = useStorage(...args)),
    './useNewsContent': load('src/useNewsContent.js'),
    './services/newsMatrixService': load('src/utils/mediaPlatforms.js'),
    './services/transferStore': load('src/utils/photoMedia.js'),
    './services/sessionToken': { getToken: () => null }, './ui': { Layout: {}, Toast: { warning: assert.fail } },
    './useNewsBatchProgress': () => progress,
    './wechat/useNewsImageDownload': { useNewsImageDownload: () => [] },
    './useNewsStationDrop': () => ({}), './useNewsCapabilities': () => ({ generationDisabled: true }),
    './useNewsDispatch': () => ({}), './useNewsEditHistory': () => ({}), './useMaxWidth': () => false,
  };
  const file = path.resolve(__dirname, '../src/AiNewsWriter.jsx');
  const writer = new Module(file, module);
  writer.require = name => imports[name] || (name.startsWith('./utils/')
    ? load('src/' + name.slice(2) + (path.extname(name) ? '' : '.js')) : {});
  writer._compile(babel.transformFileSync(file, { configFile: false, babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' } }], ['@babel/preset-react', { runtime: 'classic' }]],
  }).code, file);

  function open(rename) {
    editor = toolbar = null;
    let pending = rename;
    function Session() {
      const writerElement = writer.exports.default({ currentUser: { id: 7 }, workspaceId: 9,
        initialChannelKey: channel, draftStorageKey: key, onOpenComposer: value => { article = value; } });
      writerElement.type(writerElement.props);
      if (editor && pending) {
        assert.equal(editor.title, content.title);
        pending = false;
        editor.onChangeTitle(title);
      }
      return null;
    }
    renderToStaticMarkup(React.createElement(Session));
    assert.ok(editor && toolbar);
  }
  open(true);
  assert.equal(storage.flush(), true);
  open();
  const persisted = JSON.parse(data.get(key));
  assert.ok(persisted.localDraftRevision);
  assert.equal(editor.title, title);
  assert.deepEqual(toolbar.content, persisted.channelContent[channel]);
  return { saved: toolbar.content, compose() { toolbar.onCompose(); return article; } };
}

test('微信旧稿：仅改标题保留 HTML 正文、署名、图片和手写题注', t => {
  const generatedHtml = '<p>现场手改正文</p><figure><img src="/31.jpg"><figcaption>毕业合影</figcaption></figure><p>初审：周老师</p>';
  const { saved } = renameAndReopenWechatDraft(t, { title: '旧标题', markdownText: '', generatedHtml }, '毕业典礼回顾');
  assert.equal(saved.title, '毕业典礼回顾');
  assert.equal(saved.generatedHtml, generatedHtml);
});

test('微信旧稿：改标题再套模板时合并稿件自带图片与所选图片，保留正文图序和题注', t => {
  const draft = renameAndReopenWechatDraft(t, {
    title: '旧标题', markdownText: '现场手改正文\n\n![毕业合影](PHOTO:31)\n\n![校友发言](PHOTO:32)\n\n初审：周老师',
    photos: [{ id: 31, url: '/31.jpg', caption: '旧题注' }],
  }, '毕业典礼回顾', [{ id: 32, url: '/32.jpg' }]);
  const article = draft.compose();
  assert.equal(article.markdown, draft.saved.markdownText);
  assert.deepEqual(article.photos.map(photo => photo.id).sort(), [31, 32]);
  const confirmed = freezeContent(article);
  const layout = materializeLayout(confirmed, templateLayout(confirmed.source, THEME_PRESETS.minimal));
  assert.equal(layout.title, '毕业典礼回顾');
  assert.deepEqual(layout.doc.filter(b => b.type === 'imageCard').map(b => [b.photoId, b.src, b.caption]),
    [[31, '/31.jpg', '毕业合影'], [32, '/32.jpg', '校友发言']]);
  const { html, imageCount } = docToHtmlRaw(layout.doc);
  assert.equal(imageCount, 2);
  assert.match(html, /现场手改正文.*\/31\.jpg.*毕业合影.*\/32\.jpg.*校友发言.*初审：周老师/s);
});

test('confirmed photo references retain their selected record when two photos share the same URL', () => {
  const photos = [
    {id: 31, url:'/shared.jpg', altText:'第一张说明'}, {id: 32, url:'/shared.jpg', altText:'第二张说明'},
  ];
  const article = {title:'活动', photos, markdown:'![图题](PHOTO:32)\n\n![来源未指定](/shared.jpg)'};
  const source = freezeContent(article);
  assert.deepEqual(source.source.doc.map(block => [block.photoId, block.altText]), [[32,'第二张说明'],[undefined,undefined]]);
  const layout = materializeLayout(source, templateLayout(source.source, THEME_PRESETS.minimal));
  const changed = mergeContentIntoLayout(freezeContent({...article, markdown:article.markdown.replace('PHOTO:32','PHOTO:31')}), layout);
  assert.deepEqual([changed.doc[0].src, changed.doc[0].photoId, changed.doc[0].altText], ['/shared.jpg',31,'第一张说明']);
});
