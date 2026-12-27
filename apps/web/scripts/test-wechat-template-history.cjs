const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { registerHooks } = require('node:module');
const { join } = require('node:path');
const { test } = require('node:test');
const { createComposerHistory } = require('../src/wechat/composerHistory.js');
const hooks = registerHooks({
  resolve(name, context, next) {
    if (!['../utils/escapeHtml', './imagePlaceholders', './newsExcerpt'].includes(name)) return next(name, context);
    return { ...next(name + '.js', context), format: 'module' };
  },
});
const templates = require('../src/wechat/articleTemplates.js');
const { publicationClip } = require('../src/utils/publicationClips.js');
hooks.deregister();

// Run the composer's actual actions against the real history stack, without mounting the UI.
const source = readFileSync(join(__dirname, '../src/WechatComposer.jsx'), 'utf8');
const actions = source.slice(source.indexOf('  const applyLayoutChange ='), source.indexOf('  const handleRedo ='));
const importArticle = source.slice(source.indexOf('  const applyImportedArticle ='), source.indexOf('  const handleImportArticle ='));
const copyRich = source.slice(source.indexOf('  const handleCopyRich ='), source.indexOf('  // 手机预览：', source.indexOf('  const handleCopyRich =')));
const readDraft = source.slice(source.indexOf('function buildInitialState('), source.indexOf('function WechatComposer('));
const saveStart = source.indexOf('  const writeLocalDraft =');
const saveDraft = source.slice(saveStart, source.indexOf('  React.useLayoutEffect(', saveStart));
const changeDraft = source.slice(source.indexOf('  const applyEditorState ='), source.indexOf('  const guardLeave ='));
const append = source.slice(source.indexOf('  function appendPublication('), source.indexOf('  const importLegacyDraft ='));
const sources = readFileSync(join(__dirname, '../src/wechat/PublicationSources.jsx'), 'utf8');
const bindActions = new Function('state', 'createComposerHistory', 'templates', 'publicationClip', `
  const { React, layoutRef, historyRef, title, digest, setTitle, setDigest } = state;
  const initial = { layoutClips: [] }, saving = false;
  const layout = layoutRef.current;
  const { doc, blockConfig } = layout;
  const window = { confirm: () => true }, Toast = { success() {} };
  const setLayout = () => {}, setSelectedUid = () => {}, setHistoryTick = () => {};
  const { ARTICLE_TEMPLATES, draftPlaceholders, fillTemplateDraft } = templates;
  const scopeHeaders = {}, active = true, TITLE_LIMIT = 64, DIGEST_LIMIT = 120;
  const request = (_, options) => state.request(options), isPlaceholderImage = () => false;
  const markdownToDoc = html => [{ uid: 'p' + ++state.uid, kind: 'para', html }];
  ${actions}
  const noop = () => {}, manualEditor = null, loadingRef = {}, DEFAULT_THEME_KEY = 'default';
  const makeUid = () => 'raw' + ++state.uid, sanitizeRawHtml = html => html, effectiveConfig = {};
  const splitPastedToParagraphs = (_, body) => body.split(/\\n+/).filter(Boolean);
  ${append}
  ${sources.slice(sources.indexOf('function visiblePublicationClips('), sources.indexOf('export default'))}
  const visibleClips = visiblePublicationClips(layoutClips, historyRef.current.current().doc);
  const wechatSampleReference = result => result.reference, detectThemePrimary = noop, setImportResult = noop;
  ${importArticle}
  const renderOptions = {}, clipboardScope = {}, missingRequiredFields = () => [];
  const docToPlainText = blocks => blocks.map(b => b.html).join(' ');
  const renderClipboardArticle = blocks => ({ html: docToPlainText(blocks), diagnostics: [] });
  const inspectClipboardOutput = () => ({ imageProblems: [] });
  const Modal = { confirm: options => { state.confirmation = options; } };
  const runWechatCopy = (_, copy) => copy(), copyWechatRichText = data => { state.copied = data; };
  ${copyRich}
  const cancelDraft = noop, setPendingCreation = noop, setParkedManual = noop, setPreviewMeta = noop;
  const restorePreviewMeta = noop, setThemeKey = noop, setSourceDocument = noop, setReplaceTarget = noop;
  const closePhotoPicker = noop, closeAiImagePicker = noop;
  const THEME_PRESETS = {}, parseRecordId = noop, DRAFT_KEY = 'draft', HISTORY_KEY = 'history';
  const view = 'editor', archiveContent = { doc, title, digest }, openId = null, openName = '', file = null;
  const guided = false, guidedDraftState = null, currentUser = null, workspaceId = null, onDraftSaved = noop;
  const localDraftState = { current: {} }, persistedHistory = {}, historyTick = 0, createClientRequestId = () => 'saved';
  ${readDraft}
  ${saveDraft}
  ${changeDraft}
  return { handleApplyTemplate, handleAppendTemplate, handleAiFill, setAiBrief, applyImportedArticle, handleCopyRich,
    applyDocChange, applyLayoutChange, navigateHistory, appendPublication, visibleClips,
    appliedTemplateKey, applyEditorState, writeLocalDraft, buildInitialState };
`);

