const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { registerHooks } = require('node:module');
const { join } = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');

const src = pathToFileURL(__dirname + '/../src/').href;
const hooks = registerHooks({
  resolve(name, context, next) {
    const local = context.parentURL?.startsWith(src) && /^\.{1,2}\/[\w/-]+$/.test(name);
    return next(local ? name + '.js' : name, context);
  },
});
const { compositionBackupKind } = require('../src/utils/wechatDraftState.js');
const { freezeContent, mergeContentIntoLayout, writeLayoutToContent } = require('../src/utils/wechatWorkflow.js');
hooks.deregister();

// Exercise the dialog's actual confirmation callbacks without loading the app or contacting a server.
const dialog = readFileSync(join(__dirname, '../src/WechatDraftBackups.jsx'), 'utf8');
const bindRestore = new Function('compositionBackupKind', 'kind', 'Modal', 'onRestoreContent', 'onRestoreLayout', `
  const currentArticle = () => null, currentLayout = () => null, draftName = item => item.name;
  const isBusy = () => false, onClose = () => {}, onRestoreError = error => { throw error; };
  ${dialog.slice(dialog.indexOf('  const confirmRestore ='), dialog.indexOf('  const restore ='))}
  return confirmRestore;
`);

test('恢复类型与列表一致，旧版内容备份不能替换排版稿', () => {
  const article = { markdown: '内容原稿' };
  for (const [item, kind] of [
    [{ name: '校报 · 内容稿 · 2025/7/1 12:00', sourceDocument: article }, 'content'],
    [{ name: '校报 · 排版稿 · 2025/7/1 12:00', sourceDocument: article }, 'layout'],
    [{ isBackup: true, draftKind: 'content', sourceDocument: article }, 'content'],
    [{ isBackup: true, draftKind: 'layout', sourceDocument: article }, 'layout'],
  ]) {
    const calls = [];
    const listed = compositionBackupKind(item);
    assert.equal(listed, kind);
    const restore = bindRestore(compositionBackupKind, listed, { confirm: modal => modal.onOk() },
      value => calls.push(['content', value]), value => calls.push(['layout', value]));
    restore(item, new AbortController().signal);
    assert.deepEqual(calls, [[kind, kind === 'content' ? article : item]]);
  }
});

test('详情未标类型时沿用列表类型，类型明确变化时中止恢复', () => {
  const calls = [];
  const restore = bindRestore(compositionBackupKind, 'content', { confirm: modal => modal.onOk() },
    value => calls.push(value), assert.fail);
  const sourceDocument = { markdown: '旧版内容' };
  const signal = new AbortController().signal;
  restore({ sourceDocument }, signal);
  assert.throws(() => restore({ isBackup: true, draftKind: 'layout' }, signal), /备份类型已变化/);
  assert.throws(() => restore({ draftKind: 'layout', sourceDocument }, signal), /备份类型已变化/);
  assert.throws(() => restore({ isBackup: false, sourceDocument }, signal), /备份类型已变化/);
  assert.deepEqual(calls, [sourceDocument]);
});

function article(altText, id = 42, caption = '图题') {
  return { title: '校报', markdown: `![${caption}](PHOTO:${id})`, photos: [{ id, url: `/img/${id}.jpg`, altText }] };
}
function layout(altText, id = 42) {
  const base = freezeContent(article('原说明'));
  const photo = freezeContent(article(altText, id)).source.doc[0];
  return { title: base.source.title, doc: [photo], sourceDocument: { ...base.article, contentOrder: [photo.uid] } };
}

test('双向同步提示替代文本冲突，按选择回写且保留独立的图题改动', () => {
  const draft = article('内容说明', 42, '新图题');
  const canvas = layout('排版说明');
  const uid = canvas.doc[0].uid;
  const before = structuredClone([draft, canvas]);
  assert.throws(() => writeLayoutToContent(draft, canvas), error => {
    assert.equal(error.code, 'PHOTO_EDIT_CONFLICT');
    assert.equal(error.conflicts[0].uid, uid);
    assert.match(error.conflicts[0].content, /内容说明/);
    assert.match(error.conflicts[0].layout, /排版说明/);
    return true;
  });
  for (const [side, expected] of [['content', '内容说明'], ['layout', '排版说明']]) {
    const result = writeLayoutToContent(draft, canvas, { photos: { [uid]: side } });
    assert.equal(result.snapshot.article.photos[0].altText, expected);
    assert.equal(result.layout.doc[0].altText, expected);
    assert.equal(result.layout.doc[0].caption, '新图题');
  }
  assert.deepEqual([draft, canvas], before);
});

test('一边换图另一边改替代文本，选择后图片与说明成对保留', () => {
  for (const [draft, canvas] of [
    [article('新图说明', 43), layout('手改说明')],
    [article('手改说明'), layout('新图说明', 43)],
  ]) {
    const source = freezeContent(draft);
    assert.throws(() => mergeContentIntoLayout(source, canvas), { code: 'PHOTO_EDIT_CONFLICT' });
    for (const [side, expected] of [['content', source.source.doc[0]], ['layout', canvas.doc[0]]]) {
      const choices = { photos: { [canvas.doc[0].uid]: side } };
      const [actual] = mergeContentIntoLayout(source, canvas, choices).doc;
      assert.deepEqual([actual.photoId, actual.src, actual.altText], [expected.photoId, expected.src, expected.altText]);
    }
  }
});

