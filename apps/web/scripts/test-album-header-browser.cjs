const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');

const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const artifacts = path.resolve(__dirname, '../../../.local/pro-ux');
const before = process.argv.includes('--before');
const stage = before ? 'before' : 'after';
const dist = path.resolve(process.env.ALBUM_HEADER_DIST || path.join(artifacts, `header-dist-${stage}`));
const albumName = '秋季校园运动会纪实 · 开幕式、田径决赛与志愿服务影像归档';
const userName = '编辑组值班摄影师';
const workspaceName = '校园融媒体中心';
const parentName = '秋季学期影像档案';
const folderName = '校园体育活动';
const sourceName = '校园摄影协会 / 影像档案组';
const colors = ['#819aa8', '#84978c', '#a39482', '#7c91a4', '#8f889e', '#a38b7d'];
const photos = Array.from({ length: 24 }, (_, index) => ({
  id: 101 + index, projectId: 1, unitId: 1, photographerId: 7, aiStatus: 'done', type: 'normal',
  title: index === 0 ? '田径决赛.jpg' : `运动会照片 ${index + 1}.jpg`, width: 640, height: 480,
  url: `/api/image/${index % colors.length}.jpg`, thumbUrl: `/api/image/${index % colors.length}.jpg`,
}));
const album = {
  id: 1, name: albumName, unitId: 1, adminId: 7, canEdit: true, groups: ['sports'],
  description: '校运会开幕式、田径决赛和志愿服务的现场记录，供校园融媒体报道和学期影像归档使用。',
  createdAt: '2026-11-24T09:00:00+08:00', updatedAt: '2026-11-25T17:15:00+08:00',
  coverThumbUrl: photos[0].thumbUrl, count: photos.length,
};
const groups = [
  { id: 'term', name: parentName, parentId: null, projectIds: [] },
  { id: 'sports', name: folderName, parentId: 'term', projectIds: [1] },
].map(group => ({ ...group, kind: 'manual', createdBy: 7, canEdit: true }));
const sizes = [{ width: 420, height: 844 }, { width: 390, height: 844 },
  { width: 320, height: 640 }, { width: 1440, height: 900 }];

async function assetServer() {
  await fs.access(path.join(dist, 'index.html'));
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  const server = http.createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://fixture.test').pathname;
    const file = path.resolve(dist, pathname === '/' ? 'index.html' : pathname.slice(1));
    try {
      if (!file.startsWith(dist + path.sep)) throw new Error('Outside fixture directory');
      const body = await fs.readFile(file);
      response.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

async function fixture(browser, base, viewport, images) {
  const mobile = viewport.width < 500;
  const context = await browser.newContext({
    viewport, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: 1, locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  await context.addInitScript(() => localStorage.setItem('mamage_jwt_token', 'synthetic-album-header-session'));
  const state = { activeUnitId: 1, errors: [], requests: [], writes: [] };
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const endpoint = url.pathname;
    if (url.origin !== base) return route.abort();
    if (!endpoint.startsWith('/api/')) return route.continue();
    if (endpoint.startsWith('/api/image/')) {
      return route.fulfill({ contentType: 'image/jpeg', body: images[Number(path.basename(endpoint, '.jpg'))] });
    }
    state.requests.push({ endpoint, params: Object.fromEntries(url.searchParams) });
    if (request.method() !== 'GET') {
      if (endpoint === '/api/workspaces/active' && request.method() === 'POST') {
        const payload = request.postDataJSON();
        state.writes.push(payload);
        state.activeUnitId = payload.unitId;
        return route.fulfill({ json: { activeUnitId: state.activeUnitId } });
      }
      state.errors.push(`Unexpected request: ${request.method()} ${endpoint}`);
      return route.fulfill({ status: 405, json: {} });
    }
    let data = {};
    if (endpoint === '/api/users/me') data = { id: 7, name: userName, role: 'admin', activeUnitId: state.activeUnitId,
      permissions: ['projects.view', 'photos.view'] };
    else if (endpoint === '/api/workspaces') data = { enabled: true, activeUnitId: state.activeUnitId,
      units: [{ id: 1, name: workspaceName, role: 'manager' }, { id: 2, name: '学生摄影工作室', role: 'editor' }] };
    else if (endpoint === '/api/projects/1') data = { ...album, images: photos };
    else if (endpoint === '/api/projects/list') data = { list: [album], total: 1, hasMore: false };
    else if (endpoint === '/api/album-desktop') data = { albums: [album], groups, sharedAlbums: [], sharedFolders: [],
      preferences: { pins: [], recentItems: [], colors: {} }, scope: { userId: 7, unitId: state.activeUnitId },
      workspaceRevision: 1, userRevision: 1 };
    else if (endpoint === '/api/folder-shares/5') data = { share: { folderId: 'term', originLabel: sourceName }, groups, albums: [album] };
    else if (endpoint === '/api/photos' || endpoint === '/api/photos/search') {
      const list = endpoint.endsWith('/search') ? photos.slice(0, 1) : photos;
      data = { list, total: list.length, hasMore: false, search: { scope: 'album', projectId: 1 } };
    } else if (endpoint === '/api/projects/import-status') data = { statuses: {} };
    else if (endpoint === '/api/favorites') data = { favorites: [] };
    return route.fulfill({ json: data });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => state.errors.push(error.message));
  return { context, page, state, mobile };
}

const button = (scope, name) => scope.getByRole('button', { name, exact: true });

async function capture(page, width, view) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(artifacts, `header-${stage}-${width}-${view}.png`), animations: 'disabled' });
}