const template = { key: 'recap', markdown: '回顾正文', titleTemplate: '活动回顾', digestTemplate: '回顾摘要' };
const preview = { key: 'preview', markdown: '预告正文', titleTemplate: '活动预告', digestTemplate: '预告摘要' };
function editor() {
  const initial = { doc: [{ uid: 'p0', kind: 'para', html: '原稿' }], blockConfig: null, appliedTemplateKey: null };
  const history = createComposerHistory(initial);
  const state = {
    uid: 0, refs: [], layoutRef: { current: initial }, historyRef: { current: history },
    React: {
      useCallback: fn => fn, useMemo: fn => fn(),
      useState(value) {
        const slot = this.useRef(value);
        return [slot.current, next => { slot.current = typeof next === 'function' ? next(slot.current) : next; }];
      },
      useRef: current => state.refs[state.index++] ??= { current }, useEffect() {}, useLayoutEffect: fn => fn(),
    },
    setTitle: value => { state.title = typeof value === 'function' ? value(state.title) : value; },
    setDigest: value => { state.digest = typeof value === 'function' ? value(state.digest) : value; },
  };
  state.setTitle('手写标题');
  state.setDigest('手写摘要');
  const actions = () => {
    state.index = 0;
    return bindActions(state, createComposerHistory, templates, publicationClip);
  };
  return {
    state, history, actions,
    read: () => [state.layoutRef.current.doc[0].html, state.title, state.digest],
    undo: () => actions().navigateHistory('undo'),
    redo: () => actions().navigateHistory('redo'),
  };
}

test('替换模板一次撤销和重做正文、手写标题及摘要', () => {
  const e = editor();
  e.actions().handleApplyTemplate(template);
  assert.deepEqual(e.read(), ['回顾正文', '活动回顾', '回顾摘要']);
  e.undo();
  assert.deepEqual(e.read(), ['原稿', '手写标题', '手写摘要']);
  assert.equal(e.history.canUndo(), false);
  e.redo();
  assert.deepEqual(e.read(), ['回顾正文', '活动回顾', '回顾摘要']);
  assert.equal(e.history.canRedo(), false);
});

function mockHistoryStorage(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const data = new Map();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  });
}

function reload({ actions }) {
  const { writeLocalDraft, buildInitialState, applyEditorState } = actions();
  assert.notEqual(writeLocalDraft(null, true, false), false);
  const restored = buildInitialState(JSON.parse(localStorage.getItem('draft')), null);
  applyEditorState({ ...restored, historyKey: 'history' });
}

const announcement = { ...templates.ARTICLE_TEMPLATES.find(t => t.key === 'preview'), markdown: '{{时间}}' };
const filled = { values: { 时间: '周六', 活动名称: '迎新节', 亮点关键词: '市集', 一句话亮点: '摊位报名中' } };
const imported = { blocks: ['另一篇正文'], title: '新来稿', reference: { author: '校报' } };

