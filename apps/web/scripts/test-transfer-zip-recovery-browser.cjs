const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const zip = '/api/photos/zip-direct';
const pending = { id: 'legacy', status: 'packing', fileCount: 1, totalBytes: 120, processedBytes: 60 };
let bundle, browser;

before(async () => {
  const { build } = await import('vite');
  const input = path.join(root, 'src/transfer-zip-recovery-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'transfer-zip-recovery-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import { createAppRoot } from './createAppRoot';
          import TransferStation from './TransferStation';
          import { addMany, getAll, setStationUser } from './services/transferStore';
          import { bindTabWorkspace } from './services/sessionToken';
          import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
          import { getBatchVideoDownload } from './services/batchVideoDownload';
          import BatchVideoDownload from './BatchVideoDownload';
          import './ui/liquidGlassKit.css';
          import './global.css';
          setStationUser(7);
          const root = createAppRoot();
          const render = unitId => root.render(<><TransferStation workspaceId={unitId} />
            <BatchVideoDownload workspaceId={unitId} /></>);
          window.changeGroup = unitId => {
            bindTabWorkspace(workspaceHeaders(unitId));
            setStationUser(7, { organizationId: 1, unitId });
            render(unitId);
          };
          window.seed = addMany;
          window.selection = getAll;
          window.queue = getBatchVideoDownload;
          render();
        `;
      },
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const entry = output.find(asset => asset.isEntry);
  const styles = output.filter(asset => asset.fileName.endsWith('.css'))
    .map(asset => `<link rel="stylesheet" href="/${asset.fileName}">`).join('');
  bundle = {
    html: `<!doctype html><meta charset="utf-8">${styles}<div id="root"></div>
      <div class="mamage-toast-root"><div role="alert"></div><div role="status"></div></div>
      <script type="module" src="/${entry.fileName}"></script>`,
    assets: new Map(output.map(asset => ['/' + asset.fileName, asset])),
  };
  browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
});

after(async () => { await browser?.close(); });

async function fixture(t, { protocol = 'http', onList = () => ({ jobs: [] }), onSign, onRequest } = {}) {
  const origin = protocol + '://transfer-zip.fixture';
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  const calls = [], errors = [];
  let lists = 0;
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(7500);
  await page.addInitScript(() => {
    localStorage.setItem('mamage_jwt_token', 'offline-fixture');
    localStorage.setItem('photo-transfer-selection:7', JSON.stringify([{ id: 1, title: '旧照片', url: '/photo.jpg' }]));
    const clickAnchor = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (new URL(this.href).pathname === '/api/photos/zip') {
        // Chromium's native download can bypass page.route. Capture its handoff and download local bytes.
        window.nativeZipUrl = this.href;
        this.href = URL.createObjectURL(new Blob(['PK-fixture'], { type: 'application/zip' }));
      }
      return clickAnchor.call(this);
    };
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden });
    window.setFixtureHidden = value => {
      hidden = value;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  });
  await page.route('**/*', async route => {
    const request = route.request();
    const { origin: requestedOrigin, pathname, search } = new URL(request.url());
    if (requestedOrigin !== origin) return route.abort();
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: bundle.html });
    const asset = bundle.assets.get(pathname);
    if (asset) return route.fulfill({
      contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css',
      body: asset.code || asset.source,
    });
    calls.push(request.method() + ' ' + pathname + search);
    const unit = request.headers()['x-mamage-unit-id'];
    if (await onRequest?.(route, pathname, unit)) return;
    if (pathname === zip && request.method() === 'GET') {
      const { status, ...json } = await onList(++lists, unit);
      return route.fulfill({ status, json });
    }
    if (pathname === zip + '/legacy/cancel') return route.fulfill({ json: { cancelled: true } });
    if (pathname === zip + '/legacy') {
      await onSign?.(unit);
      return route.fulfill({ json: {
        ...pending, status: 'ready', downloadUrl: origin + '/legacy.zip?signature=fresh',
      } }).catch(() => {});
    }
    if (pathname === '/api/photos/video-downloads/summary') return route.fulfill({ json: {
      zipName: 'station.zip', items: [{ id: 1, name: '旧照片.jpg', size: 12 }], mediaCounts: { photos: 1, videos: 0 },
    } });
    if (pathname === '/api/photos/zip-ticket') return route.fulfill({ json: { ticket: 'fixture' } });
    if (pathname === '/legacy.zip' || pathname === '/api/photos/zip') return route.fulfill({
      contentType: 'application/zip',
      headers: { 'Content-Disposition': `attachment; filename="${pathname === '/legacy.zip' ? 'legacy.zip' : 'station.zip'}"` },
      body: 'PK-fixture',
    });
    return route.fulfill({ status: 501, json: { message: 'Unexpected fixture request' } });
  });
  await page.goto(origin);
  await page.getByRole('button', { name: '中转站', exact: true }).waitFor();
  return { page, calls, listCount: () => lists, tray: page.locator('.transfer-task-tray') };
}

for (const protocol of ['http', 'https']) {
  test(`${protocol} 中转站新照片包以原生票据下载`, async t => {
    const { page, calls, listCount } = await fixture(t, { protocol });
    assert.equal(await page.evaluate(() => window.isSecureContext), protocol === 'https');
    await page.getByRole('button', { name: '中转站', exact: true }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('menuitem', { name: '打包', exact: true }).click();
    const file = await download;
    assert.equal(file.suggestedFilename(), 'station.zip');
    assert.equal(await file.failure(), null);
    assert.equal(await page.evaluate(() => new URL(window.nativeZipUrl).pathname + new URL(window.nativeZipUrl).search),
      '/api/photos/zip?ticket=fixture');
    assert.deepEqual(calls.filter(call => !call.endsWith(zip)), [
      'POST /api/photos/video-downloads/summary',
      'POST /api/photos/zip-ticket',
    ]);
    assert.equal(calls.includes('POST ' + zip), false);
    assert.equal(listCount(), protocol === 'http' ? 1 : 0);
  });
}

test('HTTP 旧任务首次查询失败后自动重试，就绪后恢复联网不重复查询', async t => {
  const { page, tray, listCount } = await fixture(t, { onList: attempt => attempt === 1
    ? { status: 503, error: 'temporarily unavailable' }
    : { jobs: [{ ...pending, status: 'ready' }] },
  });
  await tray.getByRole('button', { name: '下载', exact: true }).waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForTimeout(1450);
  assert.equal(listCount(), 2);
});

test('HTTP 旧任务不在后台轮询，恢复可见后重试并用新签名下载', async t => {
  const { page, calls, listCount, tray } = await fixture(t, { onList: attempt => {
    if (attempt === 1) return { jobs: [pending] };
    if (attempt === 2) return { status: 503, error: 'temporarily unavailable' };
    return { jobs: [{ ...pending, status: 'ready', downloadUrl: '/legacy.zip?signature=expired' }] };
  } });
  await tray.getByText('正在准备压缩包', { exact: false }).waitFor();
  await page.evaluate(() => window.setFixtureHidden(true));
  await page.waitForTimeout(1450);
  assert.equal(listCount(), 1);
  const retrying = page.waitForResponse(response => new URL(response.url()).pathname === zip && response.status() === 503);
  await page.evaluate(() => window.setFixtureHidden(false));
  await retrying;
  assert.equal(await tray.getByText('正在准备压缩包', { exact: false }).isVisible(), true);
  const button = tray.getByRole('button', { name: '下载', exact: true });
  await button.waitFor();
  const download = page.waitForEvent('download');
  await button.click();
  const file = await download;
  assert.equal(file.suggestedFilename(), 'legacy.zip');
  assert.equal(await file.failure(), null);
  await tray.waitFor({ state: 'hidden' });
  await page.waitForTimeout(1450);
  assert.equal(listCount(), 3);
  assert.ok(calls.includes('GET ' + zip + '/legacy'));
  assert.ok(calls.includes('GET /legacy.zip?signature=fresh'));
  assert.equal(calls.some(call => call.includes('signature=expired')), false);
});

test('重复中断同一旧任务只提交一次，失败后可重试', async t => {
  const release = Promise.withResolvers();
  let attempts = 0;
  const { tray } = await fixture(t, {
    onList: () => ({ jobs: [pending] }),
    async onRequest(route, pathname) {
      if (pathname !== zip + '/legacy/cancel') return false;
      assert.equal(route.request().method(), 'POST');
      if (++attempts > 1) return false;
      await release.promise;
      await route.fulfill({ status: 503, json: { error: 'temporarily unavailable' } });
      return true;
    },
  });
  try {
    const cancel = tray.getByRole('button', { name: '中断', exact: true });
    await cancel.evaluate(element => { element.click(); element.click(); });
    const busy = tray.getByRole('button', { name: '中断中…', exact: true });
    await busy.waitFor();
    assert.equal(await busy.isDisabled(), true);
    release.resolve();
    await cancel.waitFor();
    assert.equal(attempts, 1);
    await cancel.click();
    await tray.waitFor({ state: 'hidden' });
    assert.equal(attempts, 2);
  } finally { release.resolve(); }
});

test('取消旧任务后，迟到的轮询响应不会恢复任务或继续轮询', async t => {
  let release, sawPoll;
  const blocked = new Promise(resolve => { release = resolve; });
  const polling = new Promise(resolve => { sawPoll = resolve; });
  const { page, tray, listCount } = await fixture(t, { onList: async attempt => {
    if (attempt > 1) { sawPoll(); await blocked; }
    return { jobs: [pending] };
  } });
  try {
    await tray.getByRole('button', { name: '中断', exact: true }).waitFor();
    await polling;
    await tray.getByRole('button', { name: '中断', exact: true }).click();
    await tray.waitFor({ state: 'hidden' });
    const stale = page.waitForResponse(response => new URL(response.url()).pathname === zip);
    release();
    await stale;
    await page.waitForTimeout(1450);
    assert.equal(await tray.count(), 0);
    assert.equal(listCount(), 2);
  } finally { release(); }
});

test('同一旧任务重复点击只签名一次，离开可取消，返回可重试', async t => {
  const sign = Promise.withResolvers();
  const signing = Promise.withResolvers();
  let signCount = 0;
  const { page, tray, calls } = await fixture(t, {
    onList: () => ({ jobs: [{ ...pending, status: 'ready' }] }),
    onSign: () => {
      if (++signCount !== 1) return undefined;
      signing.resolve();
      return sign.promise;
    },
  });
  try {
    const button = tray.getByRole('button', { name: '下载', exact: true });
    await button.evaluate(element => { element.click(); element.click(); });
    await signing.promise;
    const busy = tray.getByRole('button', { name: '准备中…', exact: true });
    await busy.waitFor();
    assert.equal(await busy.isDisabled(), true);
    const failed = page.waitForEvent('requestfailed', { predicate: req => req.url().endsWith(zip + '/legacy') });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await failed;
    await button.waitFor();
    sign.resolve();
    assert.equal(signCount, 1);
    const download = page.waitForEvent('download');
    await button.click();
    assert.equal(await (await download).failure(), null);
    assert.equal(signCount, 2);
    assert.equal(calls.filter(call => call === 'GET /legacy.zip?signature=fresh').length, 1);
  } finally { sign.resolve(); }
});

const photo = { id: 1, url: '/photo.jpg', title: '当前选择' };
const choose = async (page, action) => {
  await page.getByRole('button', { name: '中转站', exact: true }).click();
  await page.getByRole('menuitem', { name: action, exact: true }).click();
};

test('切小组后 ZIP 票据仍用发起组，目录与重试也沿用原组', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const requests = [];
  let denied = true;
  const { page } = await fixture(t, { protocol: 'https', async onRequest(route, pathname, unit) {
    requests.push([pathname, unit]);
    if (pathname.endsWith('/summary')) {
      started.resolve();
      await release.promise;
    }
    const manifest = { zipName: 'scope.zip', items: [{ id: 1, name: 'scope.mp4', size: 2 }] };
    if (pathname.endsWith('/summary') || pathname.endsWith('/manifest')) await route.fulfill({ json: manifest });
    else if (pathname.endsWith('/source')) {
      await route.fulfill(denied ? { status: 403, json: {} } : { json: { url: '/video.mp4', fallbackUrl: '/video.mp4' } });
    } else if (pathname === '/video.mp4') await route.fulfill({ contentType: 'video/mp4', body: 'OK' });
    else return false;
    return true;
  } });
  await page.evaluate(async photo => { window.changeGroup(8); await window.seed([photo]); }, photo);
  await choose(page, '打包');
  await started.promise;
  await page.evaluate(() => window.changeGroup(9));
  assert.equal(await page.getByRole('complementary', { name: '批量下载' }).count(), 0);
  const handedOff = page.waitForEvent('download');
  release.resolve();
  await handedOff;
  assert.deepEqual(requests.filter(([route]) => route.endsWith('/summary') || route.endsWith('/zip-ticket')), [
    ['/api/photos/video-downloads/summary', '8'], ['/api/photos/zip-ticket', '8'],
  ]);

  await page.evaluate(() => {
    window.changeGroup(8);
    window.showDirectoryPicker = () => new Promise(resolve => {
      window.finishPicking = () => resolve({
        getDirectoryHandle: async () => ({ getFileHandle: async (_name, options) => {
          if (!options?.create) throw new DOMException('missing', 'NotFoundError');
          return { createWritable: async () => ({ write: async () => {}, close: async () => {} }) };
        } }),
      });
    });
    window.directoryJob = window.queue(8).start([1]);
    window.changeGroup(9);
    window.finishPicking();
  });
  await page.evaluate(() => window.directoryJob);
  denied = false;
  await page.evaluate(async () => {
    window.changeGroup(8);
    const queue = window.queue(8);
    if (queue.getSnapshot().status !== 'partial') throw Error('expected retained directory retry');
    const retry = queue.retry();
    window.changeGroup(9);
    await retry;
    if (queue.getSnapshot().status !== 'done') throw Error('expected successful retry');
  });
  assert.deepEqual(requests.filter(([route]) => /\/(manifest|source)$/.test(route)), [
    ['/api/photos/video-downloads/manifest', '8'],
    ['/api/photos/video-downloads/source', '8'],
    ['/api/photos/video-downloads/source', '8'],
  ]);
});

test('清空确认、迟到的分享响应及剪贴板回退不会作用到新小组', async t => {
  const sharing = Promise.withResolvers(), release = Promise.withResolvers();
  const { page } = await fixture(t, { protocol: 'https', async onRequest(route, pathname, unit) {
    if (pathname !== '/api/share') return false;
    assert.equal(unit, '8');
    sharing.resolve();
    await release.promise;
    await route.fulfill({ json: { code: 'group-eight' } });
    return true;
  } });
  await page.evaluate(async photo => {
    window.changeGroup(9);
    await window.seed([{ ...photo, title: 'B' }]);
    window.changeGroup(8);
    await window.seed([{ ...photo, title: 'A' }]);
    window.clipboardFallbacks = 0;
    document.execCommand = () => { window.clipboardFallbacks++; return false; };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      write: () => new Promise((_, reject) => { window.rejectCopy = reject; }),
      writeText: async () => { window.clipboardFallbacks++; },
    } });
  }, photo);
  await choose(page, '清空');
  const confirm = page.getByRole('dialog', { name: '清空中转站？' });
  await confirm.waitFor();
  await page.evaluate(() => window.changeGroup(9));
  await confirm.getByRole('button', { name: '清空', exact: true }).click();
  await confirm.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.selection().map(row => row.title)), ['B']);

  await page.evaluate(() => window.changeGroup(8));
  await choose(page, '分享');
  await page.getByRole('menuitem', { name: '1小时', exact: true }).click();
  await sharing.promise;
  await page.evaluate(() => window.changeGroup(9));
  const shared = page.waitForResponse(response => new URL(response.url()).pathname === '/api/share');
  release.resolve();
  await shared;
  assert.equal(await page.getByRole('dialog', { name: '复制分享链接' }).count(), 0);

  await page.evaluate(() => window.changeGroup(8));
  await choose(page, '复制');
  await page.waitForFunction(() => window.rejectCopy);
  await page.evaluate(async () => {
    window.changeGroup(9);
    window.rejectCopy(new Error('clipboard unavailable'));
    await new Promise(resolve => requestAnimationFrame(resolve));
  });
  assert.equal(await page.evaluate(() => window.clipboardFallbacks), 0);
});

test('旧组签发迟到时不会下载，返回原组仍能恢复任务', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const groups = [], signingGroups = [];
  const { page, tray, calls } = await fixture(t, {
    onList: (_, unit) => {
      groups.push(unit);
      return { jobs: unit === '8' ? [{ ...pending, status: 'ready' }] : [] };
    },
    onSign: async unit => {
      signingGroups.push(unit);
      if (signingGroups.length === 1) { started.resolve(); await release.promise; }
    },
  });
  await page.evaluate(() => window.changeGroup(8));
  await tray.getByRole('button', { name: '下载', exact: true }).click();
  await started.promise;
  const bHistory = page.waitForRequest(request => new URL(request.url()).pathname === zip &&
    request.headers()['x-mamage-unit-id'] === '9');
  await page.evaluate(() => window.changeGroup(9));
  await bHistory;
  release.resolve();
  await tray.waitFor({ state: 'hidden' });
  const download = page.waitForEvent('download');
  await page.evaluate(() => window.changeGroup(8));
  await tray.getByRole('button', { name: '下载', exact: true }).click();
  await download;
  assert.deepEqual(signingGroups, ['8', '8']);
  assert.ok(groups.includes('9'));
  assert.equal(calls.filter(call => call === 'GET /legacy.zip?signature=fresh').length, 1);
});
