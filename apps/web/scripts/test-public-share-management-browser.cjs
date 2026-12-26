const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://public-share-management.fixture';
let browser, assets, entries, styles;

before(async () => {
  const { build } = await import('vite');
  const manage = path.join(root, 'src/public-share-management-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'public-share-management-fixture',
      resolveId(id) { if (id === manage) return id; },
      load(id) {
        if (id !== manage) return;
        return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import WorkspacePanel from './WorkspacePanel';
          import './global.css';
          const workspaceInfo = { activeUnitId: 1, units: [{ id: 1, name: '夹具部门', role: 'manager' }] };
          createRoot(document.getElementById('root')).render(
            <WorkspacePanel visible workspaceInfo={workspaceInfo} onClose={() => {}} />
          );
        `;
      },
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: {
      input: { manage, public: path.join(root, 'src/publicShareEntry.jsx') },
    } },
  });
  entries = Object.fromEntries(output.filter(asset => asset.isEntry).map(asset => [asset.name, asset.fileName]));
  assets = new Map(output.map(asset => ['/' + asset.fileName, asset]));
  styles = output.filter(asset => asset.fileName.endsWith('.css'))
    .map(asset => '<link rel="stylesheet" href="/' + asset.fileName + '">').join('');
  browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
});

after(async () => { await browser?.close(); });

async function fixture(t, endpoint) {
  const page = await browser.newPage({ serviceWorkers: 'block', reducedMotion: 'reduce' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const entry = url.pathname === '/manage' ? 'manage' : url.pathname.startsWith('/share/') ? 'public' : null;
    if (entry) return route.fulfill({ contentType: 'text/html',
      body: '<!doctype html><meta charset="utf-8">' + styles + '<div id="root"></div><script type="module" src="/' + entries[entry] + '"></script>',
    });
    const asset = assets.get(url.pathname);
    if (asset) return route.fulfill({ contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css', body: asset.code || asset.source });
    if (url.pathname === '/thumb.svg') return route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
    });
    return endpoint(route, url.pathname);
  });
  return page;
}

const button = (page, name) => page.getByRole('button', { name, exact: true });

test('审批刷新保留下一批勾选，撤销成功移除待确认操作', async t => {
  const request = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = { id: 1, title: '第一张夹具', thumbUrl: '/thumb.svg' };
  const second = { id: 2, title: '第二张夹具', thumbUrl: '/thumb.svg' };
  let approved = false, revoked = false;
  const page = await fixture(t, async (route, url) => {
    if (url === '/api/share/mine') return route.fulfill({ json: revoked ? [] : [
      { code: 'audit', title: '待确认链接', syncMode: 'approval', pendingCount: approved ? 1 : 2 },
    ] });
    if (url === '/api/share/audit/pending') return route.fulfill({ json: { photos: approved ? [second] : [first, second] } });
    if (url === '/api/share/audit/approve') {
      request.resolve(route.request().postDataJSON());
      await release.promise;
      approved = true;
      return route.fulfill({ json: { approved: 1 } });
    }
    if (url === '/api/share/audit/revoke') {
      revoked = true;
      return route.fulfill({ json: { success: true } });
    }
    return route.fulfill({ json: [] });
  });
  try {
    await page.goto(origin + '/manage');
    await page.getByText('公开分享', { exact: true }).click();
    await button(page, '确认照片').click();
    const checkbox = photo => page.locator('label.workspace-pending-photo').filter({ hasText: photo.title }).getByRole('checkbox');
    await checkbox(first).press('Space');
    const submit = button(page, '确认选中照片');
    await submit.click();
    assert.deepEqual(await request.promise, { photoIds: [1] });
    await checkbox(second).press('Space');
    assert.equal(await checkbox(second).isChecked(), true);
    release.resolve();
    await checkbox(first).waitFor({ state: 'detached' });
    await page.waitForFunction(() => [...document.querySelectorAll('button')]
      .some(control => control.textContent.trim() === '确认选中照片' && !control.disabled));
    assert.equal(await checkbox(second).isChecked(), true);
    await button(page, '撤销').click();
    await button(page, '撤销分享').click();
    await page.getByText('待确认链接', { exact: true }).waitFor({ state: 'detached' });
    assert.equal(await submit.count(), 0);
    assert.equal(await checkbox(second).count(), 0);
  } finally { release.resolve(); }
});

test('轮询在途时页面回到前台复用请求，完成后可继续刷新', async t => {
  const polled = Promise.withResolvers();
  const release = Promise.withResolvers();
  let count = 0;
  const page = await fixture(t, async (route, url) => {
    if (url !== '/api/share/audit') return route.abort();
    const current = ++count;
    if (current === 2) { polled.resolve(); await release.promise; }
    return route.fulfill({ json: { code: 'audit', shareType: 'folder', folder: {
      public: true, share: { folderId: 'root', mode: 'read' },
      groups: [{ id: 'root', name: '夹具目录', projectIds: [76] }],
      albums: [{ id: 76, name: '夹具相册 ' + current, count: 0, groups: ['root'] }],
    } } }).catch(() => {});
  });
  const foreground = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  try {
    await page.clock.install();
    await page.goto(origin + '/share/audit');
    await button(page, '进入相册 夹具相册 1').waitFor();
    await page.clock.fastForward(30001);
    await polled.promise;
    await foreground();
    release.resolve();
    await button(page, '进入相册 夹具相册 2').waitFor();
    assert.equal(count, 2);
    await foreground();
    await button(page, '进入相册 夹具相册 3').waitFor();
    assert.equal(count, 3);
  } finally { release.resolve(); }
});