test('追加已发稿保留模板和未提交输入，出处随段落撤销、重开和重做，不进入复制内容', async t => {
  mockHistoryStorage(t);
  const e = editor();
  e.actions().handleApplyTemplate(template);
  e.actions().applyDocChange([{ uid: 'opening', html: '正在改稿' }], { transient: true });
  const source = { platform: 'wechat_article', platformName: '公众号', title: '去年报道',
    url: 'https://example.test/a', body: '选段一\n\n选段二' };
  e.actions().appendPublication(source);
  assert.equal(e.actions().appliedTemplateKey, template.key);
  const [clip] = e.actions().visibleClips;
  assert.equal(clip.text, source.body);
  assert.equal(clip.url, source.url);
  assert.deepEqual(e.state.layoutRef.current.doc.slice(1),
    clip.uids.map((uid, index) => ({ uid, kind: 'para', html: ['选段一', '选段二'][index] })));
  await e.actions().handleCopyRich();
  assert.deepEqual(e.state.copied, { html: '正在改稿 选段一 选段二', plainText: '活动回顾\n\n回顾摘要\n\n正在改稿 选段一 选段二' });
  e.undo();
  assert.deepEqual(e.read(), ['正在改稿', template.titleTemplate, template.digestTemplate]);
  assert.deepEqual(e.actions().visibleClips, []);
  reload(e);
  e.redo();
  assert.deepEqual(e.actions().visibleClips, [clip]);
  const [opening, , last] = e.state.layoutRef.current.doc;
  e.actions().applyDocChange([opening, { ...last, html: '改写第二段' }]);
  reload(e);
  const { layoutClips, ...draft } = JSON.parse(localStorage.getItem('draft'));
  assert.deepEqual(layoutClips, [clip]);
  assert.ok(!JSON.stringify(draft).includes(source.url));
  assert.deepEqual(e.actions().visibleClips, [clip]);
  e.actions().handleApplyTemplate(preview);
  assert.deepEqual(e.actions().visibleClips, []);
  e.undo();
  assert.deepEqual(e.actions().visibleClips, [clip]);
  e.actions().applyEditorState({ doc: [last] });
  assert.deepEqual(e.actions().visibleClips, []);
});

test('重选同模板后撤销，迟到的填充不能改写相同占位符或截断重做', async t => {
  mockHistoryStorage(t);
  const e = editor();
  e.actions().handleApplyTemplate(announcement);
  e.actions().applyDocChange([{ uid: 'old', kind: 'para', html: '原活动 {{时间}}' }]);
  e.actions().handleApplyTemplate(announcement);
  const reply = Promise.withResolvers();
  e.state.request = () => reply.promise;
  const pending = e.actions().handleAiFill();
  e.undo();
  e.actions(); // Commit the restored draft to the ref before the response arrives.
  const previous = e.read();
  reply.resolve(filled);
  await pending;
  reload(e);
  assert.deepEqual(e.read(), previous);
  assert.ok(e.state.historyRef.current.canRedo());
  e.redo();
  assert.equal(e.read()[0], '{{时间}}');
});

test('填充前正在输入的正文单独成步，后续手改的字段不被撤销覆盖', async () => {
  const e = editor();
  e.actions().handleApplyTemplate(announcement);
  e.state.request = async () => filled;
  const pending = e.actions().handleAiFill();
  // The last input and the response can arrive before another render.
  const media = { uid: 'm', kind: 'styled', type: 'imageCard', photoId: 7, src: 'reference', caption: '手写图说' };
  e.actions().applyDocChange([{ uid: 'p1', kind: 'para', html: '新增 {{时间}}' }, media], { transient: true });
  await pending;
  assert.equal(e.read()[0], '新增 周六');
  assert.equal(e.state.layoutRef.current.doc[1], media);
  e.state.setTitle('定稿');
  e.undo();
  assert.deepEqual(e.read(), ['新增 {{时间}}', '定稿', announcement.digestTemplate]);
  assert.equal(e.state.layoutRef.current.doc[1], media);
  e.undo();
  assert.equal(e.read()[0], '{{时间}}');
});