async function geometry(header) {
  return header.evaluate(node => {
    const size = selector => {
      const el = node.querySelector(selector);
      const { x, y, width, height } = el.getBoundingClientRect();
      return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
    };
    return {
      viewport: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth,
      topbar: size('.mamage-topbar'), title: size('.mamage-project-title-text, .mamage-desktop-project-title'),
      search: size('.mamage-nav-search-group'), account: size('.mamage-user-chip'),
      settings: size('.glass-settings-trigger'),
    };
  });
}

async function assertFocused(locator) {
  await locator.evaluate(element => {
    if (document.activeElement !== element) throw new Error(`Expected focus on ${element.outerHTML}`);
  });
}

async function assertExpanded(trigger, open) {
  assert.equal(await trigger.getAttribute('aria-expanded'), String(open));
}

async function checkViewport(browser, base, viewport, images) {
  const { context, page, state, mobile } = await fixture(browser, base, viewport, images);
  try {
    await page.goto(base + '/?folder=sports');
    await button(page, `打开相册 ${albumName}`).click();
    await page.locator('.detail-photo-item img').first().waitFor();
    const header = page.locator('.mamage-header.is-project-detail');
    await header.getByText(albumName, { exact: true }).waitFor();
    await page.locator('.detail-photo-item img').first().evaluate(img => img.decode());
    const title = header.locator(mobile ? '.mamage-brand-button.is-project-title' : '.mamage-desktop-project-title');
    const input = header.getByRole('textbox', { name: '当前相册内智能检索', exact: true });
    const account = button(header, `${userName}，账户菜单`);
    const settings = button(header, '显示设置');
    const search = button(header, '搜索');
    const back = button(header, '返回上一页');
    const content = page.locator('.mamage-content');
    const contentTop = (await content.boundingBox()).y;
    const result = await geometry(header);
    await capture(page, viewport.width, 'album');
    if (before) {
      if (mobile) {
        await search.click();
        result.emptySearchIconFocused = await input.evaluate(element => element === document.activeElement);
        await title.click();
        await capture(page, viewport.width, 'details');
        result.details = await geometry(header);
        await page.keyboard.press('Escape');
      }
      await input.focus();
      await capture(page, viewport.width, 'search');
      result.searchFocused = await geometry(header);
      await account.click();
      await capture(page, viewport.width, 'account');
      await settings.click();
      await capture(page, viewport.width, 'settings');
      await page.keyboard.press('Escape');
      await input.fill('田径决赛');
      await input.press('Enter');
      await page.waitForURL(url => url.searchParams.get('q') === '田径决赛');
      await back.click();
      await page.waitForURL(url => !url.searchParams.has('q'));
      result.headerBackLeftAlbumAfterSearch = !new URL(page.url()).searchParams.has('projectId');
    } else {
      assert.equal(result.overflow, 0);
      if (mobile) {
        assert.equal(result.topbar.height, 44);
        assert.ok(result.title.height >= 35, 'The closed title can show two lines');
        assert.ok(result.search.width <= 100, 'Idle search leaves space to read the title');
        for (const box of [result.search, result.account, result.settings]) {
          assert.equal(box.height, 44);
          assert.ok(box.x >= 8 && box.x + box.width <= viewport.width - 8);
        }
        assert.equal(await account.innerText(), '编', 'The chip shows the user’s initial');
      }
      await back.focus();
      await page.keyboard.press('Tab');
      await assertFocused(title);
      assert.equal(await title.evaluate(el => getComputedStyle(el).outlineStyle), 'solid');
      await page.keyboard.press('Enter');
      const details = header.getByRole('region', { name: '相册信息', exact: true });
      await details.getByText(`${workspaceName} / ${parentName} / ${folderName}`, { exact: true }).waitFor();
      await assertExpanded(title, true);
      assert.ok(await details.evaluate(node => {
        const bounds = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + 14));
      }), 'The album information paints above the gallery and receives pointer input');
      await capture(page, viewport.width, 'details');
      result.details = await geometry(header);
      assert.equal((await content.boundingBox()).y, contentTop);
      assert.ok(await header.locator('.mamage-project-title-text').evaluate(el =>
        el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1), 'Expanded title is readable');
      await page.keyboard.press('Tab');
      await assertFocused(details);
      await page.keyboard.press('Escape');
      await assertFocused(title);
      await assertExpanded(title, false);

      if (mobile) {
        await search.tap();
        await assertFocused(input);
        result.emptySearchIconFocused = true;
        await page.keyboard.press('Escape');
        await title.click();
        await search.tap();
        await assertFocused(input);
        await assertExpanded(title, false);
        assert.equal(new URL(page.url()).searchParams.has('q'), false);
      } else {
        await input.focus();
      }
      await capture(page, viewport.width, 'search');
      result.searchFocused = await geometry(header);
      if (mobile) {
        assert.ok(result.searchFocused.search.width > result.search.width + 60);
        await page.keyboard.press('Escape');
        await assertFocused(search);
        await page.keyboard.press('Tab');
        await assertFocused(settings);
      }

      await account.focus();
      await page.keyboard.press('Enter');
      await assertExpanded(account, true);
      const switchWorkspace = header.getByRole('combobox', { name: '切换工作空间' });
      await switchWorkspace.waitFor();
      await page.keyboard.press('Tab');
      await assertFocused(switchWorkspace);
      assert.equal(await switchWorkspace.inputValue(), '1');
      await capture(page, viewport.width, 'account');
      await page.keyboard.press('Escape');
      await assertFocused(account);
      await assertExpanded(account, false);
      await account.click();
      await settings.click();
      await assertExpanded(account, false);
      await assertExpanded(settings, true);
      const dark = header.getByRole('checkbox', { name: '深色外观' });
      await dark.waitFor();
      await capture(page, viewport.width, 'settings');
      await page.keyboard.press('Tab');
      await assertFocused(dark);
      await page.keyboard.press('Space');
      assert.equal(await page.locator('html').getAttribute('data-glass-theme'), 'dark');
      await page.keyboard.press('Space');
      await page.keyboard.press('Escape');
      await assertFocused(settings);
      await assertExpanded(settings, false);

      await input.fill('田径决赛');
      await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
      assert.equal(new URL(page.url()).searchParams.has('q'), false, 'IME confirmation does not submit');
      const searched = page.waitForRequest(request => {
        const url = new URL(request.url());
        return url.pathname === '/api/photos/search' && url.searchParams.get('q') === '田径决赛';
      });
      await input.press('Enter');
      assert.equal(new URL((await searched).url()).searchParams.get('projectId'), '1');
      await page.waitForURL(url => url.searchParams.get('q') === '田径决赛' && url.searchParams.get('folder') === 'sports');
      await button(header, '清空搜索').click();
      await assertFocused(input);
      await page.waitForURL(url => !url.searchParams.has('q'));
      assert.equal(await input.inputValue(), '');
      await input.fill('田径决赛');
      await search.click();
      await page.waitForURL(url => url.searchParams.get('q') === '田径决赛');
      await back.click();
      await page.waitForURL(url => url.searchParams.get('folder') === 'sports' && !url.searchParams.has('projectId'));
      await page.getByRole('heading', { name: new RegExp(folderName), level: 1 }).waitFor();
      result.headerBackLeftAlbumAfterSearch = true;
      assert.deepEqual(state.writes, []);
    }
    assert.deepEqual(state.errors, []);
    return result;
  } finally {
    await context.close();
  }
}

