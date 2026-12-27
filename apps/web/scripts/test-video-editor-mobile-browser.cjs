const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.resolve(root, '../server/package.json'))('playwright');
const origin = 'https://video-mobile.fixture';
const input = path.join(root, 'src/video-editor-mobile-fixture.jsx');
const source = fs.readFileSync(path.join(__dirname, 'fixtures/video-1s.webm'));
const draftKey = 'mamage_video_editor_project_v2:7:11';

async function bundle() {
  const { build } = await import('vite');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
    plugins: [{
      name: 'video-editor-mobile-fixture',
      resolveId: id => id === input ? id : null,
      load: id => id === input ? `
        import React from 'react';
        import { createAppRoot } from './createAppRoot';
        import VideoEditor from './VideoEditor';
        import './ui/liquidGlassKit.css';
        import './global.css';
        createAppRoot().render(<main style={{ padding: '0 10px' }}><VideoEditor userId={7} workspaceId={11} /></main>);
      ` : null,
    }],
  });
  const entry = output.find(file => file.isEntry).fileName;
  const css = output.find(file => file.fileName.endsWith('.css')).fileName;
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<link rel="stylesheet" href="/${css}"><div id="root"></div><script type="module" src="/${entry}"></script>`;
  return { html, assets: new Map(output.map(file => ['/' + file.fileName, file])) };
}

async function mockRequests(page, app, initial = {}) {
  const state = { allowUpload: false, saves: [], uploads: 0, copies: [] };
  await page.exposeFunction('recordCopy', value => { state.copies.push(value); });
  await page.addInitScript(({ key, initial }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({
      serverProjectId: '42', cloudVersion: 1, cloudSynced: true, name: '离线工程', clips: [], sources: [], ...initial,
    }));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: value => window.recordCopy(value) } });
  }, { key: draftKey, initial });
  let version = 1;
  await page.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const pathname = url.pathname;
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: app.html });
    const asset = app.assets.get(pathname);
    if (asset) return route.fulfill({ contentType: pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
      body: asset.code || asset.source });
    if (pathname === '/source.webm') return route.fulfill({ contentType: 'video/webm', body: source });
    if (pathname === '/api/video-projects/assets/direct/init') {
      return route.fulfill({ status: state.allowUpload ? 404 : 403, json: { message: '离线上传被拒绝' } });
    }
    if (pathname === '/api/video-projects/assets') {
      if (req.method() === 'POST') {
        const assetId = 9 + state.uploads++;
        return route.fulfill({ json: { asset: { assetId, url: '/source.webm' } } });
      }
      return route.fulfill({ json: { assets: Array.from({ length: state.uploads }, (_, index) =>
        ({ assetId: 9 + index, url: '/source.webm' })) } });
    }
    if (pathname === '/api/video-projects/42' && req.method() === 'PUT') {
      const data = req.postDataJSON();
      assert.equal(data.expectedVersion, version);
      state.saves.push(data.project);
      return route.fulfill({ json: { project: { id: '42', version: ++version } } });
    }
    if (pathname === '/api/video-projects/42') {
      return route.fulfill({ json: { project: { id: '42', version }, renderHistory: { jobs: [], nextBeforeId: null } } });
    }
    if (pathname === '/api/video-projects') return route.fulfill({ json: { projects: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  return state;
}

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
async function upload(page, { trigger = '＋ 本地', name = '活动现场.webm', buffer = source } = {}) {
  const waiting = page.waitForEvent('filechooser');
  await button(page, trigger).tap();
  await (await waiting).setFiles({ name, mimeType: 'video/webm', buffer });
}

function setKeyboard(page, bounds, event = 'resize') {
  return page.evaluate(({ bounds, event }) => {
    const viewport = window.visualViewport;
    for (const key of ['height', 'offsetTop']) {
      if (bounds) Object.defineProperty(viewport, key, { configurable: true, value: bounds[key] });
      else delete viewport[key];
    }
    viewport.dispatchEvent(new Event(event));
  }, { bounds, event });
}

async function waitUntilTouchable(page, locator) {
  await page.waitForFunction(el => {
    const r = el.getBoundingClientRect();
    const { offsetTop, height } = window.visualViewport;
    return r.top >= offsetTop && r.bottom <= offsetTop + height + 1 &&
      el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }, await locator.elementHandle());
}

async function verifyRecovery(page, state, reloadBeforeRetry) {
  const status = page.locator('.ve-save-status');
  const video = page.locator('.ve-video-track .ve-clip');
  const failed = page.getByText('上传失败 · 从「＋ 本地」重新选择原文件', { exact: true });
  await upload(page);
  await failed.waitFor();
  const clipId = await video.getAttribute('data-clip-id');
  await button(page, '立即保存').tap();
  await status.filter({ hasText: '剪辑进度仅保存在本机，时间线素材尚未同步' }).waitFor();
  assert.deepEqual(state.saves, []);
  if (reloadBeforeRetry) {
    await page.reload();
    await failed.waitFor();
    assert.equal(await video.getAttribute('data-clip-id'), clipId);
    await status.filter({ hasText: '时间线素材尚未同步' }).waitFor();
  }

  state.allowUpload = true;
  await upload(page);
  await failed.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !document.querySelector('.ve-panel-head').innerText.includes('上传中'));
  await button(page, '立即保存').tap();
  await status.filter({ hasText: '已自动保存' }).waitFor();
  assert.equal(state.uploads, 1);
  assert.equal(state.saves.at(-1).sources[0].assetId, 9);
  assert.equal(state.saves.at(-1).clips[0].id, clipId);
  assert.equal(await video.count(), 1);
  await page.reload();
  assert.equal(await video.getAttribute('data-clip-id'), clipId);
  assert.ok(await button(page, 'FFmpeg 导出').isEnabled());
}

async function verifyReorder(page) {
  const clips = page.locator('.ve-video-track .ve-clip');
  const names = () => clips.locator('strong').allTextContents();
  await button(page, '＋ 留白').tap();
  assert.deepEqual(await names(), ['活动现场.webm', '留白']);
  const group = page.getByRole('group', { name: '调整片段顺序' });
  await button(group, '前移片段').tap();
  assert.deepEqual(await names(), ['留白', '活动现场.webm']);
  assert.ok(await button(group, '前移片段').isDisabled());
  await page.getByRole('button', { name: '↶', exact: true }).tap();
  assert.deepEqual(await names(), ['活动现场.webm', '留白']);
  assert.ok(await button(group, '前移片段').isDisabled());
  await button(group, '后移片段').tap();
  assert.deepEqual(await names(), ['留白', '活动现场.webm']);
  assert.ok(await button(group, '后移片段').isDisabled());
}

async function verifyKeyboard(page, state) {
  await button(page, '回到开头').tap();
  await page.locator('.ve-caption-entry input').fill('活动字幕');
  await button(page, '＋ 字幕').tap();
  await button(page.locator('.ve-caption-track'), '活动字幕').tap();
  const caption = page.getByRole('dialog', { name: '编辑字幕', exact: true });
  const text = caption.getByRole('textbox', { name: '字幕内容' });
  await text.tap();
  await text.fill('已校对字幕');
  await setKeyboard(page, { height: 270, offsetTop: 0 });
  await waitUntilTouchable(page, button(caption, '应用'));
  await setKeyboard(page, { height: 270, offsetTop: 110 }, 'scroll');
  await waitUntilTouchable(page, button(caption, '关闭'));
  await waitUntilTouchable(page, button(caption, '应用'));
  await button(caption, '应用').tap();
  await caption.waitFor({ state: 'detached' });

  await setKeyboard(page, null);
  await button(page, '发布文案').tap();
  const publication = page.getByRole('dialog', { name: '发布文案', exact: true });
  const body = publication.getByRole('textbox', { name: '正文', exact: true });
  await body.tap();
  await body.fill('核实后的发布文案');
  await setKeyboard(page, { height: 300, offsetTop: 0 });
  await waitUntilTouchable(page, button(publication, '复制文案'));
  await waitUntilTouchable(page, button(publication, '取消'));
  await waitUntilTouchable(page, body);
  assert.equal(await body.evaluate(el => el === document.activeElement), true);
  await button(publication, '复制文案').tap();
  assert.deepEqual(state.copies, ['核实后的发布文案']);
  await button(publication, '关闭').tap();
  await publication.waitFor({ state: 'detached' });
  await setKeyboard(page, null);
  await button(page, '发布文案').tap();
  assert.equal(await body.inputValue(), '核实后的发布文案');
  assert.equal(await button(page.locator('.ve-caption-track'), '已校对字幕').count(), 1);
}

async function verifySourceCollision(page, state) {
  const clipIds = () => page.locator('.ve-video-track .ve-clip').evaluateAll(nodes => nodes.map(el => el.dataset.clipId));
  const choice = page.getByRole('dialog', { name: '选择如何导入视频' });
  const failed = page.locator('.ve-media-card').filter({ hasText: '上传失败' });
  const status = page.locator('.ve-save-status');
  // Change a WebM metadata byte so the filename, size, timestamp and duration all match.
  const other = Buffer.from(source);
  const encoderOffset = other.indexOf('libvpx');
  assert.ok(encoderOffset >= 0);
  other[encoderOffset] = 'L'.charCodeAt(0);
  await upload(page);
  await failed.waitFor();
  const originalSourceId = await failed.getAttribute('data-source-id');
  const [originalClipId] = await clipIds();

  state.allowUpload = true;
  await upload(page, { buffer: other });
  await choice.waitFor();
  assert.deepEqual(await clipIds(), [originalClipId]);
  assert.equal(await failed.getAttribute('data-source-id'), originalSourceId);
  assert.equal(state.uploads, 0);
  assert.ok(await choice.evaluate(el => el.scrollWidth <= el.clientWidth));
  const addNew = button(choice, '作为新素材');
  await waitUntilTouchable(page, addNew);
  await addNew.tap();
  await choice.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelectorAll('.ve-video-track .ve-clip').length === 2 &&
    !document.querySelector('.ve-panel-head').innerText.includes('上传中'));
  const twoClips = await clipIds();
  assert.equal(twoClips[0], originalClipId);
  assert.equal(await failed.getAttribute('data-source-id'), originalSourceId);
  assert.equal(state.uploads, 1);
  assert.deepEqual(state.saves, []);

  // Simulate a draft saved before the browser started recording file digests.
  await page.evaluate(({ key, sourceId }) => {
    const draft = JSON.parse(localStorage.getItem(key));
    delete draft.sources.find(item => item.id === sourceId).fileFingerprint;
    localStorage.setItem(key, JSON.stringify(draft));
  }, { key: draftKey, sourceId: originalSourceId });
  await page.reload();
  await failed.waitFor();
  await upload(page, { trigger: '重连缺失素材 活动现场.webm', name: '原文件改名.webm' });
  await choice.waitFor();
  await button(choice, '重连缺失素材').tap();
  await failed.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !document.querySelector('.ve-panel-head').innerText.includes('上传中'));
  await button(page, '立即保存').tap();
  await status.filter({ hasText: '已自动保存' }).waitFor();
  assert.deepEqual(await clipIds(), twoClips);
  const saved = state.saves.at(-1);
  assert.equal(saved.clips[0].sourceId, originalSourceId);
  assert.equal(saved.sources.find(item => item.id === originalSourceId).assetId, 10);
  assert.equal(saved.sources.find(item => item.id === saved.clips[1].sourceId).assetId, 9);
}

test('大型视频跳过自动重连的内容读取', async () => {
  const { videoSourceIdentity } = await import('../src/utils/videoSourceIdentity.mjs');
  let reads = 0;
  const identity = await videoSourceIdentity({
    size: 5 * 1024 ** 3, lastModified: 1700000000000,
    arrayBuffer() { reads++; throw new Error('unexpected file read'); },
  });
  assert.equal(reads, 0);
  assert.deepEqual(identity, { fileModifiedAt: 1700000000000 });
});

test('窄屏视频工作台保存失败可恢复，片段可排序，键盘下可操作', { timeout: 30000 }, async t => {
  const app = await bundle();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  await t.test('两页离线工程分别改片名，刷新后字幕只回到它所在的工程', async t => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    t.after(() => context.close());
    const tabs = [await context.newPage(), await context.newPage()];
    const name = tab => tab.getByLabel('工程名称');
    const input = tab => tab.getByPlaceholder(/添加字幕/);
    for (const tab of tabs) {
      tab.setDefaultTimeout(4000);
      tab.on('dialog', dialog => dialog.accept());
      await mockRequests(tab, app, {
        serverProjectId: null, cloudSynced: false,
        sources: [{ id: 'camera', name: '采访', duration: 12 }],
        clips: [{ id: 'intro', sourceId: 'camera', inPoint: 0, outPoint: 4 }],
      });
      await tab.goto(origin);
      await tab.locator('.ve-save-status.is-media-local').waitFor();
    }
    await name(tabs[0]).fill('团代会');
    assert.equal(await tabs[1].evaluate(key => JSON.parse(localStorage.getItem(key)).name, draftKey), '团代会',
      '另一页仅查看不能抢走本机持久草稿');
    await input(tabs[0]).fill('大会开幕');
    await name(tabs[1]).fill('迎新赛');
    const isolatedTab = tabs[await tabs[0].evaluate(key => !!sessionStorage.getItem(key + ':tab'), draftKey) ? 0 : 1];
    const protectedOnClose = page => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    assert.ok(await protectedOnClose(isolatedTab), '关闭只剩本标签页副本的工程前需提醒');
    for (const index of [0, 1]) {
      const tab = tabs[index];
      await tab.reload();
      await tab.locator('.ve-save-status.is-media-local').waitFor();
      assert.equal(await name(tab).inputValue(), ['团代会', '迎新赛'][index]);
      assert.equal(await input(tab).inputValue(), index ? '' : '大会开幕');
      assert.equal(await protectedOnClose(tab), tab === isolatedTab);
    }
  });
  for (const away of [false, true]) await t.test(away
    ? '暂离剪辑页后另一页更换工程，回来时按原片恢复未提交的字幕'
    : '仅输入字幕后另一页换了工程，刷新仍按原片恢复', async t => {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    t.after(() => context.close());
    const page = await context.newPage();
    const other = await context.newPage();
    await mockRequests(page, app, {
      serverProjectId: null, cloudSynced: false,
      sources: [{ id: 'camera', name: '采访', duration: 12 }],
      clips: [{ id: 'intro', sourceId: 'camera', inPoint: 0, outPoint: 4 }],
    });
    page.on('dialog', dialog => dialog.accept());
    page.setDefaultTimeout(4000);
    await page.goto(origin);
    await page.locator('.ve-save-status.is-media-local').waitFor();
    const caption = page.getByPlaceholder(/添加字幕/);
    await caption.fill('嘉宾致辞');
    if (away) {
      await page.route(origin + '/away', route => route.fulfill({ contentType: 'text/html', body: '<html></html>' }));
      await page.goto(origin + '/away');
    }
    await other.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<html></html>' }));
    await other.goto(origin);
    await other.evaluate(key => localStorage.setItem(key, JSON.stringify({
      name: '另一场活动', clips: [], serverProjectId: null,
    })), draftKey);
    if (away) await page.goto(origin);
    else await page.reload();
    await page.locator('.ve-save-status').waitFor();
    assert.equal(await page.getByLabel('工程名称').inputValue(), '离线工程');
    assert.equal(await caption.inputValue(), '嘉宾致辞');
    assert.equal(await other.evaluate(key => JSON.parse(localStorage.getItem(key)).name, draftKey), '另一场活动');
    await page.getByLabel('工程名称').fill('继续编辑采访');
    assert.equal(await other.evaluate(key => JSON.parse(localStorage.getItem(key)).name, draftKey), '另一场活动');
  });
  await t.test('等待载入期间导入本机视频，元数据读取结束前不能切换工程', async t => {
    const page = await browser.newPage({ hasTouch: true, serviceWorkers: 'block' });
    t.after(() => page.close());
    page.setDefaultTimeout(4500);
    await mockRequests(page, app);
    const other = { id: '43', name: '另一场活动', version: 1, project: { clips: [] } };
    const gate = Promise.withResolvers();
    const path = origin + '/api/video-projects/43';
    await page.route(origin + '/api/video-projects', route => route.fulfill({ json: { projects: [other] } }));
    await page.route(path, async route => {
      await gate.promise;
      await route.fulfill({ json: { project: other } });
    });
    await page.goto(origin);
    const pending = page.waitForRequest(path);
    await page.getByLabel('载入云端工程').selectOption('43');
    await pending;
    await page.evaluate(() => {
      const property = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
      Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        ...property,
        set(url) {
          if (!String(url).startsWith('blob:') || this.isConnected) return property.set.call(this, url);
          window.readMetadata = () => property.set.call(this, url);
        },
      });
    });
    await upload(page);
    await page.waitForFunction(() => Boolean(window.readMetadata));
    gate.resolve();
    await page.locator('.ve-topbar').getByText('立即保存').waitFor();
    assert.equal(await page.getByLabel('工程名称').inputValue(), '离线工程');
    await page.evaluate(() => window.readMetadata());
    await page.locator('.ve-video-track .ve-clip').waitFor();
  });
  await t.test('换一份有字幕的工程不沿用上一份的烧录选项', async t => {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    t.after(() => page.close());
    page.setDefaultTimeout(4000);
    const project = {
      clips: [{ id: 'one', kind: 'blank', inPoint: 0, outPoint: 6 }],
      captions: [{ id: 'subtitle', at: 0, duration: 3, text: '发言' }],
    };
    await mockRequests(page, app, project);
    const other = { id: '43', name: '另一场活动', version: 1, project };
    await page.route(origin + '/api/video-projects', route => route.fulfill({ json: { projects: [other] } }));
    await page.route(origin + '/api/video-projects/43', route => route.fulfill({ json: { project: other } }));
    await page.goto(origin);
    const burn = page.getByRole('checkbox', { name: '烧录字幕' });
    await burn.check();
    await page.getByLabel('载入云端工程').selectOption('43');
    await page.waitForFunction(() => document.querySelector('[aria-label="工程名称"]').value === '另一场活动');
    assert.ok(await burn.isEnabled());
    assert.equal(await burn.isChecked(), false);
  });
  await t.test('载入工程的回执不能关掉用户刚打开的字幕校对或发布文案', async t => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      reducedMotion: 'reduce', serviceWorkers: 'block' });
    t.after(() => page.close());
    page.setDefaultTimeout(4000);
    await mockRequests(page, app, {
      clips: [{ id: 'one', kind: 'blank', inPoint: 0, outPoint: 6 }],
      captions: [{ id: 'subtitle', at: 0, duration: 3, text: '发言' }],
    });
    const other = { id: '43', name: '另一场活动', version: 1, project: { clips: [] } };
    await page.route(origin + '/api/video-projects', route => route.fulfill({ json: { projects: [other] } }));
    await page.goto(origin);
    for (const copy of [false, true]) {
      const gate = Promise.withResolvers();
      const path = origin + '/api/video-projects/43';
      await page.route(path, async route => {
        await gate.promise;
        await route.fulfill({ json: { project: other } });
      }, { times: 1 });
      const pending = page.waitForRequest(path);
      await page.getByLabel('载入云端工程').selectOption('43');
      await pending;
      const title = copy ? '发布文案' : '编辑字幕';
      const modal = page.getByRole('dialog', { name: title, exact: true });
      await button(page, copy ? '发布文案' : '发言').tap();
      const cue = copy ? modal.getByRole('textbox', { name: '正文', exact: true }) : modal.getByLabel('字幕内容');
      await cue.fill('现场校对尚未提交');
      gate.resolve();
      await page.locator('.ve-topbar').getByText('立即保存').waitFor();
      assert.equal(await page.getByLabel('工程名称').inputValue(), '离线工程');
      assert.equal(await cue.inputValue(), '现场校对尚未提交');
      await button(modal, '取消').tap();
    }
  });
  await t.test('切换前保存刚校对的字幕，保存失败或等待中继续编辑都保留当前工程', async t => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      reducedMotion: 'reduce', serviceWorkers: 'block' });
    t.after(() => page.close());
    page.setDefaultTimeout(4500);
    const state = await mockRequests(page, app, {
      clips: [{ id: 'one', kind: 'blank', inPoint: 0, outPoint: 6 }],
      captions: [{ id: 'subtitle', at: 0, duration: 3, text: '原话' }],
    });
    const other = { id: '43', name: '迎新系列赛', version: 1, project: { clips: [] } };
    await page.route(origin + '/api/video-projects', route => route.fulfill({ json: { projects: [
      { id: '42', name: '离线工程' }, other,
    ] } }));
    let reads = 0, finishRead;
    const paused = new Promise(resolve => { finishRead = resolve; });
    await page.route(origin + '/api/video-projects/43', async route => {
      if (++reads === 1) await paused;
      await route.fulfill({ json: { project: other } });
    });
    await page.goto(origin);
    const projects = page.getByLabel('载入云端工程');
    const name = page.getByRole('textbox', { name: '工程名称' });
    await button(page.locator('.ve-caption-track'), '原话').tap();
    const modal = page.getByRole('dialog', { name: '编辑字幕' });
    await modal.getByLabel('字幕内容').fill('已核对的原话');
    await button(modal, '应用').tap();
    await page.route(origin + '/api/video-projects/42', route =>
      route.fulfill({ status: 422, json: { error: 'SAVE_FAILED' } }), { times: 1 });
    await projects.selectOption('43');
    await page.locator('.ve-save-status').filter({ hasText: '服务端保存失败' }).waitFor();
    assert.equal(reads, 0);
    assert.equal(await name.inputValue(), '离线工程');
    assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).captions[0].text, draftKey), '已核对的原话');
    const changing = page.waitForRequest(origin + '/api/video-projects/43');
    await projects.selectOption('43');
    await changing;
    assert.equal(state.saves.length, 1);
    assert.equal(state.saves[0].captions[0].text, '已核对的原话');
    await name.fill('刚修改的片名');
    finishRead();
    await button(page, '立即保存').waitFor();
    assert.equal(await name.inputValue(), '刚修改的片名');
    await projects.selectOption('43');
    await page.waitForFunction(() => document.querySelector('[aria-label="工程名称"]').value === '迎新系列赛');
    assert.deepEqual(state.saves.map(project => project.name), ['离线工程', '刚修改的片名']);
  });
  for (const [width, height] of [[320, 568], [390, 844]]) {
    await t.test(`${width}×${height}`, async t => {
      const page = await browser.newPage({ viewport: { width, height }, isMobile: true, hasTouch: true,
        reducedMotion: 'reduce', serviceWorkers: 'block' });
      t.after(() => page.close());
      page.setDefaultTimeout(4500);
      const state = await mockRequests(page, app);
      await page.goto(origin);
      await verifyRecovery(page, state, width === 320);
      await verifyReorder(page);
      await verifyKeyboard(page, state);
    });
  }
  await t.test('320px 同名同大小不覆盖旧片，旧稿原文件改名后仍可手动重连', async t => {
    const page = await browser.newPage({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true,
      reducedMotion: 'reduce', serviceWorkers: 'block' });
    t.after(() => page.close());
    page.setDefaultTimeout(4500);
    const state = await mockRequests(page, app);
    await page.addInitScript(() => Object.defineProperty(File.prototype, 'lastModified', { get: () => 1700000000000 }));
    await page.goto(origin);
    await verifySourceCollision(page, state);
  });
  await t.test('多个同名缺失来源必须明确选定一个片段', async t => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
      reducedMotion: 'reduce', serviceWorkers: 'block' });
    t.after(() => page.close());
    page.setDefaultTimeout(4500);
    const state = await mockRequests(page, app);
    state.allowUpload = true;
    await page.addInitScript(({ key, size }) => {
      const ids = ['missing-a', 'missing-b'];
      localStorage.setItem(key, JSON.stringify({
        name: '离线旧工程',
        clips: ids.map(id => ({ id: 'clip-' + id, sourceId: id, inPoint: 0, outPoint: 1 })),
        sources: ids.map(id => ({ id, name: '活动现场.webm', size, duration: 1, origin: 'local', offline: true })),
      }));
    }, { key: draftKey, size: source.length });
    await page.goto(origin);
    await upload(page);
    const dialog = page.getByRole('dialog', { name: '选择如何导入视频' });
    const confirm = button(dialog, '重连缺失素材');
    await confirm.waitFor();
    assert.ok(await confirm.isDisabled());
    assert.equal(state.uploads, 0);
    const select = dialog.getByRole('combobox', { name: '缺失素材' });
    assert.deepEqual(await select.locator('option').allTextContents(), [
      '请选择缺失素材', '活动现场.webm · 00:01 · V1 片段 1', '活动现场.webm · 00:01 · V1 片段 2',
    ]);
    await select.selectOption('missing-b');
    await confirm.tap();
    await dialog.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.querySelector('.ve-media-card[data-source-id="missing-b"] video') &&
      !document.querySelector('.ve-panel-head').innerText.includes('上传中'));
    assert.equal(await page.locator('.ve-video-track .ve-clip').count(), 2);
    assert.equal(await page.locator('.ve-media-card.is-offline').getAttribute('data-source-id'), 'missing-a');
    assert.equal(state.uploads, 1);
    assert.deepEqual(state.saves, []);
  });
});
