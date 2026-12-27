const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
const origin = 'http://wechat-handoff.fixture';
const flowBase = 'mamage.wechat.workflow.v1:901:902';
const manualBase = 'wechat-composer-draft.v2:901:902';
const activeKey = flowBase + ':active-article';
const layoutKey = manualBase + ':ai:article:original';
const sourceKey = 'mamage.aiNewsWriter.draft.v2:901:902:article:original';
const flowKey = flowBase + ':article:original';
const originalDoc = [
  { uid: 'p1', kind: 'para', html: '第一段。' },
  { uid: 'p2', kind: 'para', html: '第二段。' },
];

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/wechat-handoff-safety-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
    plugins: [{
      name: 'wechat-handoff-safety',
      resolveId(id) { if (id === input) return id; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import './ui/liquidGlassKit.css';
          import './global.css';
          import { createAppRoot } from './createAppRoot';
          import WechatWorkspace from './WechatWorkspace';
          import { navigate } from './utils/navigation';
          import * as workflow from './utils/wechatWorkflow';
          import { THEME_PRESETS } from './wechat/themes';
          const app = createAppRoot();
          window.handoff = workflow;
          window.fixtureNavigate = navigate;
          window.template = THEME_PRESETS.minimal;
          window.showWorkspace = (activityIntent, userId = 901, workspaceId = 902, incoming) => app.render(<WechatWorkspace
            currentUser={{ id: userId, permissions: ['ai.generate'] }}
            workspaceId={workspaceId} activityIntent={activityIntent} incoming={incoming}
            onDismiss={() => window.showWorkspace(activityIntent, userId, workspaceId)} />);
          window.showComposer = async (workspaceId = 902, offerWorkflow = false) => {
            const { default: WechatComposer } = await import('./WechatComposer');
            app.render(<WechatComposer currentUser={{ id: 901 }} workspaceId={workspaceId}
              onStartAiWorkflow={offerWorkflow ? () => {} : undefined} />);
          };
          window.hideComposer = () => app.render(null);
          window.showWorkspace();
        `;
      },
    }],
  });
  const styles = output.filter(item => item.fileName.endsWith('.css'))
    .map(item => `<link rel="stylesheet" href="/${item.fileName}">`).join('');
  return { html: `<!doctype html><meta charset="utf-8">${styles}<div id="root"></div>
    <div class="mamage-toast-root"><div role="status"></div><div role="alert"></div></div>
    <script type="module" src="/${output.find(chunk => chunk.isEntry).fileName}"></script>`,
    files: new Map(output.map(file => ['/' + file.fileName, file])) };
}

async function setup(context, app, materialRequests) {
  await context.addInitScript(({ activeKey, layoutKey, flowKey, sourceKey, originalDoc }) => {
    if (localStorage.getItem(activeKey)) return;
    localStorage.setItem(activeKey, JSON.stringify('original'));
    localStorage.setItem(layoutKey, JSON.stringify({ title: '原有排版稿', doc: originalDoc, v: 5, dirty: true }));
    localStorage.setItem(flowKey, JSON.stringify({ mode: 'ai', stage: 'styled', layoutDirty: false, pendingLayout: false }));
    localStorage.setItem(sourceKey, JSON.stringify({ selectedChannels: ['wechat_article'], activeChannelKey: 'wechat_article',
      channelContent: { wechat_article: { title: '原有内容稿', markdownText: '已有正文不得串稿。' } } }));
  }, { activeKey, layoutKey, flowKey, sourceKey, originalDoc });
  await context.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
    const file = app.files.get(url.pathname);
    if (file) return route.fulfill({ contentType: file.type === 'chunk' ? 'application/javascript' : 'text/css', body: file.code || file.source });
    if (url.pathname === '/api/activity-assets/events/71/material') {
      materialRequests.push(url.searchParams.get('assetId'));
      return route.fulfill({ json: { text: '确认过的报道资料。', title: '活动报道', url: 'https://campus.test/report', hasOriginal: true } });
    }
    if (url.pathname === '/api/wechat-monitor/overview') return route.fulfill({ json: { accounts: [], jobs: [] } });
    return route.fulfill({ json: { items: [], list: [] } });
  });
}

async function verifyMonitorEntry(browser, app) {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    const requests = [];
    await setup(context, app, requests);
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const writingRequests = [];
    page.on('request', request => {
      if (/\/(?:AiNewsWriter|WechatComposer)-[^/]+\.js$/.test(new URL(request.url()).pathname)) writingRequests.push(request.url());
    });
    await page.goto(origin + '/?view=monitor');
    await page.getByText('尚未添加监控目标').waitFor();
    assert.deepEqual(writingRequests, []);
    assert.equal(await page.locator('.wechat-workflow-bar').count(), 0);

    const handoff = { name: '新闻稿', title: '移交的稿件', markdown: '新交接正文。', photos: [] };
    const deliver = () => page.evaluate(incoming => window.showWorkspace(undefined, 901, 902, incoming), handoff);
    await deliver();
    const choice = page.getByRole('dialog', { name: '取用新闻稿稿件' });
    await choice.getByRole('button', { name: '取消', exact: true }).click();
    await page.getByText('尚未添加监控目标').waitFor();
    assert.deepEqual(writingRequests, []);
    assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), activeKey), 'original');

    await deliver();
    await choice.getByRole('button', { name: '直接编辑', exact: true }).click();
    await page.getByRole('tab', { name: '内容创作', selected: true }).waitFor();
    await page.waitForFunction(() => document.querySelector('.news-edit-title')?.value === '移交的稿件');
    assert.equal(new URL(page.url()).searchParams.has('view'), false);
    assert.notEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), activeKey), 'original');

    await page.getByRole('tab', { name: '推文观察', exact: true }).click();
    await page.getByText('尚未添加监控目标').waitFor();
    await verifyIntent(page, requests);
    await page.getByRole('tab', { name: '内容创作', selected: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.has('view'), false);
  } finally { await context.close(); }
}

async function verifyMonitorScope(browser, app) {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  const secondOverview = Promise.withResolvers();
  try {
    await setup(context, app, []);
    const page = await context.newPage();
    await page.clock.install();
    const reads = [];
    await page.route('**/api/wechat-monitor/**', async route => {
      const request = route.request();
      const unit = request.headers()['x-mamage-unit-id'];
      const pathname = new URL(request.url()).pathname;
      reads.push([unit, pathname.split('/').at(-1)]);
      if (pathname.endsWith('/overview')) {
        if (unit === '903') await secondOverview.promise;
        return route.fulfill({ json: { accounts: [], jobs: [], engineEnabled: unit === '903' } });
      }
      return route.fulfill({ json: { items: [], hasMore: false } });
    });
    const firstList = page.waitForResponse(response => response.url().includes('/wechat-monitor/articles?'));
    await page.goto(origin + '/?view=monitor');
    await firstList;
    const monitor = page.getByRole('tab', { name: '推文观察', exact: true });
    const writing = page.getByRole('tab', { name: '内容创作', exact: true });
    const firstScope = page.getByText('后台监控尚未启用，已入库文章仍可查看。');
    await firstScope.waitFor();
    assert.deepEqual(reads.filter(([unit]) => unit === '902').map(([, path]) => path).sort(), ['articles', 'overview']);
    await writing.click();
    await page.locator('.cve-para').first().waitFor();
    await monitor.click();
    await firstScope.waitFor();
    assert.equal(reads.length, 2, 'Returning to a fresh monitor adds no GETs');
    await writing.click();
    await page.clock.runFor(16000);
    assert.equal(reads.length, 2, 'Hidden monitoring does not poll');
    const refreshed = Promise.all([
      page.waitForResponse(response => response.url().endsWith('/overview')),
      page.waitForResponse(response => response.url().includes('/wechat-monitor/articles?')),
    ]);
    await monitor.click();
    await refreshed;
    assert.deepEqual(reads.filter(([unit]) => unit === '902').map(([, path]) => path).sort(), ['articles', 'articles', 'overview', 'overview']);

    const requestInSecondScope = page.waitForRequest(request => request.url().endsWith('/overview') && request.headers()['x-mamage-unit-id'] === '903');
    await page.evaluate(() => window.showWorkspace(undefined, 901, 903));
    await requestInSecondScope;
    assert.equal(await firstScope.count(), 0, 'A pending workspace switch clears the previous monitor snapshot');
    secondOverview.resolve();
    await page.getByText('尚未添加监控目标').waitFor();
    assert.deepEqual(reads.filter(([unit]) => unit === '903').map(([, path]) => path).sort(), ['articles', 'overview']);
  } finally {
    secondOverview.resolve();
    await context.close();
  }
}

async function verifyMerge(page) {
  const result = await page.evaluate(() => {
    const { freezeContent, templateLayout, materializeLayout, mergeContentIntoLayout, writeLayoutToContent } = window.handoff;
    const style = article => {
      const frozen = freezeContent(article);
      return materializeLayout(frozen, templateLayout(frozen.source, window.template));
    };
    const rich = { title: '校园通讯', markdown: '请看[活动页面](https://campus.test/event?a=1&b=2)，**周五**前提交。\n\n原第二段。' };
    const richLayout = style(rich);
    richLayout.doc[1] = { ...richLayout.doc[1], html: '只修改第二段。' };
    const writeback = writeLayoutToContent(rich, richLayout);

    const article = { title: '校园通讯', markdown: '开幕。\n\n![开幕图题](/image/shared.jpg)\n\n圆桌。\n\n![圆桌图题](/image/shared.jpg)\n\n结语。' };
    const layout = style(article);
    const [first, second] = [layout.doc[1].uid, layout.doc[3].uid];
    layout.doc[1] = { ...layout.doc[1], src: '/crop/opening.jpg', originalImageSrc: '/image/shared.jpg', caption: '排版新图题' };
    layout.doc[3] = { ...layout.doc[3], src: '/crop/roundtable.jpg', originalImageSrc: '/image/shared.jpg' };
    const before = JSON.stringify(layout);
    const galleryWriteback = writeLayoutToContent(article, layout).snapshot.article.markdown;
    const localLayout = { ...layout, doc: layout.doc.map(block => block.uid === first
      ? { ...block, src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==' } : block) };
    const editedArticle = { ...article, markdown: article.markdown.replace('结语。', '内容稿已编辑的结语。') };
    const beforeLocal = JSON.stringify([localLayout, editedArticle]);
    let localError;
    try { writeLayoutToContent(editedArticle, localLayout); }
    catch (error) { localError = error.message; }
    const edited = freezeContent({ ...article, markdown: article.markdown.replace('![开幕图题](/image/shared.jpg)\n\n', '') });
    let conflict;
    try { mergeContentIntoLayout(edited, layout); }
    catch (error) { conflict = { code: error.code, rows: error.conflicts }; }
    const images = choice => mergeContentIntoLayout(edited, layout, { photos: { [first]: choice } })
      .doc.filter(block => block.type === 'imageCard').map(({ uid, caption, src }) => ({ uid, caption, src }));
    return { markdown: writeback.snapshot.article.markdown, beforeUnchanged: before === JSON.stringify(layout),
      galleryWriteback, localError, localUnchanged: beforeLocal === JSON.stringify([localLayout, editedArticle]),
      conflict, first, second, keep: images('layout'), remove: images('content') };
  });
  assert.equal(result.markdown, '请看[活动页面](https://campus.test/event?a=1&b=2)，**周五**前提交。\n\n只修改第二段。');
  assert.equal(result.beforeUnchanged, true);
  assert.equal(result.galleryWriteback, '开幕。\n\n![排版新图题](/crop/opening.jpg)\n\n圆桌。\n\n![圆桌图题](/crop/roundtable.jpg)\n\n结语。');
  assert.match(result.localError, /第 2 块的排版裁切版本无法回写.*本次未更新内容稿/);
  assert.equal(result.localUnchanged, true);
  assert.equal(result.conflict.code, 'PHOTO_EDIT_CONFLICT');
  assert.deepEqual(result.conflict.rows.map(({ uid, content }) => [uid, content]), [[result.first, null]]);
  const second = { uid: result.second, caption: '圆桌图题', src: '/crop/roundtable.jpg' };
  assert.deepEqual(result.remove, [second]);
  assert.deepEqual(result.keep, [{ uid: result.first, caption: '排版新图题', src: '/crop/opening.jpg' }, second]);
}

async function verifyTabs(first, second) {
  const canvas = page => page.locator('.cve-para');
  for (const page of [first, second]) await canvas(page).nth(1).waitFor();
  await canvas(first).first().fill('A 页改第一段。');
  await canvas(first).first().press('Tab');
  await first.waitForFunction(key => JSON.parse(localStorage.getItem(key)).doc[0].html === 'A 页改第一段。', layoutKey);
  await second.evaluate(base => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith(base + ':article:')) throw new DOMException('fixture quota failure', 'QuotaExceededError');
      return save.call(this, key, value);
    };
    window.restoreDraftWrites = () => { Storage.prototype.setItem = save; };
    window.confirmCalls = [];
    window.confirm = text => { window.confirmCalls.push(text); return false; };
  }, manualBase);
  await canvas(second).nth(1).fill('B 页改第二段。');
  await canvas(second).nth(1).press('Tab');
  assert.equal(await second.evaluate(() => window.fixtureNavigate('/other-media-platform')), false);
  assert.equal(await second.evaluate(() => window.confirmCalls.length), 1);
  assert.equal(await canvas(second).nth(1).textContent(), 'B 页改第二段。');
  await second.evaluate(() => {
    window.restoreDraftWrites();
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  });
  await second.getByText('排版稿有跨页冲突，副本已保存到草稿库').waitFor();
  await second.waitForFunction(base => Object.keys(localStorage).some(key => key.startsWith(base + ':article:') &&
    !key.endsWith(':history') && JSON.parse(localStorage.getItem(key)).doc[1]?.html === 'B 页改第二段。'), manualBase);
  const copies = await second.evaluate(({ layoutKey, manualBase }) => ({
    canonical: JSON.parse(localStorage.getItem(layoutKey)).doc,
    copies: Object.keys(localStorage).filter(key => key.startsWith(manualBase + ':article:') && !key.endsWith(':history'))
      .map(key => JSON.parse(localStorage.getItem(key)).doc),
  }), { layoutKey, manualBase });
  assert.deepEqual(copies.canonical.map(block => block.html), ['A 页改第一段。', '第二段。']);
  assert.deepEqual(copies.copies.map(doc => doc.map(block => block.html)), [['第一段。', 'B 页改第二段。']]);
  await second.getByRole('button', { name: '回到草稿库' }).click();
  assert.equal(await second.getByRole('dialog', { name: '草稿尚未保存' }).count(), 0);
  await second.getByTitle('打开「原有排版稿」', { exact: true }).click();
  await second.locator('.cve-para').nth(1).getByText('B 页改第二段。', { exact: true }).waitFor();

  // A first-apply handoff may survive a refresh before its compositor writes anything.
  await first.evaluate(({ layoutKey, flowKey }) => {
    const newer = JSON.parse(localStorage.getItem(layoutKey));
    const journal = JSON.parse(localStorage.getItem(flowKey));
    journal.pendingLayout = true;
    journal.styled = { ...newer, title: '待恢复排版', workspaceLayoutBaseRevision: null,
      doc: [{ uid: 'pending-p', kind: 'para', html: '较早会话中的待接力排版。' }],
      sourceDocument: { workspaceLayoutRevision: 'pending-application' } };
    localStorage.setItem(flowKey, JSON.stringify(journal));
  }, { layoutKey, flowKey });
  await first.reload();
  await first.getByText('排版稿有跨页冲突，副本已保存到草稿库').waitFor();
  assert.equal(await first.evaluate(key => JSON.parse(localStorage.getItem(key)).doc[0].html, layoutKey), 'A 页改第一段。');
  await first.waitForFunction(key => JSON.parse(localStorage.getItem(key)).pendingLayout === false, flowKey);
}

async function verifyIntent(page, requests) {
  const readSource = () => page.evaluate(key => {
    const { savedAt, ...draft } = JSON.parse(localStorage.getItem(key));
    return draft;
  }, sourceKey);
  const old = await readSource();
  const intent = { eventId: 71, assetId: 11, name: '活动报道' };
  await page.evaluate(intent => window.showWorkspace(intent), intent);
  const dialog = page.getByRole('dialog', { name: '预览活动资料', exact: true });
  await dialog.getByText('确认过的报道资料。').waitFor();
  const id = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), activeKey);
  assert.ok(id && id !== 'original');
  await dialog.getByRole('button', { name: '追加到写作材料' }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.evaluate(intent => window.showWorkspace({ ...intent }), intent);
  await page.waitForFunction(() => document.getElementById('news-source-material')?.value.includes('确认过的报道资料。'));
  assert.equal(await dialog.count(), 0);
  assert.deepEqual(requests, ['11', '11']); // Initial preview and the writer's confirmation read.
  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), activeKey), id);
  assert.deepEqual(await readSource(), old);
}

async function verifyLeaveGuard(browser, app) {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    await setup(context, app, []);
    const page = await context.newPage();
    await page.goto(origin);
    const paragraph = page.locator('.cve-para').first();
    await paragraph.waitFor();
    await page.evaluate(key => {
      const save = Storage.prototype.setItem;
      window.failureKey = key;
      Storage.prototype.setItem = function (name, value) {
        if (window.failureKey && name.startsWith(window.failureKey)) throw new DOMException('fixture quota failure', 'QuotaExceededError');
        return save.call(this, name, value);
      };
      window.confirmCalls = [];
      window.confirm = text => { window.confirmCalls.push(text); return false; };
      window.tryUnload = () => {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      };
    }, layoutKey);
    await paragraph.fill('下一次存储写入会失败。');
    await page.getByRole('tab', { name: '推文观察', exact: true }).click();
    await page.getByText('尚未添加监控目标').waitFor();
    await page.getByRole('tab', { name: '内容创作', exact: true }).click();
    await paragraph.filter({ hasText: '下一次存储写入会失败。' }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.confirmCalls), []);
    assert.equal(await page.evaluate(() => window.fixtureNavigate('/other-media-platform')), false);
    assert.equal(await page.evaluate(() => window.confirmCalls.length), 1);
    assert.equal(await page.evaluate(() => window.tryUnload()), true);
    await page.getByRole('button', { name: '回到草稿库' }).click();
    const alert = page.getByRole('dialog', { name: '草稿尚未保存' });
    await alert.waitFor();
    await alert.getByRole('button', { name: '留在此页' }).click();
    assert.equal(await paragraph.textContent(), '下一次存储写入会失败。');
    await page.evaluate(() => { window.failureKey = null; });
    assert.equal(await page.evaluate(() => window.tryUnload()), false);
    assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).doc[0].html, layoutKey), '下一次存储写入会失败。');
    await paragraph.fill('可同步刷出的新段落。');
    assert.equal(await page.evaluate(() => window.fixtureNavigate('/other-media-platform')), true);
    assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).doc[0].html, layoutKey), '可同步刷出的新段落。');
    assert.equal(await page.evaluate(() => window.confirmCalls.length), 1);
  } finally {
    await context.close();
  }
}

async function verifyPendingHandoff(browser, app) {
  const context = await browser.newContext();
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  try {
    await setup(context, app, []);
    const page = await context.newPage();
    await page.goto(origin);
    await page.locator('.cve-para').first().waitFor();
    await page.evaluate(key => {
      const journal = JSON.parse(localStorage.getItem(key));
      journal.pendingLayout = true;
      journal.styled = { title: '待接力排版', doc: [{ uid: 'handoff', kind: 'para', html: '尚未交给排版工具。' }],
        sourceDocument: { workspaceLayoutRevision: 'staged' } };
      localStorage.setItem(key, JSON.stringify(journal));
    }, flowKey);
    await page.route(/\/WechatComposer-[^/]+\.js$/, async route => { await delayed; await route.fallback(); });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.getByText('正在加载排版稿…', { exact: true }).waitFor();
    const result = await page.evaluate(key => {
      window.confirm = () => false;
      const journal = JSON.parse(localStorage.getItem(key));
      localStorage.setItem(key, JSON.stringify({ ...journal, pendingLayout: false, styled: null }));
      const native = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(native);
      return { native: native.defaultPrevented, navigated: window.fixtureNavigate('/other-media-platform'),
        saved: JSON.parse(localStorage.getItem(key)).pendingLayout };
    }, flowKey);
    assert.deepEqual(result, { native: true, navigated: false, saved: false });
    release();
    await page.locator('.cve-para').getByText('尚未交给排版工具。').waitFor();
    assert.equal(await page.evaluate(() => window.fixtureNavigate('/other-media-platform')), true);
    const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), layoutKey);
    assert.equal(saved.sourceDocument.workspaceLayoutRevision, 'staged');
    assert.equal(saved.doc[0].html, '尚未交给排版工具。');
  } finally {
    release();
    await context.close();
  }
}

async function verifyBackupReplacement(browser, app, quotaFailure) {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    await setup(context, app, []);
    const page = await context.newPage();
    const previousKey = layoutKey + ':previous';
    const embedded = 'data:image/png;base64,' + 'A'.repeat(70 * 1024);
    const currentMeta = { wxName: '当前公众号', author: '当前作者', publishTime: '2026-09-10',
      coverBig: '/fixture/current-big.png', coverSmall: '/fixture/current-small.png' };
    const old = { title: '当前排版稿', meta: currentMeta,
      doc: [...originalDoc, { uid: 'large', kind: 'styled', type: 'imageCard', src: embedded }] };
    const oldMeta = quotaFailure ? { author: '历史作者', coverSmall: '/fixture/old-small.png' } : null;
    const expectedMeta = { wxName: '', author: '', publishTime: '', coverBig: '', coverSmall: '', ...oldMeta };
    const incoming = { id: 21, title: '待恢复排版稿', doc: [{ uid: 'new', kind: 'para', html: '来自备份的正文。' }],
      ...(oldMeta && { meta: oldMeta }), draftKind: 'layout', isBackup: true, updatedAt: '2026-09-10T12:00:00Z' };
    let remoteBackup;
    let rejected = false;
    await page.route('**/api/wechat-compositions**', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith('/21')) return route.fulfill({ json: incoming });
      if (pathname.endsWith('/22')) return route.fulfill({ json: remoteBackup });
      if (route.request().method() === 'POST') {
        if (!rejected) { rejected = true; return route.fulfill({ status: 500, json: { error: 'fixture write failure' } }); }
        remoteBackup = route.request().postDataJSON();
        return route.fulfill({ status: 201, json: { id: 22 } });
      }
      return route.fulfill({ json: { items: [incoming] } });
    });
    await page.goto(origin);
    await page.locator('.cve-para').first().waitFor();
    await page.evaluate(({ layoutKey, old }) => localStorage.setItem(layoutKey, JSON.stringify(old)), { layoutKey, old });
    await page.reload();
    const title = page.locator('#wxc-title-input');
    await title.waitFor();
    if (!quotaFailure) {
      await page.evaluate(key => {
        const save = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (name === key) throw new DOMException('fixture quota failure', 'QuotaExceededError');
          return save.call(this, name, value);
        };
        window.allowLayoutWrites = () => { Storage.prototype.setItem = save; };
      }, layoutKey);
    }
    await title.fill('刚改过的当前排版稿');
    if (quotaFailure) {
      await page.evaluate(({ previousKey, manualBase }) => {
        const save = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key === previousKey || key.startsWith(manualBase + ':article:')) throw new DOMException('fixture quota failure', 'QuotaExceededError');
          return save.call(this, key, value);
        };
      }, { previousKey, manualBase });
    }
    await page.getByRole('button', { name: '查看备份', exact: true }).click();
    const list = page.getByRole('dialog', { name: '稿件备份' });
    await list.getByRole('button', { name: '排版稿', exact: true }).click();
    const restore = async () => {
      await list.getByRole('button', { name: '恢复排版稿', exact: true }).click();
      const confirm = page.getByRole('dialog', { name: '恢复排版稿？', exact: true });
      await confirm.getByText('将用备份「待恢复排版稿」恢复当前排版稿「刚改过的当前排版稿」。替换前会保留当前排版稿。').waitFor();
      await confirm.getByRole('button', { name: '确认恢复', exact: true }).click();
    };
    await restore();
    if (quotaFailure) {
      const blocked = page.getByRole('dialog', { name: '当前排版稿尚未保留', exact: true });
      const backup = blocked.getByRole('button', { name: '保存排版稿备份', exact: true });
      await backup.click();
      await blocked.waitFor({ state: 'hidden' });
      assert.equal(rejected, true);
      assert.equal(await title.inputValue(), '刚改过的当前排版稿');
      await list.getByText('待恢复排版稿', { exact: true }).waitFor();
      await restore();
      await backup.click();
      await blocked.waitFor({ state: 'hidden' });
      assert.equal(remoteBackup.title, '刚改过的当前排版稿');
      assert.equal(remoteBackup.doc[2].src, embedded);
      await restore();
    }
    await page.waitForFunction(() => document.getElementById('wxc-title-input')?.value === '待恢复排版稿');
    if (!quotaFailure) {
      const blocked = await page.evaluate(key => {
        const unload = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(unload);
        const canonical = JSON.parse(localStorage.getItem(key)).title;
        window.allowLayoutWrites();
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
        return { guarded: unload.defaultPrevented, canonical };
      }, layoutKey);
      assert.deepEqual(blocked, { guarded: true, canonical: '当前排版稿' });
    }
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)).title === '待恢复排版稿', layoutKey);
    const readMeta = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)).meta, layoutKey);
    assert.deepEqual(await readMeta(), expectedMeta);
    const undo = page.getByRole('button', { name: '撤销', exact: true });
    const redo = page.getByRole('button', { name: '重做', exact: true });
    assert.equal(await undo.isEnabled(), false, '恢复排版稿后不允许撤销回上一份稿件');
    const paragraph = page.locator('[data-cve-uid="new"] .cve-para');
    await paragraph.fill('历史稿修改后可撤销。');
    await title.click();
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)).doc[0].html.includes('修改后'), layoutKey);
    await page.reload();
    await undo.click();
    assert.equal(await paragraph.textContent(), '来自备份的正文。');
    await redo.click();
    assert.equal(await paragraph.textContent(), '历史稿修改后可撤销。');
    assert.deepEqual(await readMeta(), expectedMeta);
    if (!quotaFailure) {
      assert.deepEqual(await page.evaluate(key => {
        const saved = JSON.parse(localStorage.getItem(key));
        return [saved.title, saved.doc[2].src];
      }, previousKey), ['刚改过的当前排版稿', embedded]);
      await page.reload();
      await page.getByRole('button', { name: '恢复上一份排版草稿', exact: true }).click();
      const confirm = page.getByRole('dialog', { name: '恢复上一份排版草稿？', exact: true });
      await confirm.getByText('将用「刚改过的当前排版稿」恢复当前排版稿「待恢复排版稿」。本机恢复来源会保留，当前排版稿将另存。').waitFor();
      await confirm.getByRole('button', { name: '确认恢复', exact: true }).click();
      await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)).title === '刚改过的当前排版稿', layoutKey);
      assert.equal(await page.evaluate(base => Object.keys(localStorage).some(key => key.startsWith(base + ':article:') &&
        JSON.parse(localStorage.getItem(key)).title === '待恢复排版稿'), manualBase), true);
      assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).doc[2].src.length, previousKey), embedded.length);
      assert.deepEqual(await readMeta(), currentMeta);
    }
  } finally { await context.close(); }
}

async function verifyLegacyLayoutReplay(browser, app) {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    await setup(context, app, []);
    const page = await context.newPage();
    await page.addInitScript(({ layoutKey, originalDoc }) => {
      if (sessionStorage.getItem('legacy-layout-seeded')) return;
      sessionStorage.setItem('legacy-layout-seeded', '1');
      localStorage.setItem(layoutKey + ':history', JSON.stringify({
        index: 1, stack: [[{ uid: 'other', kind: 'para', html: '只属于当前稿的撤销正文。' }], originalDoc],
      }));
      localStorage.setItem(layoutKey + ':previous', JSON.stringify({
        title: '同正文的旧稿', doc: originalDoc, meta: { wxName: '历史账号' },
      }));
    }, { layoutKey, originalDoc });
    await page.goto(origin);
    const undo = page.getByRole('button', { name: '撤销', exact: true });
    await undo.waitFor();
    assert.equal(await undo.isEnabled(), true, '本地旧版撤销栈仍可用于它所属的稿件');
    await page.getByRole('button', { name: '恢复上一份排版草稿', exact: true }).click();
    await page.getByRole('dialog', { name: '恢复上一份排版草稿？' })
      .getByRole('button', { name: '确认恢复', exact: true }).click();
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)).title === '同正文的旧稿', layoutKey);
    assert.equal(await undo.isEnabled(), false, '即使正文相同，恢复的稿也不能回放被替换稿件的旧版撤销栈');
    const readMeta = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)).meta, layoutKey);
    assert.deepEqual(await readMeta(), { wxName: '历史账号', author: '', publishTime: '', coverBig: '', coverSmall: '' });

    await page.evaluate(key => localStorage.setItem(key + ':previous', JSON.stringify({
      title: '旧版 Markdown 排版稿', markdown: '只属于旧版 Markdown 的正文。', digest: '旧摘要',
    })), layoutKey);
    await page.getByRole('button', { name: '恢复上一份排版草稿', exact: true }).click();
    await page.getByRole('dialog', { name: '恢复上一份排版草稿？' })
      .getByRole('button', { name: '确认恢复', exact: true }).click();
    await page.locator('.cve-para').getByText('只属于旧版 Markdown 的正文。').waitFor();
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)).title === '旧版 Markdown 排版稿', layoutKey);
    assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).digest, layoutKey), '旧摘要');
    assert.deepEqual(await readMeta(), { wxName: '', author: '', publishTime: '', coverBig: '', coverSmall: '' });
  } finally { await context.close(); }
}

async function verifyLegacyIsolation(browser, app) {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    await setup(context, app, []);
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await page.goto(origin);
    await page.locator('.cve-para').first().waitFor();
    const globalLayout = 'wechat-composer-draft';
    const globalContent = 'mamage.aiNewsWriter.draft.v1';
    const ownerImport = 'wechat-composer-import.v2:901:902';
    const records = {
      [globalLayout]: JSON.stringify({ title: '旧全局排版的私密标题', markdown: '旧全局排版的私密正文' }),
      [globalContent]: JSON.stringify({ selectedChannels: ['wechat_article'], activeChannelKey: 'wechat_article',
        channelContent: { wechat_article: { title: '旧全局内容的私密标题', markdownText: '旧全局内容的私密正文' } } }),
      [ownerImport]: JSON.stringify({ title: '有归属的交接内容稿', markdown: '交接正文仅属于原工作空间。' }),
    };
    await page.evaluate(records => Object.entries(records).forEach(([key, raw]) => localStorage.setItem(key, raw)), records);

    for (const [userId, workspaceId] of [[903, 902], [901, 905]]) {
      await page.evaluate(([userId, workspaceId]) => window.showWorkspace(null, userId, workspaceId), [userId, workspaceId]);
      const create = page.getByRole('button', { name: '新建推文', exact: true });
      await create.waitFor();
      assert.equal(await page.getByRole('button', { name: '导入本机旧草稿', exact: true }).count(), 0);
      await create.click();
      await page.getByRole('button', { name: 'AI 工作流', exact: true }).click();
      await page.getByRole('button', { name: '导入文稿', exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: '导入旧排版草稿', exact: true }).count(), 0);
      assert.equal(await page.getByRole('dialog', { name: '载入这份内容稿？', exact: true }).count(), 0);
      const v1Entry = page.getByRole('button', { name: '导入旧稿', exact: true });
      if (await v1Entry.isVisible()) {
        await v1Entry.click();
        await page.getByRole('dialog', { name: '导入旧版草稿？', exact: true })
          .getByRole('button', { name: '确认导入', exact: true }).click();
        await page.getByRole('alert').getByText(/没有账号和工作空间归属/).waitFor();
      }
      assert.equal(await page.getByText(/旧全局.*私密|已有正文不得串稿|交接正文仅属于原工作空间/).count(), 0);
      assert.deepEqual(await page.evaluate(keys =>
        Object.fromEntries(keys.map(key => [key, localStorage.getItem(key)])), Object.keys(records)), records);
    }

    await page.evaluate(() => window.showWorkspace());
    await page.getByRole('dialog', { name: '载入这份内容稿？', exact: true })
      .getByRole('button', { name: '载入内容稿', exact: true }).click();
    await page.waitForFunction(key => JSON.parse(localStorage.getItem(key) || '{}').channelContent?.wechat_article?.markdownText
      === '交接正文仅属于原工作空间。', sourceKey);
    assert.deepEqual(await page.evaluate(keys => keys.map(key => localStorage.getItem(key)), [globalLayout, globalContent]),
      [records[globalLayout], records[globalContent]]);
    assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).doc, layoutKey), originalDoc);
  } finally { await context.close(); }
}


async function verifyComposerDelivery(browser, app) {
  const context = await browser.newContext({ viewport: { width: 1350, height: 900 }, reducedMotion: 'reduce' });
  try {
    await setup(context, app, []);
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    let reads = 0;
    let releaseLibrary;
    const held = new Promise(resolve => { releaseLibrary = resolve; });
    await page.route('**/api/wechat-style/blocks', async route => {
      reads++;
      await held;
      await route.fulfill({ json: { blocks: [] } });
    });

    const articleUrl = 'https://mp.weixin.qq.com/s/offline-sample';
    const inlineLink = 'https://campus.example.edu/agenda';
    const imageLink = 'https://campus.example.edu/photo-credits';
    const originalLink = 'https://campus.example.edu/original.jpg';
    await page.route('**/api/wechat-style/import-article', route => route.fulfill({ json: {
      title: '校园风格样稿', author: '样稿作者', sourceUrl: articleUrl, imageCount: 0,
      blocks: ['<p>正文参考 <a href="' + inlineLink + '">活动议程</a></p>'],
    } }));
    await page.goto(origin);
    const paragraph = () => page.locator('[data-cve-uid="p1"] .cve-para');
    const undo = page.getByRole('button', { name: '撤销', exact: true });
    const redo = page.getByRole('button', { name: '重做', exact: true });
    const global = page.getByRole('button', { name: '全局属性', exact: true });
    const background = page.getByLabel('页面背景', { exact: true });
    const titleField = page.locator('#wxc-title-input');
    const edit = async value => {
      await paragraph().fill(value);
      await titleField.click();
    };

    await edit('正文修订甲');
    await global.click();
    await background.fill('#d9abee');
    await edit('正文修订乙');
    await undo.click();
    assert.equal(await paragraph().textContent(), '正文修订甲');
    await global.click();
    assert.equal(await background.inputValue(), '#d9abee');
    await undo.click();
    assert.equal(await paragraph().textContent(), '正文修订甲');
    await global.click();
    assert.equal(await background.inputValue(), '#ffffff');
    await undo.click();
    assert.equal(await paragraph().textContent(), '第一段。');
    assert.equal(reads, 1, 'edits and style changes while the first request is pending must not refetch');
    releaseLibrary();
    const waitHistory = () => page.waitForFunction(key => {
      const draft = JSON.parse(localStorage.getItem(key));
      const history = JSON.parse(localStorage.getItem(key + ':history'));
      return history?.revision === draft?.composerHistoryRevision && history?.redo.length === 3;
    }, layoutKey);
    await waitHistory();
    await page.reload();
    await paragraph().waitFor();
    assert.ok(await redo.isEnabled());
    await redo.click();
    assert.equal(await paragraph().textContent(), '正文修订甲');
    await redo.click();
    await global.click();
    assert.equal(await background.inputValue(), '#d9abee');
    await redo.click();
    assert.equal(await paragraph().textContent(), '正文修订乙');

    await page.getByPlaceholder('粘贴公众号推文链接…').fill(articleUrl);
    await page.getByRole('button', { name: '全文复现', exact: true }).click();
    const importDialog = page.getByRole('dialog', { name: '推文导入预览' });
    await importDialog.getByText('样稿作者').waitFor();
    await importDialog.getByRole('button', { name: '全选', exact: true }).click();
    await importDialog.getByRole('button', { name: '追加到末尾', exact: true }).click();
    await page.waitForFunction(({ key, articleUrl }) => JSON.parse(localStorage.getItem(key)).doc
      .some(block => block.sampleReference?.sourceUrl === articleUrl), { key: layoutKey, articleUrl });

    const seeded = await page.evaluate(({ key, imageLink, originalLink }) => {
      const draft = JSON.parse(localStorage.getItem(key));
      const canvas = document.createElement('canvas');
      canvas.width = 920;
      canvas.height = 940;
      const ctx = canvas.getContext('2d');
      const pixels = ctx.createImageData(canvas.width, canvas.height);
      let seed = 421;
      for (let i = 0; i < pixels.data.length; i += 4) {
        seed = Math.imul(seed, 1664525) + 1013904223 | 0;
        pixels.data[i] = seed >>> 24;
        pixels.data[i + 1] = seed >>> 16;
        pixels.data[i + 2] = seed >>> 8;
        pixels.data[i + 3] = 255;
      }
      ctx.putImageData(pixels, 0, 0);
      const src = canvas.toDataURL('image/jpeg', 0.96);
      for (const n of [1, 2, 3]) draft.doc.push({ uid: 'crop-' + n, kind: 'styled', type: 'imageCard',
        src, originalImageSrc: originalLink, linkHref: imageLink + '#' + n, caption: '现场图 ' + n });
      delete draft.composerHistoryRevision;
      localStorage.setItem(key, JSON.stringify(draft));
      localStorage.removeItem(key + ':history');
      return src.length;
    }, { key: layoutKey, imageLink, originalLink });
    assert.ok(seeded * 3 > 2 * 1024 * 1024);
    await page.reload();
    await page.getByRole('button', { name: '更多', exact: true }).click();
    await page.getByRole('menuitem', { name: '样稿来源', exact: true }).click();
    const sampleDialog = page.getByRole('dialog', { name: '样稿来源' });
    assert.equal(await sampleDialog.getByRole('link', { name: '校园风格样稿' }).getAttribute('href'), articleUrl);
    await sampleDialog.getByText('样稿作者', { exact: false }).waitFor();
    await page.keyboard.press('Escape');
    await sampleDialog.waitFor({ state: 'hidden' });

    await edit('含大图的草稿仍可撤销');
    await page.waitForFunction(key => {
      const draft = JSON.parse(localStorage.getItem(key));
      const history = JSON.parse(localStorage.getItem(key + ':history'));
      return draft.doc[0].html === '含大图的草稿仍可撤销' && history?.revision === draft.composerHistoryRevision
        && history.undo.length > 0;
    }, layoutKey);
    const historySize = await page.evaluate(key => localStorage.getItem(key + ':history').length, layoutKey);
    assert.ok(historySize < 8192, 'history must only store changed fields');
    await page.reload();
    await undo.click();
    assert.equal(await paragraph().textContent(), '正文修订乙');

    let previews = 0;
    await page.route('**/api/wechat-preview', async route => {
      previews++;
      const { html } = route.request().postDataJSON();
      assert.ok(Buffer.byteLength(html) <= 2 * 1024 * 1024);
      assert.ok(!html.includes(originalLink) && !html.includes(articleUrl));
      const result = await page.evaluate(async ({ html, inlineLink }) => {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const photos = [...doc.querySelectorAll('a img')];
        return {
          links: photos.map(photo => photo.parentElement.getAttribute('href')),
          sizes: await Promise.all(photos.map(async photo => {
            const decoded = new Image();
            decoded.src = photo.getAttribute('src');
            await decoded.decode();
            return decoded.naturalWidth;
          })),
          inline: Boolean(doc.querySelector('a[href="' + inlineLink + '"]')),
        };
      }, { html, inlineLink });
      assert.deepEqual(result, { links: [1, 2, 3].map(n => imageLink + '#' + n), sizes: [920, 920, 920], inline: true });
      await route.fulfill({ json: { path: '/api/wechat-preview/test-token' } });
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '更多', exact: true }).click();
    await page.getByRole('menuitem', { name: '手机预览', exact: true }).click();
    await page.getByRole('dialog', { name: '手机预览' }).waitFor();
    assert.equal(previews, 1);
    assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).doc.find(block => block.uid === 'crop-1').src.length,
      layoutKey), seeded);
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1350, height: 900 });
    await page.evaluate(() => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.endsWith(':history') && value.length > 95) throw new DOMException('history fixture limit', 'QuotaExceededError');
        return setItem.call(this, key, value);
      };
    });
    await edit('本机历史空间不足时正文仍能保存');
    await page.waitForFunction(key => {
      const draft = JSON.parse(localStorage.getItem(key));
      const raw = localStorage.getItem(key + ':history');
      return draft.doc[0].html === '本机历史空间不足时正文仍能保存'
        && raw?.length <= 95 && JSON.parse(raw).revision === draft.composerHistoryRevision;
    }, layoutKey);
    assert.ok(await undo.isEnabled(), 'a history quota failure must not clear the live history');
  } finally {
    await context.close();
  }
}
async function verifyArchiveOpenLifetime(browser, app) {
  const archive = (id, name) => ({ id, name, title: name, revision: 5, doc: [
    { uid: 'text-' + id, kind: 'para', html: name + '正文' },
    { uid: 'heading-' + id, kind: 'styled', type: 'h2', content: name + '小标题' },
  ] });
  const first = archive(43, '旧稿甲');
  const second = archive(44, '旧稿乙');
  const other = archive(45, '另一个工作区的稿件');
  for (const scenario of ['open another', 'new draft', 'switch workspace', 'unmount']) {
    const context = await browser.newContext({ reducedMotion: 'reduce' });
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    try {
      await setup(context, app, []);
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      const listReads = [];
      await page.route(url => url.origin === origin && url.pathname.startsWith('/api/wechat-compositions'), async route => {
        const { pathname } = new URL(route.request().url());
        const unit = route.request().headers()['x-mamage-unit-id'];
        if (pathname === '/api/wechat-compositions') {
          listReads.push(unit);
          return route.fulfill({ json: { items: unit === '902' ? [first, second] : [other] } });
        }
        if (pathname.endsWith('/43')) {
          assert.equal(unit, '902');
          started.resolve();
          await release.promise;
          return scenario === 'unmount'
            ? route.fulfill({ status: 404, json: { error: 'NOT_FOUND' } })
            : route.fulfill({ json: first });
        }
        return route.fulfill({ json: second });
      });
      await page.goto(origin + '/?view=monitor');
      await page.evaluate(offer => window.showComposer(902, offer), scenario === 'new draft');
      await page.getByTitle('打开「旧稿甲」').click();
      await started.promise;
      const title = page.locator('#wxc-title-input');
      if (scenario === 'open another') {
        await page.getByTitle('打开「旧稿乙」').click();
        await page.locator('[data-cve-uid="text-44"] .cve-para').fill('乙稿修改已进入恢复副本');
        await page.waitForFunction(() => Object.values(localStorage).some(raw => raw.includes('乙稿修改已进入恢复副本')));
      } else if (scenario === 'new draft') {
        await page.getByRole('button', { name: '新建推文', exact: true }).click();
        await page.getByRole('dialog', { name: '新建推文' }).waitFor();
      } else if (scenario === 'switch workspace') {
        await page.evaluate(() => window.showComposer(903));
        await page.getByTitle('打开「另一个工作区的稿件」').waitFor();
      } else {
        await page.evaluate(() => window.hideComposer());
        await page.locator('.wxc-composer').waitFor({ state: 'detached' });
      }
      const before = listReads.length;
      const response = page.waitForResponse(response => new URL(response.url()).pathname === '/api/wechat-compositions/43');
      release.resolve();
      await (await response).finished();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await title.count(), scenario === 'open another' ? 1 : 0, scenario);
      assert.equal(listReads.length, before, 'stale failures cannot reload the archive list');
      if (scenario === 'open another') {
        assert.equal(await title.inputValue(), second.title);
        const heading = page.locator('[data-cve-uid="heading-44"] [data-cve-slot="content"][contenteditable=true]');
        await heading.fill('仍聚焦的新小标题');
        await page.evaluate(() => window.hideComposer());
        await heading.waitFor({ state: 'detached' });
        const draft = await page.evaluate(() => Object.entries(localStorage)
          .filter(([key]) => /^wechat-composer-draft.v2:901:902:article:[^:]+$/.test(key))
          .map(([, raw]) => JSON.parse(raw)).find(draft => draft.openId === 44));
        assert.match(draft?.doc[0]?.html || '', /乙稿修改已进入恢复副本/);
        assert.equal(draft.doc[1].content, '仍聚焦的新小标题');
      }
      if (scenario === 'new draft') {
        await page.getByRole('button', { name: '自定义编辑台' }).click();
        await title.waitFor();
        assert.equal(await title.inputValue(), '');
      }
    } finally {
      release.resolve();
      await context.close();
    }
  }
}

async function main() {
  const app = await bundle();
  const browser = await chromium.launch();
  try {
    await verifyMonitorEntry(browser, app);
    await verifyMonitorScope(browser, app);
    console.log('通过：观察冷开、取消与接受交接、活动资料直达写作');
    const context = await browser.newContext({ reducedMotion: 'reduce' });
    const requests = [];
    await setup(context, app, requests);
    const first = await context.newPage();
    const second = await context.newPage();
    first.setDefaultTimeout(8000);
    second.setDefaultTimeout(8000);
    const readFlushedLayout = page => page.evaluate(key => {
      window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
      return JSON.parse(localStorage.getItem(key));
    }, layoutKey);
    await first.goto(origin);
    await first.locator('.cve-para').nth(1).waitFor();
    const baseline = await readFlushedLayout(first);
    assert.equal(baseline.workspaceSavedRevision, undefined, 'showing a saved legacy layout must not rewrite it');
    await second.goto(origin);
    await second.locator('.cve-para').nth(1).waitFor();
    assert.deepEqual(await readFlushedLayout(second), baseline,
      'opening the same saved layout in another tab must not publish a new revision');
    await verifyMerge(first);
    await verifyTabs(first, second);
    await verifyIntent(first, requests);
    await verifyLeaveGuard(browser, app);
    await verifyPendingHandoff(browser, app);
    await verifyBackupReplacement(browser, app, false);
    await verifyBackupReplacement(browser, app, true);
    await verifyLegacyLayoutReplay(browser, app);
    await verifyLegacyIsolation(browser, app);
    await verifyComposerDelivery(browser, app);
    await verifyArchiveOpenLifetime(browser, app);
    console.log('通过：旧稿请求隔离、切换与卸载、聚焦标题恢复');
    console.log('通过：双标签冲突、图文交接、离页保护、备份与账号隔离、排版历史、样稿来源、手机预览和样式请求');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
