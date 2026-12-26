const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://wechat-draft.fixture';
const draftKey = 'wechat-composer-draft.v2:7:2:ai:article:fixture';
const baseline = process.argv.find(arg => arg.startsWith('--baseline='))?.slice('--baseline='.length);
const longDraft = {
  title: '校园活动长稿',
  doc: Array.from({ length: 300 }, (_, index) => ({
    uid: `part-${index}`, kind: 'para', html: `第 ${index + 1} 段。` + '校园活动记录。'.repeat(44),
    ...(index === 299 && { spacing: { marginTop: 7 } }),
  })),
  sourceDocument: { markdown: '保留来源资料' },
};

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/wechat-draft-persistence-fixture.jsx');
  const original = baseline && execFileSync('git', ['show', `${baseline}:apps/web/src/WechatComposer.jsx`], { cwd: root, encoding: 'utf8' });
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'draft-persistence-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (original && id === path.join(root, 'src/WechatComposer.jsx')) return original;
        if (id !== input) return;
        return `
          import React from 'react';
          import './ui/liquidGlassKit.css';
          import './global.css';
          import { createAppRoot } from './createAppRoot';
          import WechatComposer from './WechatComposer';
          const app = createAppRoot();
          window.showDraft = (initialArticle, key, options = {}) => app.render(<>
            <button onClick={() => { window.workflowRead = localStorage.getItem(window.draftKey); }}>读取工作流草稿</button>
            <WechatComposer key={key} guided currentUser={{ id: 7 }} workspaceId={2}
              draftStorageKey={options.storageKey || window.draftKey} initialArticle={initialArticle} active={options.active ?? true} />
          </>);
          window.hideDraft = () => app.render(null);
          window.showManual = (workspaceId = 2) => app.render(<WechatComposer key={'manual:' + workspaceId}
            currentUser={{ id: 7 }} workspaceId={workspaceId} />);
          window.showDraft(sessionStorage.getItem('restore-fixture') ? null : window.fixtureDraft, 'start');
        `;
      },
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<link rel="stylesheet" href="/' + output.find(asset => asset.fileName.endsWith('.css')).fileName + '">' +
    '<div id="root"></div><div class="mamage-toast-root"><div role="status"></div><div role="alert"></div></div><script type="module" src="/' + output.find(chunk => chunk.isEntry).fileName + '"></script>';
  return { html, files: new Map(output.map(file => ['/' + file.fileName, file])) };
}

async function setup(page, app, archive) {
  await page.addInitScript(({ draftKey, longDraft }) => {
    window.draftKey = draftKey;
    window.fixtureDraft = longDraft;
    const stringify = JSON.stringify;
    const setItem = Storage.prototype.setItem;
    window.operations = [];
    JSON.stringify = function (data, ...rest) {
      const type = Array.isArray(data) && data.length === 300 ? 'doc'
        : data?.doc?.length === 300 ? 'draft' : data?.stack?.[0]?.length === 300 ? 'history' : '';
      const start = performance.now();
      const result = stringify.call(this, data, ...rest);
      if (type) window.operations.push({ type, ms: performance.now() - start });
      return result;
    };
    Storage.prototype.setItem = function (key, value) {
      const start = performance.now();
      const result = setItem.call(this, key, value);
      if (this === localStorage && (key.startsWith(draftKey) || key.startsWith('wechat-composer-draft.v2:7:2'))) {
        window.operations.push({ type: key.endsWith(':history') ? 'history-write' : 'draft-write', ms: performance.now() - start });
      }
      return result;
    };
    window.inputFrames = [];
    document.addEventListener('input', event => {
      if (!event.target.matches('.cve-para')) return;
      const start = performance.now();
      requestAnimationFrame(() => requestAnimationFrame(() => window.inputFrames.push(performance.now() - start)));
    }, true);
  }, { draftKey, longDraft });
  await page.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
    const asset = app.files.get(url.pathname);
    if (asset) return route.fulfill({ contentType: asset.fileName.endsWith('.css') ? 'text/css' : 'text/javascript', body: asset.source || asset.code });
    if (archive && url.pathname === '/api/wechat-compositions') {
      return route.fulfill({ json: { items: [archive.file] } });
    }
    if (archive && url.pathname === '/api/wechat-compositions/43') {
      if (req.method() === 'GET') return route.fulfill({ json: archive.file });
      const payload = req.postDataJSON();
      archive.expectedRevisions.push(payload.expectedRevision);
      if (archive.rejectNextSave) {
        archive.rejectNextSave = false;
        return route.fulfill({ status: 400, json: { message: '排版稿的样式或底稿信息过大，请减少样式或附件后重试。' } });
      }
      if (payload.expectedRevision !== archive.file.revision) return route.fulfill({ status: 409, json: { error: 'ARCHIVE_CHANGED' } });
      archive.file = { ...archive.file, ...payload, revision: archive.file.revision + 1 };
      return route.fulfill({ json: archive.file });
    }
    return route.fulfill({ json: { items: [], list: [] } });
  });
  await page.goto(origin);
}