test('空稿起草的当前模板和标题摘要随正文一起撤销、重做', async () => {
  const e = editor();
  e.actions().applyEditorState({ doc: [] });
  e.actions().setAiBrief('开放日现场记录');
  e.state.request = async ({ data }) => ({ title: '开放日', digest: '活动回顾',
    values: Object.fromEntries(data.slots.map(({ key }) => [key, '活动现场'])) });
  await e.actions().handleAiFill();
  assert.equal(e.actions().appliedTemplateKey, templates.ARTICLE_TEMPLATES[0].key);
  e.undo();
  assert.equal(e.actions().appliedTemplateKey, null);
  assert.deepEqual([e.state.layoutRef.current.doc, e.state.title, e.state.digest], [[], '', '']);
  e.redo();
  assert.equal(e.actions().appliedTemplateKey, templates.ARTICLE_TEMPLATES[0].key);
  assert.deepEqual([e.state.title, e.state.digest], ['开放日', '活动回顾']);
});

test('全文替换取消旧填充，导入正文中的同名占位符不被改写', async () => {
  const e = editor();
  e.actions().handleApplyTemplate(announcement);
  e.state.request = async () => filled;
  const pending = e.actions().handleAiFill();
  e.actions().applyImportedArticle({ ...imported, blocks: ['新稿 {{时间}}'] }, 'replace');
  e.actions();
  await pending;
  assert.deepEqual(e.read(), ['新稿 {{时间}}', imported.title, '']);
});

test('填充和模板各撤销一次后刷新，复制原稿完整标题摘要，重做恢复填充', async t => {
  mockHistoryStorage(t);
  const e = editor();
  e.actions().handleApplyTemplate(announcement);
  const before = e.read();
  e.state.request = async () => filled;
  await e.actions().handleAiFill();
  const after = ['周六', '迎新节来了！市集', '摊位报名中'];
  assert.deepEqual(e.read(), after);
  reload(e);
  e.undo();
  assert.deepEqual(e.read(), before);
  e.undo();
  reload(e);
  assert.equal(e.actions().appliedTemplateKey, null);
  await e.actions().handleCopyRich();
  assert.deepEqual(e.state.copied, { html: '原稿', plainText: '手写标题\n\n手写摘要\n\n原稿' });
  e.redo();
  e.redo();
  assert.deepEqual(e.read(), after);
});

test('只填摘要也能撤销，保留请求期间的手写标题及未改动的媒体引用', async t => {
  mockHistoryStorage(t);
  const e = editor();
  const media = { uid: 'm', kind: 'styled', type: 'imageCard', photoId: 7, caption: '供图',
    src: 'reference', originalImageSrc: 'original', linkHref: '#link', credit: '校报'.repeat(150000) };
  e.actions().applyDocChange([...e.state.layoutRef.current.doc, media]);
  e.state.setDigest(announcement.digestTemplate);
  e.state.setTitle(announcement.titleTemplate);
  const reply = Promise.withResolvers();
  e.state.request = () => reply.promise;
  const pending = e.actions().handleAiFill();
  e.state.setTitle('编辑定稿');
  e.actions();
  reply.resolve(filled);
  await pending;
  assert.deepEqual(e.read(), ['原稿', '编辑定稿', '摊位报名中']);
  assert.equal(e.state.layoutRef.current.doc[1], media);
  reload(e);
  assert.ok(localStorage.getItem('history').length < 4096);
  e.undo();
  assert.deepEqual(e.read(), ['原稿', '编辑定稿', announcement.digestTemplate]);
  assert.deepEqual(e.state.layoutRef.current.doc[1], media);
  e.state.setDigest('手写定稿');
  e.redo();
  assert.equal(e.state.digest, '手写定稿');
});

