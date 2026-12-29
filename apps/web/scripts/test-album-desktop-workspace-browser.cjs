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
          import { bindTabWorkspace } from './services/sessionToken';
          import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
          import AlbumDesktop from './AlbumDesktopRoute';
          import './global.css';

          function Fixture() {
            const [unitId, setUnitId] = React.useState(2);
            const [organizationId, setOrganizationId] = React.useState(1);
            const [searchRequest, setSearchRequest] = React.useState(null);
            React.useLayoutEffect(() => {
              window.switchTestUnit = setUnitId;
              window.switchTestOrganization = setOrganizationId;
              window.submitTestSearch = q => setSearchRequest({ folderId: 'all', q });
              window.desktopAtUnitSwitch = document.getElementById('root').textContent;
              return bindTabWorkspace(workspaceHeaders(unitId));
            }, [unitId, organizationId]);
            return <AlbumDesktop currentUser={{ id: 7, organization_id: organizationId }} searchRequest={searchRequest}
              sort={new URLSearchParams(location.search).get('defaultDateSort') === 'event' ? { key: 'eventDate', order: 'desc' } : undefined}
              workspaceInfo={{ activeUnitId: unitId, units: [{ id: 2, name: '测试小组' }, { id: 3, name: '另一小组' }] }}
              folderStyle={new URLSearchParams(location.search).get('style') || 'classic'} onOpen={() => {}} />;
          }

          createAppRoot().render(<Fixture />);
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

    await page.getByRole('button', { name: '文件操作 Locked Match', exact: true }).click();
    await page.getByRole('menuitem', { name: '打开相册', exact: true }).waitFor();
    assert.equal(await page.getByRole('menuitem', { name: '移动到…', exact: true }).count(), 0);
    await page.keyboard.press('Escape');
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

    // Reopen with the tools already loaded. Dispatch before a Playwright round trip
    // can give a passive keydown listener time to attach.
    await page.evaluate(() => {
      const observer = new MutationObserver(() => {
        const dialog = document.querySelector('.acp-order-modal[role="dialog"]');
        if (!dialog) return;
        observer.disconnect();
        const target = document.activeElement;
        const focused = dialog.contains(target);
        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        target.dispatchEvent(escape);
        window.firstOrderEscape = { focused, handled: escape.defaultPrevented };
      });
      observer.observe(document.body, { childList: true });
    });
    const orderButton = page.getByRole('button', { name: '调整本层文件夹顺序' });
    await orderButton.press('Enter');
    const firstEscape = await page.waitForFunction(() => window.firstOrderEscape);
    assert.deepEqual(await firstEscape.jsonValue(), { focused: true, handled: true });
    await orderDialog.waitFor({ state: 'detached' });
    assert.ok(await orderButton.evaluate(button => button === document.activeElement));

    sharedAccess = false;
    const desktopReadsBeforeDeepLink = desktopReads;
    await page.goto(origin + '/?sharedFolder=6');
    await page.getByRole('alert').getByText('共享已失效，或你没有访问权限').waitFor();
    assert.equal(desktopReads, desktopReadsBeforeDeepLink, 'Opening a shared link does not reload the desktop catalog');
    assert.equal(await sharedFolder.count(), 0);
    await checkUnfiledCount(browser, { html, files });
    await checkDesktopScope(browser, { html, files });
    await checkCatalogSort(browser, { html, files });
    for (const style of ['classic', 'glass']) await checkFolderMemberships(browser, { html, files }, style);
    console.log('PASS: folder permissions, delayed saves, cancellation and undo in both views');
    console.log('PASS: shared list stays eager, detail code and authorized data load in parallel, lazy modal preserves keyboard interaction');
  } finally {
    await browser.close();
  }
}

function desktopSnapshot(unitId, albums = [], groups = []) {
  return { albums, groups, sharedAlbums: [], sharedFolders: [], scope: { userId: 7, organizationId: 1, unitId },
    preferences: { pins: [], recentItems: [], colors: {} }, canOrganize: true, workspaceRevision: 1, userRevision: 1 };
}

async function withDesktopFixture(browser, { html, files }, getDesktop, check) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(5000);
  await page.route('**/*', async route => {
    const { origin: requestOrigin, pathname } = new URL(route.request().url());
    if (requestOrigin !== origin) return route.abort();
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    const file = files.get(pathname);
    if (file) return route.fulfill({ contentType: file.type === 'chunk' ? 'application/javascript' : 'text/css',
      body: file.code || file.source });
    if (pathname === '/api/album-desktop') return route.fulfill(await getDesktop(route.request()));
    return route.abort();
  });
  try { await check(page); } finally { await page.close(); }
}