const paragraph = page => page.locator('[data-cve-uid="part-0"] .cve-para');
const stored = (page, key = draftKey) => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
const waitForDraft = (page, text, key = draftKey) => page.waitForFunction(
  ({ key, text }) => JSON.parse(localStorage.getItem(key))?.doc[0]?.html.includes(text), { key, text });
const summarize = records => Object.fromEntries([...new Set(records.map(record => record.type))].map(type => {
  const samples = records.filter(record => record.type === type);
  return [type, { count: samples.length, ms: Number(samples.reduce((sum, record) => sum + record.ms, 0).toFixed(2)) }];
}));

async function measure(page, value) {
  await page.evaluate(() => { window.operations = []; window.inputFrames = []; });
  await paragraph(page).press('End');
  await page.keyboard.type(value, { delay: 30 });
  await page.waitForFunction(length => window.inputFrames.length === length, value.length);
  const { operations, inputFrames } = await page.evaluate(() => ({ operations: window.operations, inputFrames: window.inputFrames }));
  const beforePause = summarize(operations);
  await waitForDraft(page, value);
  await page.waitForFunction(() => window.operations.some(record => record.type === 'history-write'));
  return {
    beforePause,
    total: summarize(await page.evaluate(() => window.operations)),
    inputFrameP95Ms: Math.round(inputFrames.sort((a, b) => a - b)[Math.ceil(inputFrames.length * .95) - 1]),
  };
}

async function verifyBoundaries(page) {
  await page.keyboard.insertText('离页保存');
  await page.evaluate(() => {
    sessionStorage.setItem('restore-fixture', '1');
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  });
  await waitForDraft(page, '离页保存');
  const latest = await stored(page);
  assert.equal((await stored(page, draftKey + ':history')).revision, latest.composerHistoryRevision);
  await page.reload();
  await page.waitForFunction(() => document.querySelector('.cve-para')?.textContent.includes('离页保存'));
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  assert.doesNotMatch(await paragraph(page).textContent(), /离页保存/);
  await page.getByRole('button', { name: '重做', exact: true }).click();
  assert.match(await paragraph(page).textContent(), /离页保存/);

  await paragraph(page).press('End');
  await page.keyboard.insertText('工作流即时读取');
  await page.getByRole('button', { name: '读取工作流草稿' }).click();
  assert.match(await page.evaluate(() => JSON.parse(window.workflowRead).doc[0].html), /工作流即时读取/);

  await paragraph(page).press('End');
  await page.keyboard.insertText('隐藏补刷');
  await page.evaluate(() => window.showDraft(null, 'start', { active: false }));
  await waitForDraft(page, '隐藏补刷');
  await page.evaluate(() => window.showDraft(null, 'start'));
  await paragraph(page).press('End');
  await page.keyboard.insertText('切稿补刷');
  const otherKey = draftKey + ':other';
  await page.evaluate(key => window.showDraft({
    title: '另一份稿件', doc: [{ uid: 'other', kind: 'para', html: '原样保留另一份稿件' }],
  }, 'other', { storageKey: key }), otherKey);
  await waitForDraft(page, '切稿补刷');
  await waitForDraft(page, '原样保留另一份稿件', otherKey);
  await page.locator('[data-cve-uid="other"] .cve-para').press('End');
  await page.keyboard.insertText('卸载补刷');
  await page.evaluate(() => window.hideDraft());
  await waitForDraft(page, '卸载补刷', otherKey);
  assert.doesNotMatch((await stored(page)).doc[0].html, /卸载补刷/);
}