test('全文替换清理模板标记和原样占位字段，刷新、重做和复制保留导入来源', async t => {
  mockHistoryStorage(t);
  const e = editor();
  e.actions().handleApplyTemplate(announcement);
  const before = e.read();
  e.actions().applyImportedArticle(imported, 'replace');
  reload(e);
  assert.equal(e.actions().appliedTemplateKey, null);
  assert.deepEqual(e.read(), ['另一篇正文', '新来稿', '']);
  e.undo();
  assert.equal(e.actions().appliedTemplateKey, 'preview');
  assert.deepEqual(e.read(), before);
  reload(e);
  e.redo();
  assert.equal(e.actions().appliedTemplateKey, null);
  assert.deepEqual(e.state.layoutRef.current.doc[0].sampleReference, imported.reference);
  await e.actions().handleCopyRich();
  assert.equal(e.state.copied.plainText, '新来稿\n\n另一篇正文');
});

test('追加保留模板，全文替换保留手改标题及部分填写的摘要，复制前提示残留占位符', async () => {
  const e = editor();
  e.actions().handleApplyTemplate(announcement);
  e.actions().applyImportedArticle(imported, 'append');
  assert.equal(e.actions().appliedTemplateKey, 'preview');
  assert.equal(e.state.layoutRef.current.doc.length, 2);
  e.state.setTitle('主编定稿');
  e.state.setDigest('待核 {{时间}}');
  e.actions().applyImportedArticle(imported, 'replace');
  assert.deepEqual(e.read(), ['另一篇正文', '主编定稿', '待核 {{时间}}']);
  await e.actions().handleCopyRich();
  assert.equal(e.state.copied, undefined);
  assert.match(e.state.confirmation.content, /占位/);
  await e.state.confirmation.onOk();
  assert.equal(e.state.copied.plainText, '主编定稿\n\n待核 {{时间}}\n\n另一篇正文');
});

test('连续替换后当前模板跟随画布撤销、重做、切稿和重开', t => {
  mockHistoryStorage(t);
  const e = editor();
  const current = () => [e.read()[0], e.actions().appliedTemplateKey];
  e.actions().handleApplyTemplate(template);
  e.actions().handleApplyTemplate(preview);
  assert.deepEqual(current(), ['预告正文', 'preview']);
  e.undo();
  assert.deepEqual(current(), ['回顾正文', 'recap']);
  reload(e);
  assert.deepEqual(current(), ['回顾正文', 'recap']);
  e.undo();
  assert.deepEqual(current(), ['原稿', null]);
  e.redo();
  assert.deepEqual(current(), ['回顾正文', 'recap']);
  e.redo();
  assert.deepEqual(current(), ['预告正文', 'preview']);
  e.actions().applyEditorState({ doc: [{ uid: 'other', html: '另一篇' }] });
  assert.deepEqual(current(), ['另一篇', null]);
  e.undo();
  assert.deepEqual(current(), ['另一篇', null]);
});

test('长稿追加模板后改样式再重开，撤销追加只还原模板标记和新增块', t => {
  mockHistoryStorage(t);
  const e = editor();
  e.actions().handleApplyTemplate(template);
  const longDoc = [{ uid: 'p1', kind: 'para', html: '正文'.repeat(150000) }];
  // 最后一次正文输入和追加可能发生在同一轮渲染。
  const actions = e.actions();
  actions.applyDocChange(longDoc, { transient: true });
  actions.handleAppendTemplate(preview);
  e.actions().applyLayoutChange({ blockConfig: { h2: 'custom' } });
  reload(e);
  assert.ok(localStorage.getItem('history').length < 4096);
  assert.equal(e.state.layoutRef.current.doc[0].html.length, longDoc[0].html.length);
  assert.equal(e.actions().appliedTemplateKey, 'preview');
  e.undo();
  assert.equal(e.actions().appliedTemplateKey, 'preview');
  e.undo();
  assert.equal(e.actions().appliedTemplateKey, 'recap');
  assert.deepEqual(e.state.layoutRef.current.doc, longDoc);
  e.redo();
  assert.equal(e.actions().appliedTemplateKey, 'preview');
  assert.equal(e.state.layoutRef.current.doc[1].html, '预告正文');
});