async function checkUnfiledCount(browser, fixture) {
  const filed = { id: 10, name: 'Filed Album', count: 0 };
  const unfiled = { id: 11, name: 'Unfiled Album', count: 0 };
  const group = { id: 'folder', name: 'Fixture Folder', kind: 'manual', canEdit: true, projectIds: [10] };
  let albums = [filed, unfiled];
  await withDesktopFixture(browser, fixture, () => ({ json: desktopSnapshot(2, albums, [group]) }), async page => {
    const url = origin + '/?folder=all&view=unfiled&style=glass';
    const heading = page.getByRole('heading', { level: 1 });
    await page.goto(url);
    await page.getByText(unfiled.name, { exact: true }).waitFor();
    assert.match(await heading.textContent(), /^未归类1 个相册$/);
    assert.equal(await page.getByText(filed.name, { exact: true }).count(), 0);
    await page.getByRole('button', { name: '选择', exact: true }).click();
    await page.getByLabel('选择相册 ' + unfiled.name, { exact: true }).check();
    assert.match(await heading.textContent(), /^未归类1 个相册$/);
    albums = [filed];
    await page.reload();
    await page.getByText('这里还没有相册', { exact: true }).waitFor();
    assert.match(await heading.textContent(), /^未归类0 个相册$/);
    console.log('PASS: unfiled heading counts visible albums and shows zero for an empty view');
  });
}