async function verifyManualTabs(browser, app) {
  const context = await browser.newContext();
  const archive = { file: { ...longDraft, id: 43, name: '校园排版存档', revision: 5 }, expectedRevisions: [] };
  const manualBase = 'wechat-composer-draft.v2:7:2';
  const activeKey = (page, base = manualBase) =>
    page.evaluate(base => base + ':article:' + sessionStorage.getItem(base + ':active-manual'), base);

  async function editAtLifecycleBoundary(page, edit, base = manualBase, hidden = false) {
    await paragraph(page).press('End');
    // Read storage in the same browser task so a later debounce cannot hide a missed flush.
    const saved = await paragraph(page).evaluate((element, { edit, base, hidden }) => {
      element.append(document.createTextNode(edit));
      element.dispatchEvent(new InputEvent('input', { bubbles: true, data: edit, inputType: 'insertText' }));
      if (hidden) {
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });
        try { document.dispatchEvent(new Event('visibilitychange')); }
        finally { delete document.hidden; }
      } else {
        window.dispatchEvent(new PageTransitionEvent('pagehide'));
      }
      const id = sessionStorage.getItem(base + ':active-manual');
      return id && JSON.parse(localStorage.getItem(base + ':article:' + id));
    }, { edit, base, hidden });
    assert.ok(saved?.doc[0]?.html.includes(edit), `生命周期事件应立即保存首次编辑：${edit}`);
  }

  async function openFile() {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    await setup(page, app, archive);
    await page.waitForFunction(() => typeof window.showManual === 'function');
    await page.evaluate(() => window.showManual());
    await page.getByTitle('打开「校园排版存档」', { exact: true }).click();
    await paragraph(page).waitFor();
    return page;
  }
  try {
    const first = await openFile();
    const second = await openFile();
    await editAtLifecycleBoundary(first, '甲页编辑');
    await editAtLifecycleBoundary(second, '乙页编辑');
    const firstKey = await activeKey(first), secondKey = await activeKey(second);
    assert.notEqual(firstKey, secondKey);
    assert.match((await stored(first, firstKey)).doc[0].html, /甲页编辑/);
    assert.match((await stored(second, secondKey)).doc[0].html, /乙页编辑/);
    assert.equal((await stored(second, secondKey + ':history')).revision, (await stored(second, secondKey)).composerHistoryRevision);
    await first.getByRole('button', { name: '保存', exact: true }).click();
    await first.waitForFunction(key => !localStorage.getItem(key), firstKey);
    await second.getByRole('button', { name: '保存', exact: true }).click();
    const conflict = second.getByRole('dialog', { name: '另存推文副本' });
    await conflict.waitFor();
    assert.deepEqual(archive.expectedRevisions, [5, 5]);
    assert.match(archive.file.doc[0].html, /甲页编辑/);
    assert.doesNotMatch(archive.file.doc[0].html, /乙页编辑/);
    await conflict.getByRole('button', { name: '取消', exact: true }).click();
    assert.match(await paragraph(second).textContent(), /乙页编辑/);
    const otherBase = 'wechat-composer-draft.v2:7:3';
    await second.evaluate(() => window.showManual(3));
    await second.getByTitle('打开「校园排版存档」', { exact: true }).click();
    await editAtLifecycleBoundary(second, '第三组编辑', otherBase, true);
    const otherKey = await activeKey(second, otherBase);
    assert.match((await stored(second, otherKey)).doc[0].html, /第三组编辑/);
    assert.doesNotMatch((await stored(second, secondKey)).doc[0].html, /第三组编辑/);

    await second.evaluate(() => window.showManual());
    await paragraph(second).filter({ hasText: '乙页编辑' }).waitFor();
    assert.match(await paragraph(second).textContent(), /乙页编辑/);
    await second.getByRole('button', { name: '撤销', exact: true }).click();
    assert.doesNotMatch(await paragraph(second).textContent(), /乙页编辑/);
    await second.getByRole('button', { name: '重做', exact: true }).click();
    assert.match(await paragraph(second).textContent(), /乙页编辑/);
    await second.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    const recoveredKey = await activeKey(second);
    assert.notEqual(recoveredKey, secondKey);
    await second.getByRole('button', { name: '← 文件管理', exact: true }).click();
    await second.getByRole('button', { name: '不保存离开', exact: true }).click();
    await second.getByRole('button', { name: '新建推文', exact: true }).waitFor();
    for (const key of [secondKey, recoveredKey]) {
      await second.waitForFunction(key => !localStorage.getItem(key) && !localStorage.getItem(key + ':history'), key);
    }
    await second.evaluate(() => window.showManual(3));
    await paragraph(second).filter({ hasText: '第三组编辑' }).waitFor();
    assert.doesNotMatch(await paragraph(second).textContent(), /乙页编辑/);
  } finally {
    await context.close();
  }
}