test('套模板后刷新再撤销、刷新再重做，标题摘要跟随正文', t => {
  mockHistoryStorage(t);
  const e = editor();
  e.actions().handleApplyTemplate(template);
  reload(e);
  e.undo();
  assert.deepEqual(e.read(), ['原稿', '手写标题', '手写摘要']);
  reload(e);
  e.redo();
  assert.deepEqual(e.read(), ['回顾正文', '活动回顾', '回顾摘要']);
});

test('连续套模板后在历史中间重复保存，保留两侧变更和单独手改的字段', t => {
  mockHistoryStorage(t);
  const e = editor();
  e.actions().handleApplyTemplate(template);
  e.actions().handleApplyTemplate({ key: 'preview', markdown: '新正文', titleTemplate: '新标题', digestTemplate: '' });
  e.state.setTitle('定稿标题');
  reload(e);
  e.undo();
  assert.deepEqual(e.read(), ['回顾正文', '定稿标题', '回顾摘要']);
  reload(e);
  reload(e);
  e.undo();
  assert.deepEqual(e.read(), ['原稿', '定稿标题', '手写摘要']);
  assert.equal(e.state.historyRef.current.canUndo(), false);
  e.redo();
  e.state.setDigest('定稿摘要');
  reload(e);
  e.redo();
  assert.deepEqual(e.read(), ['新正文', '定稿标题', '定稿摘要']);
});

test('套模板后输入尚未提交就刷新，先撤销输入，再撤销模板', t => {
  mockHistoryStorage(t);
  const e = editor();
  e.actions().handleApplyTemplate(template);
  e.actions().applyDocChange([{ kind: 'para', html: '输入中' }], { transient: true });
  reload(e);
  e.undo();
  assert.deepEqual(e.read(), ['回顾正文', '活动回顾', '回顾摘要']);
  e.undo();
  assert.deepEqual(e.read(), ['原稿', '手写标题', '手写摘要']);
});

test('旧版差量和完整历史仍可撤销正文，不推断标题摘要', t => {
  mockHistoryStorage(t);
  const e = editor();
  const layout = e.state.layoutRef.current;
  const previous = [{ uid: 'p', kind: 'para', html: '旧正文' }];
  for (const saved of [
    { revision: 'v1', undo: [{ start: 0, remove: 1, blocks: [{ block: previous[0] }] }], redo: [] },
    { index: 1, stack: [previous, layout.doc] },
  ]) {
    localStorage.setItem('history', JSON.stringify(saved));
    e.state.historyRef.current = createComposerHistory(layout, saved.revision, ['history']);
    e.undo();
    assert.deepEqual(e.read(), ['旧正文', '手写标题', '手写摘要']);
    e.redo();
    assert.deepEqual(e.read(), ['原稿', '手写标题', '手写摘要']);
  }
});

test('无版号的独立稿只读自身旧历史，同文的基础稿仍可单独恢复', t => {
  mockHistoryStorage(t);
  const base = 'wechat-composer-draft.v2:7:11:history';
  const article = 'wechat-composer-draft.v2:7:11:article:b:history';
  const layout = editor().state.layoutRef.current;
  const legacy = name => JSON.stringify({ index: 1, stack: [
    [{ html: name + '旧文' }], layout.doc, [{ html: name + '后文' }],
  ] });
  localStorage.setItem(base, legacy('A'));
  for (const saved of [null, '{', JSON.stringify({ index: 0, stack: [[{ html: '别的正文' }]] })]) {
    if (saved !== null) localStorage.setItem(article, saved);
    const b = createComposerHistory(layout, undefined, [article, base]);
    assert.equal(b.undo(), null);
    assert.equal(b.redo(), null);
    assert.equal(b.current(), layout);
  }
  localStorage.setItem(article, legacy('B'));
  for (const [keys, name] of [[[article, base], 'B'], [[undefined, base], 'A'], [[base, base], 'A']]) {
    const restored = createComposerHistory(layout, undefined, keys);
    assert.equal(restored.undo().doc[0].html, name + '旧文');
    assert.equal(restored.redo(), layout);
    assert.equal(restored.redo().doc[0].html, name + '后文');
  }
  assert.equal(localStorage.getItem(base), legacy('A'));
});