async function checkDesktopScope(browser, fixture) {
  const albumA = { id: 20, name: 'Unit A Album', count: 0 };
  const albumB = { id: 30, name: 'Unit B Album', count: 0 };
  const pending = [];
  const reads = [];
  const deferDesktop = () => {
    const request = Promise.withResolvers();
    const response = Promise.withResolvers();
    pending.push({ request, response });
    return { requested: request.promise, respond: response.resolve };
  };
  const getDesktop = request => {
    const unitId = Number(request.headers()['x-mamage-unit-id']);
    reads.push(unitId);
    const next = pending.shift();
    assert.ok(next, 'unexpected desktop reload');
    next.request.resolve(unitId);
    return next.response.promise;
  };
  await withDesktopFixture(browser, fixture, getDesktop, async page => {
    await page.addInitScript(() => {
      localStorage.setItem('mamage_jwt_token', 'fixture-token');
      // Model a transport that delivers late responses despite cancellation.
      const fetch = window.fetch;
      window.abortedCatalogs = [];
      window.fetch = (url, options) => {
        if (new URL(url, location.href).pathname !== '/api/album-desktop') return fetch(url, options);
        const { signal, ...rest } = options;
        signal.addEventListener('abort', () => window.abortedCatalogs.push(rest.headers['x-mamage-unit-id']));
        return fetch(url, rest);
      };
    });
    const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const waitForResponse = status => page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/album-desktop' && response.status() === status);
    const settleResponse = async (request, response) => {
      const done = waitForResponse(response.status || 200);
      request.respond(response);
      await (await done).finished();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    const first = deferDesktop();
    await page.goto(origin + '/?view=unfiled&style=glass');
    assert.equal(await first.requested, 2);
    first.respond({ json: desktopSnapshot(2, [albumA]) });
    await page.getByText(albumA.name, { exact: true }).waitFor();
    const staleA = deferDesktop();
    await refresh();
    assert.equal(await staleA.requested, 2);

    const next = deferDesktop();
    await page.evaluate(() => window.switchTestUnit(3));
    assert.equal(await next.requested, 3);
    assert.ok(!(await page.evaluate(() => window.desktopAtUnitSwitch)).includes(albumA.name),
      'the first commit for the next workspace cannot contain the old album');
    await page.getByText('正在加载小组空间…', { exact: true }).waitFor();
    next.respond({ json: desktopSnapshot(3, [albumB]) });
    const cardB = page.getByText(albumB.name, { exact: true });
    await cardB.waitFor();
    assert.deepEqual(await page.evaluate(() => window.abortedCatalogs), ['2']);
    await settleResponse(staleA, { json: desktopSnapshot(2, [albumA]) });
    assert.equal(await cardB.count(), 1);
    assert.equal(await page.getByText(albumA.name, { exact: true }).count(), 0);

    const directory = page.getByRole('navigation', { name: '相册目录' });
    await directory.getByRole('button', { name: '小组空间', exact: true }).click();
    await page.getByRole('heading', { level: 1, name: /小组空间/ }).waitFor();
    await directory.getByRole('button', { name: /^未归类/ }).click();
    await page.getByRole('heading', { level: 1, name: /未归类/ }).waitFor();
    assert.deepEqual(reads, [2, 2, 3], 'browsing the workspace reuses the desktop snapshot');
    await page.getByRole('button', { name: '选择', exact: true }).click();
    const selection = page.getByLabel('选择相册 ' + albumB.name, { exact: true });
    await selection.check();

    const transient = deferDesktop();
    await refresh();
    assert.equal(await transient.requested, 3);
    await settleResponse(transient, { status: 500, json: { message: '测试服务暂不可用' } });
    assert.equal(await cardB.count(), 1, 'a transient failure preserves the confirmed workspace');
    assert.equal(await selection.isChecked(), true, 'a transient failure preserves album selection');

    const staleB = deferDesktop();
    await refresh();
    assert.equal(await staleB.requested, 3);
    const revoked = deferDesktop();
    await refresh();
    assert.equal(await revoked.requested, 3);
    revoked.respond({ status: 403, json: { message: '测试工作区权限已撤销' } });
    const alert = page.getByRole('alert');
    await alert.getByText('测试工作区权限已撤销').waitFor();
    assert.deepEqual(await page.evaluate(() => window.abortedCatalogs), ['2', '3']);
    await settleResponse(staleB, { json: desktopSnapshot(3, [albumB]) });
    assert.equal(await cardB.count(), 0, 'a delayed success cannot restore revoked data');
    assert.equal(await selection.count(), 0);
    assert.equal(await alert.count(), 1);

    const retry = deferDesktop();
    await alert.getByRole('button', { name: '重新加载' }).click();
    assert.equal(await retry.requested, 3);
    retry.respond({ json: desktopSnapshot(2, [albumA]) });
    await alert.waitFor();
    assert.equal(await page.getByText(albumA.name, { exact: true }).count(), 0, 'reject a response scoped to the wrong unit');
    console.log('PASS: workspace switching, late responses, revocation and scoped retry');
  });
}

async function checkCatalogSort(browser, fixture) {
  const album = (id, name, createdAt, eventDate, extra) => ({
    id, name, createdAt, eventDate, count: 0, updatedAt: '2026-01-01', ...extra,
  });
  const todayYear = String(new Date().getFullYear());
  const previousYear = String(Number(todayYear) - 1);
  const sameDate = album(1, '研学甲', '2026-05-01', '2025-03-04', { year: todayYear });
  const tied = album(2, '研学乙', '2026-02-01', '2025-03-04', { year: todayYear });
  const missing = album(3, '研学待定', '2026-03-01', null, { year: todayYear });
  const invalid = album(4, '研学日期无效', '2026-04-01', 'invalid', { year: previousYear });
  const filed = album(5, '研学已归档', '2026-01-01', '2023-01-01', { year: todayYear });
  const placedShare = album(6, '研学已放置共享', '2026-06-01', '2024-07-03', { isShared: true, year: todayYear });
  const incomingShare = album(7, '研学未放置共享', '2026-06-01', '2023-02-02', { isShared: true, year: todayYear });
  const group = { id: 'filed', name: '归档目录', kind: 'manual', projectIds: [5] };
  let state = desktopSnapshot(2, [sameDate, tied, missing, invalid, filed, placedShare, incomingShare], [group]);
  state.sharedAlbums = [placedShare, incomingShare];
  state.preferences.sharedRootAlbums = [6];
  let reads = 0;
  await withDesktopFixture(browser, fixture, () => {
    reads++;
    return { json: state };
  }, async page => {
    await page.addInitScript(() => localStorage.setItem('mamage_jwt_token', 'fixture-token'));
    await page.route('**/api/photos/search**', route => route.fulfill({
      json: { list: [], total: 0, hasMore: false, search: { scope: { type: 'workspace' } } },
    }));
    const cards = page.locator('.acp-main .desktop-album');
    const resources = page.getByRole('region', { name: '匹配的相册与文件夹' });
    const expectCards = ids => page.waitForFunction(expected =>
      JSON.stringify([...document.querySelectorAll('.acp-main .desktop-album')].map(node => Number(node.dataset.albumId))) ===
      JSON.stringify(expected), ids);
    const expectResources = names => page.waitForFunction(expected =>
      JSON.stringify([...document.querySelectorAll('.acp-resource-results button strong')].map(node => node.textContent)) ===
      JSON.stringify(expected), names);
    const sortBy = async name => {
      await page.getByRole('combobox', { name: '按活动日期排序', exact: true }).click();
      await page.getByRole('option', { name, exact: true }).click();
    };
    const search = async q => {
      await page.evaluate(q => window.submitTestSearch(q), q);
      await page.waitForURL(url => (url.searchParams.get('q') || '') === q);
    };
    await page.goto(origin + '/?view=unfiled&style=glass&defaultDateSort=event');
    // Default date sort uses creation time for missing values and epoch for invalid values.
    await expectCards([3, 1, 2, 6, 4]);
    await sortBy('活动日期 · 旧到新');
    await expectCards([6, 1, 2, 3, 4]);
    await sortBy('活动日期 · 新到旧');
    await expectCards([1, 2, 6, 3, 4]);
    await search('去年 研学');
    await expectResources([invalid.name]);
    await search('今年 研学');
    await expectResources([sameDate.name, tied.name, placedShare.name, missing.name]);
    assert.equal(reads, 1);

    // Refresh within the same scope: one date changes and only one share is revoked.
    state = { ...state, albums: [{ ...sameDate, eventDate: '2022-02-01', updatedAt: '2026-06-01' },
      tied, missing, invalid, filed, placedShare, incomingShare], sharedAlbums: [incomingShare] };
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expectResources([tied.name, sameDate.name, missing.name]);
    await search('');
    await expectCards([2, 1, 3, 4]);
    assert.equal(await resources.count(), 0);
    assert.equal(await cards.count(), 4);
    assert.equal(reads, 2);

    // Keep the same unit and reused album ID to check the organization boundary.
    const next = album(1, '另一组织相册', '2026-01-01', '2025-01-01');
    state = { ...desktopSnapshot(2, [next]), scope: { ...state.scope, organizationId: 9 } };
    await page.evaluate(() => window.switchTestOrganization(9));
    assert.doesNotMatch(await page.evaluate(() => window.desktopAtUnitSwitch), /研学/);
    await page.getByRole('article', { name: next.name, exact: true }).waitFor();
    assert.equal(reads, 3);
    assert.equal(await page.getByText(sameDate.name, { exact: true }).count(), 0);
  });
  console.log('PASS: album ordering, year and unfiled filters, search clearing, date refresh, shared revocation and organization isolation');
}

async function checkFolderMemberships(browser, { html, files }, style) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(5000);
  const errors = [], writes = [];
  page.on('pageerror', error => errors.push(error.message));
  const album = { id: 6, name: 'Fixture Album', count: 10, canEdit: false };
  const state = {
    albums: [album], sharedAlbums: [], sharedFolders: [],
    groups: [
      { id: 'own', name: 'Own Folder', kind: 'manual', canEdit: true, createdBy: 7, projectIds: [6] },
      { id: 'locked', name: 'Peer Folder', kind: 'manual', canEdit: false, createdBy: 8, projectIds: [6] },
      { id: 'target', name: 'Own Target', kind: 'manual', canEdit: true, createdBy: 7, projectIds: [] },
    ],
    scope: { userId: 7, organizationId: 1, unitId: 2 }, preferences: { pins: [], recentItems: [], colors: {} },
    canOrganize: true, canDeleteFolders: false, workspaceRevision: 1, userRevision: 1,
  };
  let pending;
  await page.route('**/*', async route => {
    const request = route.request();
    const { origin: requestOrigin, pathname } = new URL(request.url());
    if (requestOrigin !== origin) return route.abort();
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    const file = files.get(pathname);
    if (file) return route.fulfill({ contentType: file.type === 'chunk' ? 'application/javascript' : 'text/css',
      body: file.code || file.source });
    if (pathname === '/api/album-desktop') return route.fulfill({ json: state });
    if (pathname !== '/api/album-desktop/state' || request.method() !== 'PUT') return route.fulfill({ json: [] });
    const body = request.postDataJSON();
    if (!body.groups) return route.fulfill({ json: { userRevision: ++state.userRevision } });
    writes.push(body.groups.map(group => group.projectIds));
    assert.ok(pending, 'unexpected folder write');
    const { reply } = pending;
    const status = await reply.promise;
    if (status !== 200) return route.fulfill({ status, json: { message: status === 409 ? '保存冲突' : '没有修改权限' } });
    assert.equal(body.workspaceRevision, state.workspaceRevision);
    state.groups = body.groups;
    return route.fulfill({ json: { workspaceRevision: ++state.workspaceRevision, userRevision: state.userRevision } });
  });
  const folder = id => page.goto(origin + '/?folder=' + id + '&style=' + style);
  const classic = style === 'classic';
  const entry = () => page.locator(classic ? '.acp-column-row [data-entry-id="6"]' :
    '.acp-folder-albums .desktop-album[data-album-id="6"]');
  const menu = () => page.getByRole('button', { name: (classic ? '文件操作 ' : '更多操作 ') + album.name, exact: true }).click();
  const moveItem = page.getByRole('menuitem', { name: '移动到…', exact: true });
  const dialog = page.getByRole('dialog', { name: '移出文件夹' });
  const confirm = dialog.getByRole('button', { name: '确认移出', exact: true });
  const toast = page.locator('.acp-toast');
  const expectWrite = () => (pending = { reply: Promise.withResolvers(),
    requested: page.waitForRequest(request => request.method() === 'PUT' &&
      new URL(request.url()).pathname === '/api/album-desktop/state' && request.postDataJSON().groups) });
  const beginRemoval = async () => {
    await page.getByRole('button', { name: '选择', exact: true }).click();
    await page.getByLabel('选择相册 ' + album.name, { exact: true }).click();
    await page.getByRole('button', { name: '移出文件夹', exact: true }).click();
  };
  try {
    await folder('locked');
    await entry().waitFor();
    await menu();
    await page.getByRole('menu').waitFor();
    assert.equal(await moveItem.count(), 0, style + ': viewing a peer folder grants no move target');
    await page.keyboard.press('Escape');

    await folder('own');
    await menu();
    await moveItem.click();
    const picker = page.getByRole('dialog', { name: '移动相册到…' });
    assert.equal(await picker.getByRole('button', { name: /Own Target/ }).isEnabled(), true);
    assert.equal(await picker.getByRole('button', { name: /Peer Folder/ }).isDisabled(), true);
    assert.equal(await picker.getByRole('button', { name: '小组空间（顶层）', exact: true }).isDisabled(), true);
    await picker.getByRole('button', { name: '取消', exact: true }).click();
    await picker.waitFor({ state: 'hidden' });
    await beginRemoval();
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await entry().waitFor();
    assert.equal(writes.length, 0);

    for (const status of [409, 403, 200]) {
      await folder('own');
      await beginRemoval();
      const { requested, reply } = expectWrite();
      await confirm.click();
      await requested;
      assert.deepEqual(writes.at(-1), [[], [6], []]);
      assert.equal(await entry().count(), 1, style + ': pending removal retains the album');
      assert.equal(await toast.count(), 0, style + ': pending removal has no success notice');
      assert.ok(await dialog.getByRole('button', { name: '取消', exact: true }).isDisabled());
      reply.resolve(status);
      if (status === 200) break;
      await dialog.getByRole('alert').getByText(status === 409 ? '保存冲突' : '没有修改权限').waitFor();
      assert.equal(await entry().count(), 1);
      assert.equal(await toast.count(), 0);
      assert.deepEqual(state.groups.map(group => group.projectIds), [[6], [6], []]);
    }
    await dialog.waitFor({ state: 'hidden' });
    await entry().waitFor({ state: 'detached' });
    await toast.getByText('已移出 1 个相册，照片保留').waitFor();
    const undo = expectWrite();
    await toast.getByRole('button', { name: '撤销', exact: true }).click();
    await undo.requested;
    assert.deepEqual(writes.at(-1), [[6], [6], []]);
    assert.equal(await entry().count(), 0, 'undo also waits for its save');
    undo.reply.resolve(200);
    await entry().waitFor();
    await page.reload();
    await entry().waitFor();
    assert.equal(writes.length, 4);
    assert.deepEqual(errors, []);
  } finally {
    pending?.reply.resolve(409);
    await page.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