test('单边修改、明确清空和两边改成相同说明均无冲突', () => {
  for (const [content, styled, expected] of [
    ['新说明', '原说明', '新说明'], ['原说明', '', ''], ['相同', '相同', '相同'],
  ]) {
    const result = writeLayoutToContent(article(content), layout(styled));
    assert.equal(result.snapshot.article.photos[0].altText, expected);
  }
});

test('选择没有替代文本的排版版本时，不把内容稿中的旧说明带回去', () => {
  const canvas = layout(undefined);
  const result = writeLayoutToContent(article('内容说明'), canvas, { photos: { [canvas.doc[0].uid]: 'layout' } });
  assert.equal(result.snapshot.article.photos[0].altText, undefined);
  assert.equal(result.snapshot.source.doc[0].altText, undefined);
});

test('同一照片复用时，后面的图位不能静默覆盖已选说明', () => {
  const original = article('原说明');
  original.markdown += '\n\n第二节\n\n![第二处](PHOTO:42)';
  const { doc } = freezeContent(original).source;
  const canvas = { doc, sourceDocument: { ...original, contentOrder: doc.map(block => block.uid) } };
  doc[0].altText = '排版说明';
  const draft = { ...article('内容说明'), markdown: original.markdown };
  const write = side => writeLayoutToContent(draft, canvas, { photos: { [doc[0].uid]: side } });
  assert.throws(() => write('layout'), /同一张照片.*替代文本/);
  const result = write('content');
  assert.deepEqual(result.snapshot.source.doc.filter(b => b.photoId).map(b => b.altText), ['内容说明', '内容说明']);
});

test('复用原本没有说明的照片，单独填写或清空任一图位都不能改写另一处', () => {
  const draft = article(undefined);
  draft.markdown += '\n\n第二节\n\n![第二处](PHOTO:42)';
  for (const index of [0, 2]) {
    for (const text of ['仅此处的说明', '']) {
      const { doc } = freezeContent(draft).source;
      const canvas = { doc, sourceDocument: { ...draft, contentOrder: doc.map(block => block.uid) } };
      doc[index].altText = text;
      const before = structuredClone([draft, canvas]);
      assert.throws(() => writeLayoutToContent(draft, canvas), /同一张照片.*替代文本/);
      assert.deepEqual([draft, canvas], before);
      doc[2 - index].altText = text;
      const result = writeLayoutToContent(draft, canvas);
      assert.deepEqual(result.snapshot.source.doc.filter(b => b.photoId).map(b => b.altText), [text, text]);
    }
  }
});

test('旧排版备份缺少照片编号和顺序时，按唯一地址找回照片并保留编辑后的说明', () => {
  const draft = article('原说明');
  const { doc } = freezeContent(draft).source;
  delete doc[0].photoId;
  delete doc[0].altText;
  const canvas = { doc, sourceDocument: draft };
  const restored = writeLayoutToContent(null, canvas);
  assert.equal(restored.snapshot.source.doc[0].altText, '原说明');
  for (const text of ['改过的说明', '']) {
    doc[0].altText = text;
    const { snapshot, layout } = writeLayoutToContent(draft, canvas);
    assert.equal(snapshot.article.photos[0].altText, text);
    assert.equal(snapshot.source.doc[0].photoId, 42);
    assert.equal(snapshot.source.doc[0].altText, text);
    assert.equal(layout.doc[0].uid, doc[0].uid);
    assert.equal(writeLayoutToContent(snapshot.article, layout).snapshot.source.doc[0].altText, text);
  }
});

test('没有匹配记录或同址多图时，不能静默丢弃或错配替代文本', () => {
  for (const photos of [[], [{ id: 1, url: '/shared.jpg' }, { id: 2, url: '/shared.jpg' }]]) {
    const draft = { markdown: '![现场](/shared.jpg)', photos };
    const { doc } = freezeContent(draft).source;
    const canvas = { doc, sourceDocument: draft };
    assert.equal(writeLayoutToContent(draft, canvas).snapshot.article.markdown, draft.markdown);
    doc[0].altText = '手工填写的画面说明';
    assert.throws(() => writeLayoutToContent(draft, canvas), /替代文本/);
  }
});

test('同一照片的不同版本回写后若有图位丢失说明，保留两份原稿', () => {
  const draft = article('会场全景');
  draft.markdown += '\n\n第二节\n\n![第二处](PHOTO:42)';
  const { doc } = freezeContent(draft).source;
  const canvas = { doc, sourceDocument: { ...draft, contentOrder: doc.map(block => block.uid) } };
  doc[0].originalImageSrc = doc[0].src;
  doc[0].src = '/img/crop.jpg';
  const before = structuredClone([draft, canvas]);
  assert.throws(() => writeLayoutToContent(draft, canvas), /替代文本/);
  assert.deepEqual([draft, canvas], before);
});

test('长稿批量删段并调序时，保留幸存段落的节点与手工样式', () => {
  const paragraphs = Array.from({ length: 300 }, (_, i) => `第 ${i} 段`);
  const base = freezeContent({ markdown: paragraphs.join('\n\n') });
  const doc = base.source.doc.map(block => ({ ...block, manualStyle: true }));
  const canvas = { doc, sourceDocument: { ...base.article, contentOrder: doc.map(block => block.uid) } };
  const kept = doc.filter((_, i) => i % 3 !== 0).reverse();
  const edited = freezeContent({ markdown: kept.map(block => block.html).join('\n\n') });
  const result = mergeContentIntoLayout(edited, canvas);
  assert.deepEqual(result.doc, kept);
  assert.deepEqual(result.sourceDocument.contentOrder, kept.map(block => block.uid));
});