test('迁移后独立稿仍可按相同版号恢复基础键下的差量历史', t => {
  mockHistoryStorage(t);
  const layout = editor().state.layoutRef.current;
  const keys = ['article:b:history', 'history'];
  localStorage.setItem('history', JSON.stringify({ revision: 'before-move',
    undo: [{ start: 0, remove: 1, blocks: [{ block: { uid: 'p', html: '迁移前' } }] }], redo: [] }));
  assert.equal(createComposerHistory(layout, 'before-move', keys).undo().doc[0].html, '迁移前');
  assert.equal(createComposerHistory(layout, 'other', keys).canUndo(), false);
});

test('模板字段计入历史限额，超限时保留最近的正文修改', t => {
  mockHistoryStorage(t);
  const e = editor();
  e.state.setDigest('摘'.repeat(256 * 1024));
  e.actions().handleApplyTemplate(template);
  e.actions().applyDocChange([{ kind: 'para', html: '定稿' }]);
  reload(e);
  assert.ok(localStorage.getItem('history').length <= 256 * 1024);
  e.undo();
  assert.deepEqual(e.read(), ['回顾正文', '活动回顾', '回顾摘要']);
  assert.equal(e.state.historyRef.current.canUndo(), false);
});

test('模板后手改的标题和撤销后手改的摘要均保留', () => {
  const e = editor();
  e.actions().handleApplyTemplate(template);
  e.state.setTitle('定稿标题');
  e.undo();
  assert.deepEqual(e.read(), ['原稿', '定稿标题', '手写摘要']);
  e.state.setDigest('定稿摘要');
  e.redo();
  assert.deepEqual(e.read(), ['回顾正文', '定稿标题', '定稿摘要']);
});

test('正文连续输入仍分为一组，追加模板和调整样式不回退标题摘要', () => {
  const e = editor();
  e.actions().handleApplyTemplate(template);
  e.actions().applyDocChange([{ html: '输入中' }], { transient: true });
  e.actions().applyDocChange([{ html: '改稿' }]);
  e.actions().handleAppendTemplate(template);
  e.actions().applyLayoutChange({ blockConfig: { h2: 'custom' } });
  e.undo();
  assert.equal(e.state.layoutRef.current.blockConfig, null);
  e.undo();
  assert.equal(e.state.layoutRef.current.doc.length, 1);
  assert.deepEqual(e.read(), ['改稿', '活动回顾', '回顾摘要']);
  e.undo();
  assert.deepEqual(e.read(), ['回顾正文', '活动回顾', '回顾摘要']);
  e.undo();
  assert.deepEqual(e.read(), ['原稿', '手写标题', '手写摘要']);
});

test('连续替换模板按次撤销，未替换的标题和空摘要各自保留', () => {
  const e = editor();
  e.actions().handleApplyTemplate(template);
  e.state.setTitle('二次手写');
  e.actions().handleApplyTemplate({ key: 'preview', markdown: '新正文', titleTemplate: '二次手写', digestTemplate: '' });
  e.undo();
  assert.deepEqual(e.read(), ['回顾正文', '二次手写', '回顾摘要']);
  e.undo();
  assert.deepEqual(e.read(), ['原稿', '二次手写', '手写摘要']);
  e.redo();
  e.redo();
  assert.deepEqual(e.read(), ['新正文', '二次手写', '']);
});

test('套用模板前未提交的连续输入只保留一组，撤销后另改正文清除重做', () => {
  const e = editor();
  e.actions().applyDocChange([{ html: '初' }], { transient: true });
  e.actions().applyDocChange([{ html: '初稿' }], { transient: true });
  e.actions().handleApplyTemplate(template);
  e.undo();
  assert.deepEqual(e.read(), ['初稿', '手写标题', '手写摘要']);
  e.undo();
  assert.deepEqual(e.read(), ['原稿', '手写标题', '手写摘要']);
  e.actions().applyDocChange([{ html: '另写' }]);
  assert.equal(e.history.canRedo(), false);
});