async function checkDirectEntries(browser, base, images) {
  const { context, page, state } = await fixture(browser, base, sizes[1], images);
  try {
    await page.goto(base + '/?sharedFolder=5&sharedPath=sports&projectId=1');
    const header = page.locator('.mamage-header.is-project-detail');
    const title = button(header, albumName);
    const details = header.getByRole('region', { name: '相册信息' });
    await title.waitFor();
    assert.ok(!state.requests.some(request => request.endpoint === '/api/folder-shares/5'));
    await title.tap();
    await details.getByText(`共享文件夹 / ${parentName} / ${folderName}`, { exact: true }).waitFor();
    await details.getByText(`来自：${sourceName}`, { exact: true }).waitFor();
    await button(header, '返回上一页').tap();
    await page.waitForURL(url => url.searchParams.get('sharedPath') === 'sports' && !url.searchParams.has('projectId'));
    await page.getByRole('heading', { name: folderName, exact: true }).waitFor();

    await page.goto(base + '/?projectId=1');
    await title.tap();
    await details.getByText(workspaceName, { exact: true }).waitFor();
    const account = button(header, `${userName}，账户菜单`);
    await account.tap();
    await header.getByRole('combobox', { name: '切换工作空间' }).selectOption('2');
    await page.waitForURL(base + '/');
    await page.locator('.mamage-header .mamage-user-chip').waitFor();
    assert.deepEqual(state.writes, [{ unitId: 2 }]);
    assert.deepEqual(state.errors, []);
    return { sharedParent: true, workspaceSwitch: true };
  } finally {
    await context.close();
  }
}

async function main() {
  await fs.mkdir(artifacts, { recursive: true });
  const server = await assetServer();
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    const base = `http://127.0.0.1:${server.address().port}`;
    const images = await Promise.all(colors.map(background =>
      sharp({ create: { width: 640, height: 480, channels: 3, background } }).jpeg().toBuffer()));
    const viewports = [];
    for (const viewport of sizes) viewports.push(await checkViewport(browser, base, viewport, images));
    const results = { stage, viewports, ...(before ? {} : { directEntries: await checkDirectEntries(browser, base, images) }) };
    await fs.writeFile(path.join(artifacts, `header-${stage}-metrics.json`), JSON.stringify(results, null, 2) + '\n');
    console.log(JSON.stringify(results));
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
