const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { before, after, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://workspace-handoff.fixture';
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>';
const STEP_TIMEOUT = 6000;
const CASE_TIMEOUT = 30000;
let html, files, browser;

async function within(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), STEP_TIMEOUT);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function holdResponse(t, label) {
  const started = Promise.withResolvers();
  const released = Promise.withResolvers();
  const finished = Promise.withResolvers();
  t.after(released.resolve);
  return {
    async reply(send) {
      started.resolve();
      try {
        await released.promise;
        await send();
      } finally {
        finished.resolve();
      }
    },
    waitForStart: () => within(started.promise, label + ' request'),
    async release() {
      released.resolve();
      await within(finished.promise, label + ' route to settle');
    },
  };
}

before(async () => {
  const { build } = await import('vite');
  const input = path.join(root, 'src/workspace-handoff-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'workspace-handoff-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import { createAppRoot } from './createAppRoot';
          import WechatComposer from './WechatComposer';
          import AlbumDesktop from './AlbumDesktopRoute';
          import { addMany, setStationUser } from './services/transferStore';
          import { bindTabWorkspace, setToken } from './services/sessionToken';
          import { fetchProjectPreviews } from './services/projectPreviewService';
          import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
          import './global.css';
          setToken('synthetic-session');
          const app = createAppRoot();
          const user = { id: 7, organization_id: 1 };
          const initialArticle = { title: '试验稿', doc: [{ uid: 'start', kind: 'styled',
            type: 'imageCard', src: '/fixture/start.svg', caption: '原图图注' }] };
          window.seed = addMany;
          window.preview = fetchProjectPreviews;
          window.bind = unit => bindTabWorkspace(workspaceHeaders(unit));
          window.scope = workspaceId => {
            window.bind(workspaceId);
            setStationUser(user.id, { organizationId: user.organization_id, unitId: workspaceId });
          };
          window.show = (page, workspaceId) => {
            window.scope(workspaceId);
            app.render(page === 'albums' ? <AlbumDesktop currentUser={user} workspaceId={workspaceId}
              onOpen={() => {}} folderStyle="classic" /> :
              <WechatComposer guided currentUser={user} workspaceId={workspaceId}
                draftStorageKey={'fixture:' + workspaceId} initialArticle={initialArticle} />);
          };
        `;
      },
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const sheets = output.filter(file => file.fileName.endsWith('.css')).map(file => '<link rel="stylesheet" href="/' + file.fileName + '">');
  html = '<!doctype html><html data-glass-fallback="true"><meta charset="utf-8">' + sheets.join('') +
    '<div id="root"></div><div class="mamage-toast-root"><div role="alert"></div><div role="status"></div></div>' +
    '<script type="module" src="/' + output.find(file => file.isEntry).fileName + '"></script>';
  files = new Map(output.map(file => ['/' + file.fileName, file]));
  browser = await chromium.launch({ timeout: 10000 });
}, { timeout: 45000 });
after(async () => { await browser?.close(); }, { timeout: 10000 });

async function fixture(t, intercept, query = '', options = {}) {
  const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block', viewport: { width: 1440, height: 900 }, ...options });
  t.after(() => page.close(), { timeout: STEP_TIMEOUT });
  page.setDefaultTimeout(STEP_TIMEOUT);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    const asset = files.get(url.pathname);
    if (asset) return route.fulfill({ contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css',
      body: asset.code || asset.source });
    if (url.pathname.startsWith('/fixture/')) return route.fulfill({ contentType: 'image/svg+xml', body: svg });
    if (url.pathname === '/api/wechat-style/blocks') return route.fulfill({ json: [] });
    return intercept(route, url);
  });
  await page.goto(origin + '/' + query);
  await page.waitForFunction(() => window.show);
  return page;
}

test('公众号选图逐批核验，切组丢弃迟到结果，插入时重新核验', { timeout: CASE_TIMEOUT }, async t => {
  const stationReads = [];
  const first = holdResponse(t, 'workspace 8 station items');
  const targetId = 201;
  const stationIds = Array.from({ length: targetId }, (_, i) => i + 1);
  let hidePhoto = false;
  const page = await fixture(t, async (route, url) => {
    const request = route.request();
    if (url.pathname !== '/api/photos/station-items' || request.method() !== 'POST') return route.abort();
    const { photoIds: ids } = request.postDataJSON();
    const unit = request.headers()['x-mamage-unit-id'];
    stationReads.push({ unit, ids });
    const items = (unit === '8' ? [81] : hidePhoto ? [] : [targetId]).filter(id => ids.includes(id))
      .map(id => ({ id, url: '/fixture/group-' + unit + '-' + id + '.svg', description: '组' + unit + '已授权照片' }));
    const reply = () => route.fulfill({ json: { items } });
    return unit === '8' ? first.reply(() => reply().catch(() => {})) : reply();
  });
  await within(page.evaluate(async ids => {
    window.scope(9);
    await window.seed(ids.map(id => ({
      id, description: '未核验的站内条目' + id, url: '/fixture/cached-' + id + '.svg',
    })));
    window.scope(8);
    await window.seed([{ id: 81, description: '旧组站内条目', url: '/fixture/old-81.svg' }]);
    window.show('composer', 8);
  }, stationIds), 'station seed');
  const canvas = page.getByLabel('正文画布');
  await canvas.locator('img').first().click();
  const picker = page.getByRole('dialog', { name: '选择照片（替换当前图片）' });
  await picker.waitFor();
  await first.waitForStart();
  await page.evaluate(() => window.show('composer', 9));
  const readable = picker.getByRole('button', { name: '组9已授权照片' });
  await readable.waitFor();
  await first.release();
  assert.equal(await picker.getByText('组8已授权照片').count(), 0);
  assert.equal(await picker.getByText(/旧组站内条目|未核验的站内条目/).count(), 0);
  assert.deepEqual(stationReads, [
    { unit: '8', ids: [81] },
    { unit: '9', ids: stationIds.slice(0, 200) },
    { unit: '9', ids: [targetId] },
  ]);
  hidePhoto = true;
  const [verified] = await Promise.all([
    page.waitForResponse(response => {
      const request = response.request();
      return new URL(response.url()).pathname === '/api/photos/station-items' && request.method() === 'POST' &&
        request.headers()['x-mamage-unit-id'] === '9' && request.postDataJSON().photoIds.join(',') === String(targetId);
    }),
    readable.click(),
  ]);
  assert.equal(verified.ok(), true);
  await page.getByRole('alert').getByText('所选照片已无法在当前小组使用，请重新选图', { exact: true }).waitFor();
  assert.ok(await picker.isVisible(), 'a rejected photo can be retried in the same picker');
  assert.equal(await canvas.locator('img').first().getAttribute('src'), '/fixture/start.svg');
  assert.deepEqual(stationReads.at(-1), { unit: '9', ids: [targetId] });
  hidePhoto = false;
  await readable.click();
  await picker.waitFor({ state: 'hidden' });
  assert.equal(await canvas.locator('img').first().getAttribute('src'), `/fixture/group-9-${targetId}.svg`);
});

test('共享文件夹切组后重新读取，旧预览的在途请求和缓存不复用', { timeout: CASE_TIMEOUT }, async t => {
  const first = holdResponse(t, 'workspace 8 shared folder preview');
  const leaving = holdResponse(t, 'unmounted shared folder preview');
  const folderReads = [], previews = [];
  const page = await fixture(t, async (route, url) => {
    const unit = route.request().headers()['x-mamage-unit-id'];
    if (url.pathname === '/api/folder-shares/6') {
      folderReads.push(unit);
      return route.fulfill({ json: {
        share: { folderId: 'root', mode: 'read', originLabel: '来源小组', targetUnitId: Number(unit) },
        groups: [{ id: 'root', name: '共享文件夹' + unit, projectIds: [17, 18] }],
        albums: [{ id: 17, name: '同一相册', count: 2 }, { id: 18, name: '另一相册', count: 2 }],
      } });
    }
    if (!/\/api\/projects\/\d+\/previews$/.test(url.pathname)) return route.abort();
    previews.push({ path: url.pathname, unit });
    const reply = () => route.fulfill({ json: { list: [{ id: 1, thumbUrl: '/fixture/thumb-' + unit + '.svg' }] } });
    if (unit === '8' && url.pathname.includes('/17/')) return first.reply(() => reply().catch(() => {}));
    if (url.pathname.includes('/18/')) return leaving.reply(() => reply().catch(() => {}));
    return reply();
  }, '?sharedFolder=6');
  await page.evaluate(() => window.show('albums', 8));
  await page.getByRole('heading', { name: '共享文件夹8' }).waitFor();
  assert.deepEqual(previews, [], 'The visible cards do not read previews before intent');
  await page.getByRole('button', { name: '预览 同一相册 的照片' }).press('Enter');
  await first.waitForStart();
  const cancelled = page.waitForEvent('requestfailed', { predicate: req =>
    req.url().endsWith('/api/projects/17/previews') && req.headers()['x-mamage-unit-id'] === '8' });
  await page.evaluate(() => window.show('albums', 9));
  await page.getByRole('heading', { name: '共享文件夹9' }).waitFor();
  await cancelled;
  await page.getByRole('button', { name: '预览 同一相册 的照片' }).press('Enter');
  await page.locator('img[src="/fixture/thumb-9.svg"]').first().waitFor();
  await first.release();
  assert.equal(await page.locator('img[src="/fixture/thumb-8.svg"]').count(), 0);
  assert.deepEqual(folderReads, ['8', '9']);
  assert.deepEqual(previews.filter(row => row.path.includes('/17/')).map(row => row.unit), ['8', '9']);
  assert.deepEqual(await within(page.evaluate(async () => {
    window.bind(8);
    const old = await window.preview(19);
    const fromCache = window.preview(19).catch(error => error.message);
    window.bind(9);
    const fresh = await window.preview(19);
    return [old[0].thumbUrl, await fromCache, fresh[0].thumbUrl];
  }), 'scoped preview cache check'), ['/fixture/thumb-8.svg', 'PREVIEW_WORKSPACE_CHANGED', '/fixture/thumb-9.svg']);

  await page.getByRole('button', { name: '预览 另一相册 的照片' }).press('Enter');
  await leaving.waitForStart();
  const abandoned = page.waitForEvent('requestfailed', { predicate: req => req.url().endsWith('/api/projects/18/previews') });
  await page.evaluate(() => window.show('composer', 9));
  await abandoned;
  await leaving.release();
  assert.equal(await page.locator('.shared-folder-view').count(), 0);
  assert.deepEqual(previews.filter(row => row.path.includes('/18/')).map(row => row.unit), ['9']);
});


test('共享预览失败后收起并可单击重试，404 不查询旧照片接口', { timeout: CASE_TIMEOUT }, async t => {
  let previews = 0, legacyReads = 0;
  const page = await fixture(t, (route, url) => {
    if (url.pathname === '/api/folder-shares/6') return route.fulfill({ json: {
      share: { folderId: 'root', mode: 'read', originLabel: '来源小组', targetUnitId: 8 },
      groups: [{ id: 'root', name: '触屏共享夹具', projectIds: [17] }],
      albums: [{ id: 17, name: '触屏相册', count: 3, image: '/fixture/cover.svg' }],
    } });
    if (url.pathname === '/api/projects/17/previews') {
      if (++previews === 1) return route.fulfill({ status: 404, json: {} });
      return route.fulfill({ json: { list: [{ id: 1, thumbUrl: '/fixture/preview.svg' }] } });
    }
    if (url.pathname === '/api/photos') legacyReads++;
    return route.abort();
  }, '?sharedFolder=6', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await page.evaluate(() => window.show('albums', 8));
  await page.locator('img[src="/fixture/cover.svg"]').waitFor();
  const toggle = page.getByRole('button', { name: '预览 触屏相册 的照片' });
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(previews, 0);

  await Promise.all([page.waitForResponse(response => response.url().endsWith('/api/projects/17/previews') &&
    response.status() === 404), toggle.tap()]);
  const card = page.getByRole('article', { name: '触屏相册', exact: true });
  const previewControl = card.locator('button[aria-expanded]');
  await previewControl.and(page.locator('[aria-busy="false"]')).waitFor();
  assert.equal(await previewControl.getAttribute('aria-expanded'), 'false', '失败时预览恢复收起');
  assert.ok(await card.locator('img[src="/fixture/cover.svg"]').isVisible());
  assert.equal(previews, 1);
  await card.getByRole('button', { name: /预览失败，重试/ }).tap();
  await page.locator('img[src="/fixture/preview.svg"]').waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(previews, 2);
  assert.equal(legacyReads, 0);
});
