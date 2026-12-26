const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const origin = 'http://album-desktop.fixture';
const root = path.resolve(__dirname, '..');

async function buildFixture() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/album-desktop-workspace-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'album-desktop-workspace-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import { createAppRoot } from './createAppRoot';
          import AlbumDesktop from './AlbumDesktop';
          import './global.css';
          const app = createAppRoot();
          app.render(<AlbumDesktop currentUser={{ id: 7 }}
            workspaceInfo={{ activeUnitId: 2, units: [{ id: 2, name: '测试小组' }] }}
            folderStyle="classic" onOpen={() => {}} />);
        `;
      },
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const styles = output.filter(item => item.fileName.endsWith('.css'))
    .map(item => `<link rel="stylesheet" href="/${item.fileName}">`).join('');
  const entry = output.find(item => item.isEntry);
  const deferredPaths = new Map(['SharedFolderView.jsx', 'AlbumOrderDialogs.jsx'].map(name => {
    const chunk = output.find(item => item.isDynamicEntry && item.facadeModuleId?.endsWith('/' + name));
    assert.ok(chunk, name + ' must have its own on-demand entry');
    return ['/' + chunk.fileName, name];
  }));
  return {
    html: `<!doctype html><meta charset="utf-8">${styles}<div id="root"></div><script type="module" src="/${entry.fileName}"></script>`,
    files: new Map(output.map(item => ['/' + item.fileName, item])),
    deferredPaths,
  };
}

async function main() {
  const { html, files, deferredPaths } = await buildFixture();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    const group = (id, name, projectIds, extra) => ({ id, name, projectIds, kind: 'manual', canEdit: true, ...extra });
    const album = (id, name, extra) => ({ id, name, count: 0, year: '2026', ...extra });
    const share = { id: 6, folderId: 'received', albumName: 'Received Folder', originLabel: 'Source Team',
      albumCount: 1, photoCount: 0, mode: 'read' };
    const state = {
      albums: [album(10, 'Query Match'), album(11, 'Locked Match')],
      groups: [
        group('smart', 'Smart Folder', [], { kind: 'smart', rule: { year: '2026' } }),
        group('original', 'Original Folder', [10]),
        group('locked', 'Locked Folder', [11], { canEdit: false }),
        group('target', 'Target Folder', []),
      ],
      sharedAlbums: [album(20, 'Old Share', { isShared: true })], sharedFolders: [share],
      sharingStatuses: { albums: {}, folders: {} },
      scope: { userId: 7, organizationId: 1, unitId: 2 },
      preferences: { pins: [], recentItems: [], colors: {} },
      canOrganize: true, workspaceRevision: 1, userRevision: 1,
    };
    const writes = [];
    let desktopReads = 0;
    let sharedReads = 0, sharedAccess = true;
    const deferredRequests = [];
    const sharedBundle = Promise.withResolvers();
    const orderBundle = Promise.withResolvers();
    await page.route('**/*', async route => {
      const { origin: requestedOrigin, pathname } = new URL(route.request().url());
      if (requestedOrigin !== origin) return route.abort();
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      const file = files.get(pathname);
      const deferred = deferredPaths.get(pathname);
      if (deferred) {
        deferredRequests.push(deferred);
        await (deferred === 'SharedFolderView.jsx' ? sharedBundle.promise : orderBundle.promise);
      }
      if (file) return route.fulfill({
        contentType: file.type === 'chunk' ? 'application/javascript' : 'text/css',
        body: file.code || file.source,
      });
      if (pathname === '/api/album-desktop') {
        desktopReads++;
        return route.fulfill({ json: state });
      }
      if (pathname === '/api/folder-shares/6') {
        sharedReads++;
        return sharedAccess ? route.fulfill({ json: {
          share, groups: [group('received', share.albumName, [60])], albums: [album(60, 'Received Photo Album')],
        } }) : route.fulfill({ status: 404, json: { message: 'Not found' } });
      }
      if (pathname === '/api/album-desktop/state' && route.request().method() === 'PUT') {
        const body = route.request().postDataJSON();
        writes.push(body);
        if (body.groups) { state.groups = body.groups; state.workspaceRevision++; }
        return route.fulfill({ json: { workspaceRevision: state.workspaceRevision, userRevision: state.userRevision } });
      }
      return route.fulfill({ json: [] });
    });

    await page.goto(origin + '/?folder=smart');
    const smart = page.getByRole('region', { name: 'Smart Folder内容' });
    const openMove = async name => {
      await smart.getByRole('button', { name: '文件操作 ' + name, exact: true }).click();
      await page.getByRole('menuitem', { name: '移动到…', exact: true }).click();
      return page.getByRole('dialog', { name: '移动相册到…' });
    };
    const picker = await openMove('Query Match');
    await picker.getByRole('button', { name: /Target Folder/ }).click();
    await picker.getByRole('button', { name: '移动', exact: true }).click();
    await picker.waitFor({ state: 'hidden' });
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].groups.map(({ id, projectIds }) => [id, projectIds]),
      [['smart', []], ['original', []], ['locked', [11]], ['target', [10]]]);

    const lockedPicker = await openMove('Locked Match');
    assert.equal(await lockedPicker.getByRole('button', { name: /Target Folder/ }).isDisabled(), true);
    await lockedPicker.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal(writes.length, 1);

    await page.goto(origin + '/?folder=all&view=shared');
    const received = page.getByRole('tabpanel', { name: /分享给我的/ });
    await received.getByText('Old Share', { exact: true }).waitFor();
    const openSharedFolder = received.getByRole('button', { name: '打开文件夹 Received Folder', exact: true });
    await openSharedFolder.waitFor();
    assert.deepEqual(deferredRequests, [], 'Desktop and received shares render before requesting either feature');
    assert.equal(sharedReads, 0);
    const requestingSharedBundle = page.waitForRequest(request => deferredPaths.get(new URL(request.url()).pathname) === 'SharedFolderView.jsx');
    const sharedResponse = page.waitForResponse(response => response.url() === origin + '/api/folder-shares/6');
    await openSharedFolder.press('Enter');
    await requestingSharedBundle;
    assert.equal((await sharedResponse).status(), 200, 'The API responds while the detail bundle is held');
    await page.getByRole('status').getByText('正在加载共享文件夹…').waitFor();
    sharedBundle.resolve();
    const sharedFolder = page.getByRole('region', { name: '共享文件夹内容' });
    await sharedFolder.getByText('Received Photo Album', { exact: true }).waitFor();
    assert.equal(sharedReads, 1);
    await sharedFolder.getByRole('button', { name: '返回', exact: true }).click();
    await openSharedFolder.waitFor();
    const readsBeforeRefresh = desktopReads;
    state.sharedAlbums = [
      album(21, 'New Share', { isShared: true }),
      album(22, 'Folder Only Share', { isShared: true, viaFolderOnly: true }),
    ];
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await received.getByText('New Share', { exact: true }).waitFor();
    assert.equal(await received.getByText('Old Share', { exact: true }).count(), 0);
    assert.equal(await received.getByText('Folder Only Share', { exact: true }).count(), 0);
    assert.equal(desktopReads, readsBeforeRefresh + 1);

    const revoked = album(31, 'Revoked placed album', { isShared: true });
    const retained = album(32, 'Retained folder share', { isShared: true, viaFolderOnly: true });
    state.albums.push(revoked, retained);
    state.sharedAlbums.push(revoked, retained);
    const target = state.groups.find(item => item.id === 'target');
    target.projectIds.push(revoked.id, retained.id);
    await page.goto(origin + '/?folder=target');
    const folder = page.getByRole('region', { name: 'Target Folder内容' });
    const revokedCard = folder.getByText(revoked.name, { exact: true });
    await revokedCard.waitFor();
    const writesBeforeRevocation = writes.length;
    state.albums = state.albums.filter(item => item.id !== revoked.id);
    state.sharedAlbums = state.sharedAlbums.filter(item => item.id !== revoked.id);
    target.projectIds = target.projectIds.filter(id => id !== revoked.id);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await revokedCard.waitFor({ state: 'detached' });
    assert.ok(await folder.getByText(retained.name, { exact: true }).isVisible());
    assert.ok(await folder.getByText('Query Match', { exact: true }).isVisible());

    await folder.getByRole('button', { name: '文件操作 Query Match', exact: true }).click();
    await page.getByRole('menuitem', { name: '移动到…', exact: true }).click();
    const move = page.getByRole('dialog', { name: '移动相册到…' });
    await move.getByRole('button', { name: /Original Folder/ }).click();
    await move.getByRole('button', { name: '移动', exact: true }).click();
    await move.waitFor({ state: 'hidden' });
    assert.equal(writes.length, writesBeforeRevocation + 1, 'Only the explicit move saves the desktop');
    assert.deepEqual(writes.at(-1).groups.find(item => item.id === 'target').projectIds, [retained.id]);
    state.albums.push(revoked);
    state.sharedAlbums.push(revoked);
    state.groups.find(item => item.id === 'target').projectIds.push(revoked.id);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await revokedCard.waitFor();
    state.preferences.pins = ['group:original'];
    state.canDeleteFolders = true;
    await page.goto(origin + '/');
    const managePins = page.getByRole('button', { name: '管理我的置顶', exact: true });
    await managePins.waitFor();
    const requestingOrderBundle = page.waitForRequest(request => deferredPaths.get(new URL(request.url()).pathname) === 'AlbumOrderDialogs.jsx');
    await managePins.press('Enter');
    await requestingOrderBundle;
    const pinsDialog = page.getByRole('dialog', { name: '我的置顶' });
    await pinsDialog.getByRole('status').getByText('正在加载管理工具…').waitFor();
    await page.keyboard.press('Escape');
    await pinsDialog.waitFor({ state: 'hidden' });
    assert.equal(await managePins.evaluate(button => button === document.activeElement), true);
    await managePins.press('Enter');
    orderBundle.resolve();
    await pinsDialog.getByRole('checkbox', { name: /Query Match/ }).waitFor();
    await page.keyboard.press('Escape');
    await pinsDialog.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '调整本层文件夹顺序' }).press('Enter');
    const orderDialog = page.getByRole('dialog', { name: '调整文件夹顺序' });
    await orderDialog.getByRole('button', { name: '向后移动 Original Folder' }).waitFor();
    assert.equal(deferredRequests.filter(name => name === 'AlbumOrderDialogs.jsx').length, 1);
    await page.keyboard.press('Escape');
    await orderDialog.waitFor({ state: 'hidden' });

    sharedAccess = false;
    const desktopReadsBeforeDeepLink = desktopReads;
    await page.goto(origin + '/?sharedFolder=6');
    await page.getByRole('alert').getByText('共享已失效，或你没有访问权限').waitFor();
    assert.equal(desktopReads, desktopReadsBeforeDeepLink, 'Opening a shared link does not reload the desktop catalog');
    assert.equal(await sharedFolder.count(), 0);
    console.log('PASS: classic folder moves, read-only membership and placed album revocation after refresh');
    console.log('PASS: shared list stays eager, detail code and authorized data load in parallel, lazy modal preserves keyboard interaction');
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