async function verifyArchiveValidationRecovery(browser, app) {
  const page = await browser.newPage({ viewport: { width: 1300, height: 850 } });
  const archive = { file: { ...longDraft, id: 43, name: '排版恢复测试', revision: 5 }, expectedRevisions: [], rejectNextSave: true };
  try {
    await setup(page, app, archive);
    await page.evaluate(() => window.showManual());
    await page.getByTitle('打开「排版恢复测试」', { exact: true }).click();
    await paragraph(page).fill('本机更改应保留');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByText(/样式或底稿信息过大.*当前修改已保留/).waitFor();
    assert.equal(await paragraph(page).textContent(), '本机更改应保留');
    assert.equal(archive.file.revision, 5);
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/wechat-compositions/43') &&
        response.request().method() === 'PUT' && response.ok()),
      page.getByRole('button', { name: '保存', exact: true }).click(),
    ]);
    assert.equal(archive.file.revision, 6);
    assert.equal(archive.file.doc[0].html, '本机更改应保留');
  } finally { await page.close(); }
}

async function main() {
  const app = await bundle();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 750 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await setup(page, app);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await waitForDraft(page, '第 1 段');
    await page.waitForFunction(key => localStorage.getItem(key + ':history'), draftKey);
    await paragraph(page).click();
    const single = await measure(page, '甲');
    const burst = await measure(page, 'abcdefghijklmnopqrstuvwx');
    console.log(JSON.stringify({ baseline: baseline || false, single, burst }));
    if (baseline) return;
    assert.equal(single.total['draft-write'].count, 1);
    const writes = burst.total['draft-write'].count;
    // Under CPU throttling the continuous-input deadline can fire before the final paint sample.
    assert.ok(writes <= 2, JSON.stringify(burst));
    assert.equal(burst.total.draft.count, writes);
    assert.equal(burst.total['history-write'].count, writes);
    assert.deepEqual((await stored(page)).doc[299], longDraft.doc[299]);
    assert.deepEqual((await stored(page)).sourceDocument, longDraft.sourceDocument);
    await verifyBoundaries(page);
    assert.deepEqual(errors, []);
    await verifyManualTabs(browser, app);
    await verifyArchiveValidationRecovery(browser, app);
    console.log('离页、隐藏、切稿、卸载、撤销恢复和多标签页保存冲突通过');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
