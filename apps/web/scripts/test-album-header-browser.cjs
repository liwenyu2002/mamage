const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');

const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const artifacts = path.resolve(process.env.ALBUM_HEADER_ARTIFACTS || path.join(__dirname, '../../../.local/pro-ux'));
const pathBefore = process.argv.includes('--path-before');
const pathCheck = pathBefore || process.argv.includes('--path');
const before = process.argv.includes('--before');
const stage = before || pathBefore ? 'before' : 'after';
const dist = path.resolve(process.env.ALBUM_HEADER_DIST || path.join(artifacts, `header-dist-${stage}`));
const albumName = '秋季校园运动会纪实 · 开幕式、田径决赛与志愿服务影像归档';
const userName = '编辑组值班摄影师';
const workspaceName = '校园融媒体中心';
const parentName = '秋季学期影像档案';
const folderName = '田径赛场';
const middleName = '校园运动会';
const otherAlbumName = '秋季校园运动会 · 志愿服务组';
const rootAlbumName = '校园晨间记录';
const outerName = '分享方内部归档';
const sharedOnlyName = '学生摄影工作室 · 赛后记录';
const folderOnlyName = '摄影协会 · 终点线记录';
const publicPath = '/share/header-path-campus';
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
const sibling = { ...album, id: 2, name: otherAlbumName, groups: ['meet'], image: photos[3].thumbUrl };
const rootAlbum = { ...album, id: 3, name: rootAlbumName, groups: [], image: photos[4].thumbUrl };
const sharedAlbum = { ...album, id: 4, name: sharedOnlyName, unitId: 2, groups: [], isShared: true };
const folderAlbum = { ...sharedAlbum, id: 5, name: folderOnlyName, groups: ['sports'], viaFolderOnly: true };
const groups = [
  { id: 'term', name: parentName, parentId: null, projectIds: [] },
  { id: 'meet', name: middleName, parentId: 'term', projectIds: [2] },
  { id: 'sports', name: folderName, parentId: 'meet', projectIds: [1] },
  { id: 'news', name: '校报专题', parentId: null, projectIds: [1] },
].map(group => ({ ...group, kind: 'manual', createdBy: 7, canEdit: true }));
const catalog = [album, sibling, rootAlbum, ...Array.from({ length: 120 }, (_, index) => ({
  ...rootAlbum, id: 1000 + index, name: `校园影像档案 · 第 ${index + 1} 辑`, description: rootAlbum.description.repeat(2),
}))];
const branch = groups.filter(group => group.id !== 'news' && group.id !== 'term')
  .map(group => ({ ...group, parentId: group.id === 'meet' ? null : group.parentId, canEdit: false,
    projectIds: group.id === 'sports' ? [1, 5] : group.projectIds }));
const share = { id: 5, folderId: 'meet', targetUnitId: 1, originLabel: sourceName, mode: 'read' };
const sharePayload = { share, groups: branch, albums: [album, sibling, folderAlbum].map(item => ({ ...item, canEdit: false })) };
const locationEndpoint = '/api/album-desktop/location/';
const positionRequest = endpoint => endpoint === '/api/album-desktop' || endpoint === '/api/folder-shares/5' ||
  endpoint.startsWith(locationEndpoint);
const sizes = [{ width: 420, height: 844 }, { width: 390, height: 844 },
  { width: 320, height: 640 }, { width: 1440, height: 900 }];

async function assetServer() {
  await fs.access(path.join(dist, 'index.html'));
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  const server = http.createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://fixture.test').pathname;
    const file = path.resolve(dist, ['/', '/demo', publicPath].includes(pathname) ? 'index.html' : pathname.slice(1));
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
  const state = { activeUnitId: 1, errors: [], requests: [], writes: [], failLocation: 0,
    locationDelay: 0, denyShare: false, injectOutsideBranch: false };
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const endpoint = url.pathname;
    if (url.origin !== base) return route.abort();
    if (!endpoint.startsWith('/api/')) return route.continue();
    if (endpoint.startsWith('/api/image/')) {
      return route.fulfill({ contentType: 'image/jpeg', body: images[Number(path.basename(endpoint, '.jpg'))] });
    }
    const record = { endpoint, params: Object.fromEntries(url.searchParams), scope: request.headers()['x-mamage-unit-id'] };
    state.requests.push(record);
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
    else if (endpoint === '/api' + publicPath) {
      assert.equal(request.headers().authorization, undefined);
      const shareCode = 'header-path-campus';
      data = url.searchParams.has('projectId') ?
        { code: shareCode, shareCode, shareType: 'project', projectId: 1, title: albumName, photos: photos.slice(0, 1) } :
        { code: shareCode, shareCode, shareType: 'folder', title: middleName, photos: [], folder: { ...sharePayload, public: true } };
    } else if (/^\/api\/projects\/[1-5]$/.test(endpoint)) {
      const project = [album, sibling, rootAlbum, sharedAlbum, folderAlbum][Number(endpoint.at(-1)) - 1];
      data = { ...project, photos: photos.map(photo => ({ ...photo, projectId: project.id })) };
    } else if (endpoint === '/api/projects/list') data = { list: [album, sibling, rootAlbum], total: 3, hasMore: false };
    else if (endpoint === '/api/album-desktop') data = { albums: catalog, groups, sharedAlbums: [sharedAlbum], sharedFolders: [],
      preferences: { pins: [], recentItems: [], colors: {} }, scope: { userId: 7, unitId: state.activeUnitId },
      workspaceRevision: 1, userRevision: 1 };
    else if (endpoint === '/api/folder-shares/5') {
      data = state.injectOutsideBranch ? { ...sharePayload, groups: [
        { id: 'outer', name: outerName, parentId: null, projectIds: [1] },
        ...branch.map(group => group.id === 'meet' ? { ...group, parentId: 'outer' } : group),
      ] } : sharePayload;
    } else if (endpoint.startsWith(locationEndpoint)) {
      const projectId = Number(endpoint.split('/').at(-1));
      const shared = url.searchParams.has('shareId');
      if (shared && (state.denyShare || ![1, 2, 5].includes(projectId))) {
        record.status = 404;
        return route.fulfill({ status: 404, json: { message: 'SHARE_NOT_FOUND' } });
      }
      const available = shared ? branch : groups;
      const relevant = available.filter(group => [1, 5].includes(projectId) ? group.id !== (shared ? 'term' : '') :
        projectId === 2 ? ['term', 'meet'].includes(group.id) : false);
      if (shared && state.injectOutsideBranch) {
        relevant.push({ id: 'outer', name: outerName, parentId: null, projectIds: [projectId] });
        relevant[0] = { ...relevant[0], parentId: 'outer' };
      }
      const metadata = groups => groups.map(({ id, name, parentId, projectIds }) => ({
        id, name, parentId, projectIds: projectIds.includes(projectId) ? [projectId] : [],
      }));
      const shareLocation = { id: share.id, folderId: share.folderId, originLabel: sourceName };
      data = projectId === 5 && !shared ?
        { groups: [], rootView: null, sharedLocations: [{ groups: metadata(branch), share: shareLocation }] } :
        { groups: metadata(relevant), ...(shared ? { share: shareLocation }
          : { rootView: projectId === 4 ? 'shared' : 'all' }) };
    } else if (endpoint === '/api/photos' || endpoint === '/api/photos/search') {
      const list = endpoint.endsWith('/search') ? photos.slice(0, 1) : photos;
      const projectId = url.searchParams.get('projectId');
      data = { list, total: list.length, hasMore: false,
        search: { scope: projectId ? { type: 'album', id: Number(projectId) } : { type: 'workspace' } } };
    } else if (endpoint === '/api/projects/import-status') data = { statuses: {} };
    else if (endpoint === '/api/favorites') data = { favorites: [] };
    if ((endpoint.startsWith(locationEndpoint) || (pathBefore && positionRequest(endpoint))) && state.failLocation > 0) {
      state.failLocation--;
      record.status = 500;
      return route.fulfill({ status: 500, json: { message: '合成测试：读取失败' } });
    }
    record.status = 200;
    record.bytes = Buffer.byteLength(JSON.stringify(data));
    if (endpoint.startsWith(locationEndpoint) && state.locationDelay) {
      return new Promise(resolve => setTimeout(resolve, state.locationDelay)).then(() => route.fulfill({ json: data }));
    }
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

async function assertDesktopAlbumRow(header) {
  const row = await header.evaluate(node => {
    const bar = node.querySelector('.mamage-topbar');
    const box = selector => {
      const el = bar.querySelector(selector);
      if (!el || getComputedStyle(el).visibility !== 'visible') {
        throw new Error(`Expected visible ${selector} inside .mamage-topbar at ${innerWidth}px`);
      }
      return el.getBoundingClientRect().toJSON();
    };
    const controls = {
      navigation: box('.mamage-nav-home'), notch: box('.mamage-desktop-project-notch'),
      ...(bar.querySelector('.mamage-nav-tabs') && { tabs: box('.mamage-nav-tabs') }),
      search: box('.mamage-nav-search-group'), settings: box('.glass-settings-trigger'), account: box('.mamage-user-chip'),
    };
    const menu = document.querySelector('#mamage-mobile-nav');
    if (menu) controls.navigation.right = menu.getBoundingClientRect().right;
    const buttons = {
      back: box('.mamage-desktop-project-notch button.mamage-menu-trigger.is-back'),
      title: box('.mamage-desktop-project-notch button.mamage-desktop-project-title'),
    };
    const text = bar.querySelector('.mamage-desktop-project-title .mamage-project-title-text');
    const style = getComputedStyle(text);
    return {
      width: innerWidth, panel: node.dataset.headerPanel, height: node.getBoundingClientRect().height,
      bar: bar.getBoundingClientRect().toJSON(), controls, buttons,
      menu: Boolean(bar.querySelector('.mamage-header-nav-trigger')),
      glass: bar.querySelectorAll('.mamage-nav-home[data-glass-host] > canvas').length,
      submit: box('.mamage-desktop-search-button'),
      title: { width: text.clientWidth, scrollWidth: text.scrollWidth,
        whiteSpace: style.whiteSpace, overflow: style.overflowX, textOverflow: style.textOverflow },
    };
  });
  const label = `desktop album at ${row.width}px (${row.panel})`;
  assert.equal(row.menu, !row.controls.tabs, `One way to switch pages for ${label}`);
  assert.equal(row.glass, 1, `MaMage uses a glass button for ${label}`);
  if (row.width === 1025) assert.ok(row.menu, `Fold tabs for ${label}`);
  if (row.width >= 1440) assert.ok(row.controls.tabs, `Show full tabs for ${label}`);
  const inset = row.controls.search.right - row.submit.right;
  assert.ok(row.submit.width > 0 && inset >= 0 && inset <= 6, `Search button at right edge for ${label}, inset ${inset}`);
  assert.ok(row.height <= row.bar.height + 1 && row.bar.height <= 48, `One header row for ${label}`);
  assert.ok(row.bar.left >= -1 && row.bar.right <= row.width + 1, `Topbar fits the viewport for ${label}`);
  const center = row.bar.y + row.bar.height / 2;
  const checkGroup = (container, controls) => {
    let left = container.left;
    for (const [name, box] of Object.entries(controls)) {
      assert.ok(box.width > 0 && box.height > 0 && box.height <= row.bar.height + 1, `Visible ${name} within ${label}`);
      assert.ok(Math.abs(box.y + box.height / 2 - center) <= 1, `Vertically aligned ${name} for ${label}`);
      assert.ok(box.left >= left - 1 && box.right <= container.right + 1, `Separate hit area for ${name} in ${label}`);
      left = box.right;
    }
  };
  checkGroup(row.bar, row.controls);
  checkGroup(row.controls.notch, row.buttons);
  assert.ok(row.buttons.back.left - row.controls.navigation.right <= 24,
    `Back button sits beside MaMage at the left of the topbar for ${label}`);
  assert.ok(row.title.width > 0, `Title text remains visible for ${label}`);
  assert.equal(row.title.whiteSpace, 'nowrap', label);
  assert.equal(row.title.textOverflow, 'ellipsis', label);
  assert.match(row.title.overflow, /^(hidden|clip)$/, label);
  if (row.width === 1025) assert.ok(row.title.scrollWidth > row.title.width, `Long title exercises truncation for ${label}`);
}

async function assertExpandedAlbumTitle(header, mobile) {
  const details = header.locator('.mamage-project-info-panel');
  if (mobile) assert.equal(await details.getByText(albumName, { exact: true }).count(), 0);
  const title = mobile ? header.locator('.mamage-project-title-text') : details.locator('.mamage-project-info-title');
  await title.waitFor();
  assert.equal((await title.textContent()).trim(), albumName);
  assert.ok(await title.evaluate(el =>
    el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1), 'Expanded title is readable');
}

async function assertFocused(locator) {
  // Popovers return focus on the next animation frame after changing view.
  await locator.and(locator.page().locator(':focus')).waitFor({ state: 'attached', timeout: 2000 });
}

async function assertExpanded(trigger, open) {
  await trigger.and(trigger.page().locator(`[aria-expanded="${open}"]`)).waitFor({ state: 'attached', timeout: 2000 });
}

async function assertHeaderSurface(trigger, menu, edge) {
  assert.equal(await trigger.getAttribute('data-glass-host'), '');
  assert.equal(await menu.getAttribute('data-glass-popup'), '');
  for (const surface of [trigger, menu]) assert.equal(await surface.locator(':scope > canvas').count(), 1);
  if (await menu.getAttribute('data-glass-off') !== null) {
    assert.equal(await trigger.evaluate(node => getComputedStyle(node).opacity), '0', 'Only one visible glass surface');
    await menu.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)));
  } else {
    await trigger.and(trigger.page().locator('[data-glass-morphing]')).waitFor();
  }
  await trigger.evaluate(node => Promise.all([node, node.parentElement, node.closest('.mamage-topbar')]
    .flatMap(el => el.getAnimations()).map(animation => animation.finished)));
  const [anchor, panel] = await Promise.all([trigger.boundingBox(), menu.boundingBox()]);
  const x = box => edge === 'start' ? box.x : box.x + box.width;
  assert.ok(Math.abs(x(panel) - x(anchor)) < 4 && Math.abs(panel.y - anchor.y) < 4,
    `Panel grows from the button corner: ${JSON.stringify({ anchor, panel })}`);
  const neighbors = await trigger.page().locator('.mamage-topbar').evaluate(bar => {
    const box = selector => bar.querySelector(selector).getBoundingClientRect().toJSON();
    return { search: box('.mamage-nav-search-group'), account: box('.mamage-user-chip'),
      notch: bar.querySelector('.mamage-desktop-project-notch')?.getBoundingClientRect().toJSON() };
  });
  const next = edge === 'start' ? neighbors.notch || neighbors.search : neighbors.account;
  assert.ok(panel.width > anchor.width && next.left >= panel.x + panel.width - 1, 'Expanded panel has its own space');
  if (edge === 'end') assert.ok(neighbors.search.right <= panel.x + 1, 'Settings leave search accessible');
  assert.ok(Math.abs(next.top - anchor.y) < 1, 'Adjacent control stays in the same row');
}

async function checkViewport(browser, base, viewport, images) {
  const { context, page, state, mobile } = await fixture(browser, base, viewport, images);
  try {
    await page.goto(base + '/?folder=sports');
    await button(page, `打开相册 ${albumName}`).click();
    await page.locator('.detail-photo-item img').first().waitFor();
    const header = page.locator('.mamage-header.is-project-detail');
    const title = header.locator(mobile ? '.mamage-brand-button.is-project-title' : '.mamage-desktop-project-title');
    await title.getByText(albumName, { exact: true }).waitFor();
    await page.locator('.detail-photo-item img').first().evaluate(img => img.decode());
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
      if (!mobile) {
        for (const width of [1280, 1156, 1060, 1025]) {
          await page.setViewportSize({ ...viewport, width });
          // matchMedia notifies React on the next frame after a viewport change.
          if (width <= 1060) await header.locator('.mamage-header-nav-trigger').waitFor();
          else await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          await assertDesktopAlbumRow(header);
        }
        const navigation = header.locator('.mamage-header-nav-trigger[aria-label="打开导航"]');
        assert.equal((await navigation.innerText()).trim(), 'MaMage');
        await navigation.click();
        const menu = page.locator('.mamage-header-nav-popover').and(page.getByRole('dialog', { name: '导航', exact: true }));
        await menu.waitFor();
        await assertExpanded(navigation, true);
        await assertHeaderSurface(navigation, menu, 'start');
        for (const name of ['项目', '个人工具', '关于']) await button(menu, name).waitFor();
        await assertDesktopAlbumRow(header);
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'hidden' });
        await assertExpanded(navigation, false);
        await navigation.click();
        await menu.waitFor();
        await title.click({ delay: 110 });
        await assertExpanded(title, true);
        await menu.waitFor({ state: 'hidden' });
        await page.keyboard.press('Escape');
        await assertExpanded(title, false);
        await page.setViewportSize(viewport);
        await header.locator('.mamage-nav-tabs').waitFor();
        await assertDesktopAlbumRow(header);
      }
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
      await details.getByRole('link', { name: folderName, exact: true }).waitFor();
      assert.equal((await details.locator('.mamage-project-location-paths').textContent()).trim(),
        `${workspaceName} / ${parentName} / ${middleName} / ${folderName}`);
      await assertExpanded(title, true);
      assert.ok(await details.evaluate(node => {
        const bounds = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + 14));
      }), 'The album information paints above the gallery and receives pointer input');
      await capture(page, viewport.width, 'details');
      result.details = await geometry(header);
      assert.equal((await content.boundingBox()).y, contentTop);
      await assertExpandedAlbumTitle(header, mobile);
      if (!mobile) await assertDesktopAlbumRow(header);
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
      if (!mobile) await assertDesktopAlbumRow(header);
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
      const switchWorkspace = page.getByRole('button', { name: '切换工作空间' });
      await switchWorkspace.waitFor();
      const accountPopup = page.locator('.mamage-account-popover[data-glass-css]');
      await accountPopup.waitFor();
      assert.equal(await accountPopup.locator(':scope > canvas').count(), 0);
      assert.equal(await account.getAttribute('data-glass-host'), '');
      assert.equal(await account.locator(':scope > canvas').count(), 1);
      await switchWorkspace.focus();
      assert.match(await switchWorkspace.innerText(), new RegExp(workspaceName));
      assert.equal(await switchWorkspace.locator('canvas, [data-glass-host]').count(), 0, 'Workspace picker shares the account surface');
      const workspaceList = page.getByRole('list', { name: '可切换的工作空间', exact: true });
      await switchWorkspace.press('Enter');
      await workspaceList.waitFor();
      assert.equal(await workspaceList.getByRole('button', { name: workspaceName, exact: true }).getAttribute('aria-current'), 'true');
      await page.getByRole('button', { name: '返回账户菜单', exact: true }).press('Enter');
      await workspaceList.waitFor({ state: 'hidden' });
      await assertFocused(switchWorkspace);
      await assertExpanded(account, true);
      await capture(page, viewport.width, 'account');
      if (!mobile) await assertDesktopAlbumRow(header);
      await page.keyboard.press('Escape');
      await assertFocused(account);
      await assertExpanded(account, false);
      await account.click();
      await assertExpanded(account, true);
      await settings.click();
      await assertExpanded(account, false);
      await assertExpanded(settings, true);
      const appearance = page.getByRole('dialog', { name: '显示设置', exact: true });
      const dark = appearance.getByRole('checkbox', { name: '深色外观' });
      await dark.waitFor();
      await assertHeaderSurface(settings, appearance, 'end');
      if (mobile) assert.ok(await title.locator('.mamage-project-title-text').evaluate(el =>
        el.getBoundingClientRect().height <= parseFloat(getComputedStyle(el).lineHeight) + 1),
      'Settings compress the album label to at most one line');
      await capture(page, viewport.width, 'settings');
      if (!mobile) await assertDesktopAlbumRow(header);
      await page.keyboard.press('Tab');
      await assertFocused(appearance.getByRole('button', { name: '关闭显示设置', exact: true }));
      await page.keyboard.press('Tab');
      await assertFocused(dark);
      await page.keyboard.press('Space');
      assert.equal(await page.locator('html').getAttribute('data-glass-theme'), 'dark');
      await page.keyboard.press('Space');
      const blur = appearance.locator('.mamage-glass-blur-tabs');
      for (const [level, value] of [['低', 9], ['高', 28], ['中', 20]]) {
        await blur.getByText(level, { exact: true }).click();
        assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('mamage-viewer-appearance')).blur), value);
        assert.equal(await page.locator('html').evaluate(node => node.style.getPropertyValue('--glass-blur')), `${value}px`);
      }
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
      if (mobile) await input.press('Enter');
      else await search.click();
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
      if (!mobile) {
        const tabs = page.getByRole('navigation', { name: '主导航' }).locator('.mamage-nav-tabs');
        assert.equal(await tabs.getAttribute('data-glass-host'), '');
        assert.equal(await tabs.locator('[aria-current="page"]').textContent(), '项目');
      }
      result.headerBackLeftAlbumAfterSearch = true;
      assert.deepEqual(state.writes, []);
    }
    assert.deepEqual(state.errors, []);
    return result;
  } finally {
    await context.close();
  }
}

async function checkDarkMobileDetails(browser, base, images) {
  const viewport = sizes[2];
  const { context, page, state } = await fixture(browser, base, viewport, images);
  try {
    await context.addInitScript(() => localStorage.setItem('mamage-viewer-appearance', '{"dark":true}'));
    await page.goto(base + '/?folder=sports&projectId=1');
    const header = page.locator('.mamage-header.is-mobile-header.is-project-detail');
    await button(header, albumName).tap();
    const details = header.getByRole('region', { name: '相册信息', exact: true });
    await details.getByRole('link', { name: folderName, exact: true }).waitFor();
    await capture(page, viewport.width, 'dark-details');
    const material = await details.evaluate(panel => {
      const surface = panel.closest('.mamage-nav-brand-group');
      const css = getComputedStyle(surface);
      const bounds = surface.getBoundingClientRect();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d');
      context.fillStyle = css.backgroundColor;
      context.fillRect(0, 0, 1, 1);
      const painted = surface.hasAttribute('data-glass-ready');
      const layer = surface.querySelector(':scope > canvas');
      const contents = surface.querySelector('.mamage-nav-brand-content');
      return {
        fill: [...context.getImageData(0, 0, 1, 1).data],
        painted,
        panePixel: painted && layer ? [...layer.getContext('2d').getImageData(
          Math.floor(layer.width / 2), Math.floor(layer.height / 2), 1, 1).data] : null,
        radius: parseFloat(css.borderTopLeftRadius),
        withinViewport: bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight,
        fits: contents.scrollWidth <= contents.clientWidth + 1 && contents.scrollHeight <= contents.clientHeight + 1,
        childFills: [surface.querySelector('.is-back'), surface.querySelector('.is-project-title'), panel].map(node => {
          const style = getComputedStyle(node);
          return [style.backgroundColor, style.backgroundImage, style.boxShadow];
        }),
      };
    });
    const paneFill = material.painted ? material.panePixel : material.fill;
    if (material.painted) assert.equal(material.fill[3], 0);
    assert.ok(paneFill?.slice(0, 3).every(channel => channel < 95) && paneFill[3] >= 200, JSON.stringify(material));
    assert.ok(material.radius >= 20 && material.withinViewport && material.fits, JSON.stringify(material));
    for (const fill of material.childFills) assert.deepEqual(fill, ['rgba(0, 0, 0, 0)', 'none', 'none']);
    assert.deepEqual(state.errors, []);
    return material;
  } finally {
    await context.close();
  }
}

async function checkHeaderGlassNavigation(browser, base, images) {
  const { context, page, state } = await fixture(browser, base, sizes[1], images);
  try {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto(base);
    const navigation = button(page, '打开导航');
    const searchBar = page.locator('.mamage-header .mamage-nav-search-group');
    const closed = await searchBar.boundingBox();
    await navigation.tap();
    const menu = page.getByRole('dialog', { name: '导航', exact: true });
    await menu.waitFor();
    await assertHeaderSurface(navigation, menu, 'start');
    const compact = await searchBar.boundingBox();
    assert.ok(compact.width >= 40 && compact.width < closed.width && compact.x > closed.x, 'Search gives room to navigation');
    assert.ok(Math.abs(compact.x + compact.width - closed.x - closed.width) < 1, 'Right side remains anchored');
    await button(menu, '关闭导航').tap();
    await menu.waitFor({ state: 'hidden' });
    await assertExpanded(navigation, false);
    assert.equal(await navigation.evaluate(node => getComputedStyle(node).opacity), '1');
    await searchBar.evaluate(node => Promise.all(node.closest('.mamage-topbar').getAnimations().map(animation => animation.finished)));
    assert.deepEqual(await searchBar.boundingBox(), closed, 'Closing the menu restores the search field');
    await page.goto(base + '/?folder=sports&projectId=1');
    const header = page.locator('.mamage-header.is-project-detail');
    await button(header, '搜索').tap();
    const search = header.getByRole('textbox', { name: '当前相册内智能检索', exact: true });
    await search.fill('田径决赛');
    const scopes = header.getByRole('group', { name: '搜索范围' });
    assert.equal(await button(scopes, '当前相册').getAttribute('aria-pressed'), 'true');
    await button(scopes, '全局搜索').tap();
    await page.waitForURL(url => url.searchParams.get('q') === '田径决赛' && !url.searchParams.has('projectId') && !url.searchParams.has('folder'));
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.errors, []);
    return { anchoredNavigation: true, explicitGlobalScope: true };
  } finally {
    await context.close();
  }
}

async function checkDesktopHeaderAlignment(browser, base, images) {
  const { context, page, state } = await fixture(browser, base, sizes[3], images);
  const selectors = [
    '.mamage-nav-home, .mamage-header-nav-trigger, .mamage-nav-brand-group',
    '.mamage-nav-tabs', '.mamage-nav-search-group', '.glass-settings-trigger', '.mamage-user-chip',
  ];
  try {
    const header = page.locator('.mamage-header');
    const settings = button(header, '显示设置');
    const account = button(header, `${userName}，账户菜单`);
    const search = header.locator('.mamage-nav-search-group');
    const measurements = [];
    const aligned = async (width, zoom, panel) => {
      const row = await header.locator('.mamage-topbar').evaluate((bar, controls) => ({
        height: bar.getBoundingClientRect().height,
        controls: controls.map(selector => bar.querySelector(selector)?.getBoundingClientRect().toJSON()).filter(Boolean),
      }), selectors);
      const [first] = row.controls;
      assert.ok(Math.abs(row.height - 40 * zoom) < 1, `one header row at ${width}px / ${zoom} (${panel})`);
      for (const [index, control] of row.controls.entries()) {
        assert.ok(Math.abs(control.y - first.y) < 1 && Math.abs(control.height - first.height) < 1,
          `vertical alignment at ${width}px / ${zoom} (${panel})`);
        assert.ok(control.x >= 0 && control.right <= width + 1, 'header controls fit within the viewport');
        if (index) assert.ok(control.x >= row.controls[index - 1].right - 1, 'header controls have separate hit areas');
      }
      measurements.push({ width, zoom, panel, height: row.height });
    };
    for (const [width, zoom] of [[1156, 1], [1100, 1], [1025, 1], [1440, 1.2], [1440, 1.5], [1080, 2]]) {
      await page.setViewportSize({ width, height: 900 });
      if (measurements.length === 0) await page.goto(base);
      await page.evaluate(zoom => localStorage.setItem('mamage-ui-zoom', String(zoom)), zoom);
      await page.goto(base + '/?folder=sports');
      await page.getByRole('heading', { name: new RegExp(`^${folderName}`) }).waitFor();
      await account.waitFor();
      const compact = width <= 1024 * zoom;
      await page.locator(compact ? '.mamage-header.is-mobile-header' : '.mamage-header.is-desktop-header').waitFor();
      await aligned(width, zoom, 'closed');
      if (!compact) assert.equal(await header.locator('.mamage-user-chip .mamage-user-name').evaluate(
        name => getComputedStyle(name).whiteSpace), 'nowrap');
      const searchBefore = await search.boundingBox();
      if (compact) {
        const navigation = button(header, '打开导航');
        await navigation.click();
        const menu = page.locator('#mamage-mobile-nav');
        await menu.waitFor();
        await assertHeaderSurface(navigation, menu, 'start');
        await aligned(width, zoom, 'navigation');
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'hidden' });
      }
      await settings.click();
      const appearance = page.getByRole('dialog', { name: '显示设置', exact: true });
      await appearance.waitFor();
      await assertHeaderSurface(settings, appearance, 'end');
      await aligned(width, zoom, 'settings');
      if (width === 1156) assert.ok((await search.boundingBox()).width < searchBefore.width - 20, 'search gives up space for settings');
      await page.keyboard.press('Escape');
      await account.click();
      await page.getByRole('button', { name: '切换工作空间' }).waitFor();
      await aligned(width, zoom, 'account');
      await page.keyboard.press('Escape');
      await aligned(width, zoom, 'restored');
      if (zoom === 2) {
        await page.getByRole('button', { name: /当前界面缩放 200%/ }).click();
        await page.locator('.mamage-header.is-desktop-header').waitFor();
        await aligned(width, 1, 'reset');
      }
    }
    assert.deepEqual(state.errors, []);
    assert.deepEqual(state.writes, []);
    return measurements;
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
    await details.getByRole('link', { name: folderName, exact: true }).waitFor();
    assert.equal((await details.locator('.mamage-project-location-paths').textContent()).trim(),
      `共享文件夹 / ${middleName} / ${folderName}`);
    await details.getByText(`来自：${sourceName}`, { exact: true }).waitFor();
    await button(header, '返回上一页').tap();
    await page.waitForURL(url => url.searchParams.get('sharedPath') === 'sports' && !url.searchParams.has('projectId'));
    await page.getByRole('heading', { name: folderName, exact: true }).waitFor();

    await page.addInitScript(() => {
      if (new URLSearchParams(location.search).get('upload') === '1') {
        window.addEventListener('beforeunload', event => event.preventDefault(), { once: true });
      }
    });
    await page.goto(base + '/?projectId=3&upload=1&unitId=2');
    await page.getByText('请先保存修改或完成当前任务，再切换工作空间。', { exact: true }).waitFor();
    await button(header, rootAlbumName).waitFor();
    assert.equal(page.url(), base + '/?projectId=3');
    assert.deepEqual(state.writes, [], 'An upload link must pass the same preflight as a manual switch');
    assert.equal(state.activeUnitId, 1);
    assert.equal(await page.locator('#root').evaluate(root => root.inert), false);

    await page.goto(base + '/?projectId=3');
    await button(header, rootAlbumName).tap();
    await details.getByText(workspaceName, { exact: true }).waitFor();
    const account = button(header, `${userName}，账户菜单`);
    await account.tap();
    await page.getByRole('button', { name: '切换工作空间' }).click();
    const target = button(page.getByRole('list', { name: '可切换的工作空间' }), '学生摄影工作室');
    const currentUrl = page.url();
    // Match the editor/upload guard for one attempt, then allow a clean retry.
    await page.evaluate(() => window.addEventListener('beforeunload', event => {
      event.preventDefault();
      event.returnValue = '';
    }, { once: true }));
    await target.click();
    await page.getByText('请先保存修改或完成当前任务，再切换工作空间。', { exact: true }).waitFor();
    assert.deepEqual(state.writes, [], 'An unsaved edit must block the workspace POST, not just the reload');
    assert.equal(state.activeUnitId, 1);
    assert.equal(page.url(), currentUrl);
    assert.ok(await target.isEnabled(), 'The user can retry after saving');
    await assertFocused(target);

    let respond;
    const pending = new Promise(resolve => { respond = resolve; });
    await page.route('**/api/workspaces/active', async route => {
      await pending;
      await route.fulfill({ status: 403, json: { message: '工作空间切换被拒绝' } });
    }, { times: 1 });
    const switching = page.getByRole('dialog', { name: '正在切换工作空间' });
    try {
      await target.click();
      await switching.waitFor();
      assert.equal(await page.locator('#root').evaluate(root => root.inert), true);
      await page.keyboard.press('Escape');
      await assertFocused(switching);
    } finally {
      respond();
    }
    await page.getByText('工作空间切换被拒绝', { exact: true }).waitFor();
    await switching.waitFor({ state: 'hidden' });
    await assertFocused(account);
    assert.equal(await page.locator('#root').evaluate(root => root.inert), false);
    assert.equal(page.url(), currentUrl);
    await account.tap();
    await page.getByRole('button', { name: '切换工作空间' }).click();
    await target.click();
    await page.waitForURL(base + '/');
    const homeAccount = page.locator('.mamage-header .mamage-user-chip');
    await homeAccount.waitFor();
    assert.deepEqual(state.writes, [{ unitId: 2 }]);

    // A native warning can still cancel the reload after a successful POST.
    await homeAccount.tap();
    await page.getByRole('button', { name: '切换工作空间' }).click();
    await page.evaluate(() => window.addEventListener('beforeunload', function blockReload(event) {
      if (!event.isTrusted) return;
      window.removeEventListener('beforeunload', blockReload);
      event.preventDefault();
      event.returnValue = '';
    }));
    const [dialogType] = await Promise.all([
      page.waitForEvent('dialog').then(async dialog => {
        await dialog.dismiss();
        return dialog.type();
      }),
      button(page.getByRole('list', { name: '可切换的工作空间' }), workspaceName).click(),
    ]);
    assert.equal(dialogType, 'beforeunload');
    await switching.waitFor({ state: 'hidden' });
    await assertFocused(homeAccount);
    assert.equal(await page.locator('#root').evaluate(root => root.inert), false);
    assert.deepEqual(state.writes, [{ unitId: 2 }, { unitId: 1 }]);
    assert.deepEqual(state.errors, []);
    return { sharedParent: true, workspaceSwitch: true, unsavedSwitchBlocked: true,
      uploadSwitchBlocked: true, switchFailureRecovered: true, reloadCancelRecovered: true };
  } finally {
    await context.close();
  }
}

const header = page => page.locator('.mamage-header.is-project-detail');
const detailTitle = (page, name = albumName) => button(header(page), name);
const panel = page => header(page).getByRole('region', { name: '相册信息' });
const locationLink = (page, name) => panel(page).getByRole('link', { name, exact: true });
const positionsSince = (state, index = 0) => state.requests.slice(index).filter(record => positionRequest(record.endpoint));

async function pathCapture(page, label) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(artifacts, `header-path-${stage}-${label}.png`), animations: 'disabled' });
}

async function checkAncestorJourney(browser, base, viewport, images) {
  const { context, page, state, mobile } = await fixture(browser, base, viewport, images);
  try {
    await page.goto(base + '/?folder=sports');
    await button(page, `打开相册 ${albumName}`).click();
    const albumUrl = page.url();
    const title = detailTitle(page);
    await title.waitFor();
    const photo = page.locator('.detail-photo-item img').first();
    await photo.evaluate(img => img.decode());
    const start = state.requests.length;
    let clickCount = 0;
    const click = async locator => { await locator.click(); clickCount++; };

    await click(title);
    if (pathBefore) {
      await panel(page).getByText(`${workspaceName} / ${parentName} / ${middleName} / ${folderName}`, { exact: true }).waitFor();
      assert.equal(await panel(page).getByRole('link').count(), 0);
    } else {
      const expected = [
        [workspaceName, '/'], [parentName, '/?folder=term'],
        [middleName, '/?folder=meet'], [folderName, '/?folder=sports'],
      ];
      await locationLink(page, folderName).waitFor();
      assert.deepEqual(await panel(page).getByRole('link').evaluateAll(links =>
        links.map(link => [link.textContent, link.getAttribute('href')])), expected);
      await assertExpandedAlbumTitle(header(page), mobile);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    const expand = positionsSince(state, start);
    assert.equal(expand.length, pathBefore ? 1 : 0);
    await pathCapture(page, `${viewport.width}-position`);
    if (pathBefore) {
      await click(button(header(page), '返回上一页'));
      await page.waitForURL(base + '/?folder=sports');
      await click(button(page.getByRole('navigation', { name: '当前位置', exact: true }), middleName));
    } else {
      await click(locationLink(page, middleName));
    }
    await page.waitForURL(base + '/?folder=meet');
    await page.getByRole('heading', { name: new RegExp(middleName), level: 1 }).waitFor();
    const toAncestor = clickCount;
    const siblingButton = button(page, `打开相册 ${otherAlbumName}`);
    await siblingButton.waitFor();
    await pathCapture(page, `${viewport.width}-ancestor`);
    await click(siblingButton);
    await page.waitForURL(url => url.searchParams.get('projectId') === '2');
    await detailTitle(page, otherAlbumName).waitFor();
    const journey = positionsSince(state, start);

    if (!pathBefore) {
      await page.goBack();
      await page.waitForURL(base + '/?folder=meet');
      await page.goBack();
      await page.waitForURL(albumUrl);
      await title.waitFor();
      await assertExpanded(title, false);
      const again = state.requests.length;
      await title.click();
      await locationLink(page, middleName).waitFor();
      assert.deepEqual(positionsSince(state, again), []);
    }
    assert.deepEqual(state.errors, []);
    return { width: viewport.width, toAncestor, toSiblingAlbum: clickCount, expand, journey };
  } finally {
    await context.close();
  }
}

async function checkLocationRecovery(browser, base, images) {
  const { context, page, state } = await fixture(browser, base, sizes[3], images);
  try {
    await page.goto(base + '/?folder=sports&projectId=1');
    const title = detailTitle(page);
    await title.waitFor();
    assert.deepEqual(positionsSince(state), []);
    state.failLocation = 1;
    await title.click();
    if (pathBefore) {
      await panel(page).getByText(/文件夹名称暂不可用/).waitFor();
      await title.click();
      await title.click();
      await panel(page).getByText(/文件夹名称暂不可用/).waitFor();
      assert.equal(positionsSince(state).length, 1);
      await pathCapture(page, '1440-location-failure');
      return { requests: positionsSince(state), linksAfterReopening: await panel(page).getByRole('link').count() };
    }
    const retry = button(panel(page), '重试');
    await retry.waitFor();
    await pathCapture(page, '1440-location-failure');
    await retry.press('Enter');
    await locationLink(page, folderName).waitFor();
    await assertFocused(panel(page));
    assert.deepEqual(positionsSince(state).map(record => record.status), [500, 200]);
    assert.ok(positionsSince(state).every(record => record.scope === '1'));
    await title.click();
    await title.click();
    await locationLink(page, folderName).waitFor();
    assert.equal(positionsSince(state).length, 2);

    await page.reload();
    await title.waitFor();
    const start = state.requests.length;
    state.locationDelay = 900;
    await title.click();
    await panel(page).getByRole('status').waitFor();
    await title.click();
    await title.click();
    await locationLink(page, folderName).waitFor();
    assert.equal(positionsSince(state, start).length, 1);

    await page.reload();
    await title.waitFor();
    state.failLocation = 1;
    const reopen = state.requests.length;
    await title.click();
    await retry.waitFor();
    await title.click();
    await title.click();
    await locationLink(page, folderName).waitFor();
    assert.deepEqual(positionsSince(state, reopen).map(record => record.status), [500, 200]);
    assert.deepEqual(state.errors, []);
    return { explicitRetry: positionsSince(state).slice(0, 2), rapidReopen: positionsSince(state, start).slice(0, 1),
      retryOnReopen: positionsSince(state, reopen) };
  } finally {
    await context.close();
  }
}

async function checkLocationEntries(browser, base, images) {
  const { context, page, state } = await fixture(browser, base, sizes[1], images);
  try {
    await page.goto(base + '/?q=田径决赛');
    await page.getByRole('link', { name: /定位田径决赛.jpg/ }).click();
    await page.waitForURL(url => url.searchParams.get('projectId') === '1');
    const fromSearch = page.url();
    const title = detailTitle(page);
    await title.click();
    await locationLink(page, folderName).waitFor();
    await locationLink(page, '校报专题').waitFor();
    assert.equal(await locationLink(page, middleName).getAttribute('href'), '/?folder=meet');
    await pathCapture(page, '390-search-entry');
    await locationLink(page, middleName).click();
    await page.waitForURL(base + '/?folder=meet');
    await page.goBack();
    await page.waitForURL(fromSearch);
    await title.waitFor();
    await page.goBack();
    await page.waitForURL(url => url.searchParams.get('q') === '田径决赛');

    await page.goto(base + '/?projectId=1&folder=unknown&q=田径决赛&focusPhotoId=101');
    await title.click();
    await locationLink(page, folderName).waitFor();
    assert.equal(await locationLink(page, folderName).getAttribute('href'), '/?folder=sports');
    assert.equal(await panel(page).getByText('unknown').count(), 0);
    const directPayload = positionsSince(state).filter(record => record.endpoint === locationEndpoint + '1').at(-1);
    assert.ok(directPayload.bytes < 1024);

    await page.goto(base + '/?projectId=3');
    await detailTitle(page, rootAlbumName).click();
    assert.equal(await locationLink(page, workspaceName).getAttribute('href'), '/');
    assert.equal(await panel(page).getByRole('link').count(), 1);
    await locationLink(page, workspaceName).click();
    await page.waitForURL(base + '/');

    await page.goto(base + '/?projectId=4');
    await detailTitle(page, sharedOnlyName).click();
    assert.equal(await locationLink(page, '与我共享').getAttribute('href'), '/?view=shared');

    await page.goto(base + '/?projectId=5');
    await detailTitle(page, folderOnlyName).click();
    assert.equal(await locationLink(page, middleName).getAttribute('href'), '/?sharedFolder=5');
    assert.equal(await locationLink(page, folderName).getAttribute('href'), '/?sharedFolder=5&sharedPath=sports');

    state.injectOutsideBranch = true;
    await page.goto(base + '/?sharedFolder=5&sharedPath=outer&projectId=1');
    await title.click();
    await locationLink(page, folderName).waitFor();
    const sharedRead = positionsSince(state).at(-1);
    assert.deepEqual(sharedRead.params, { shareId: '5' });
    assert.equal(await locationLink(page, middleName).getAttribute('href'), '/?sharedFolder=5');
    assert.equal(await locationLink(page, folderName).getAttribute('href'), '/?sharedFolder=5&sharedPath=sports');
    assert.ok(!(await panel(page).innerText()).includes(outerName));
    assert.equal(await panel(page).getByRole('link').count(), 2);
    await pathCapture(page, '390-shared-scope');
    const start = state.requests.length;
    await locationLink(page, middleName).click();
    await page.waitForURL(base + '/?sharedFolder=5');
    await page.getByRole('heading', { name: middleName, exact: true }).waitFor();
    assert.equal(await page.getByText(outerName, { exact: true }).count(), 0);
    assert.ok(!state.requests.slice(start).some(({ endpoint }) =>
      endpoint === '/api/album-desktop' || endpoint === '/api/projects/list'));
    const sharedDestination = positionsSince(state, start);
    await button(page, `打开相册 ${otherAlbumName}`).click();
    await detailTitle(page, otherAlbumName).click();
    await locationLink(page, middleName).waitFor();
    assert.equal(await panel(page).getByRole('link').count(), 1);
    assert.deepEqual(positionsSince(state, start), sharedDestination);
    await page.goBack();
    await page.waitForURL(base + '/?sharedFolder=5');
    await page.goBack();
    await page.waitForURL(base + '/?sharedFolder=5&sharedPath=outer&projectId=1');

    state.denyShare = true;
    await page.goto(base + '/?sharedFolder=5&sharedPath=outer&projectId=1');
    await title.click();
    await button(panel(page), '重试').waitFor();
    assert.equal(await panel(page).getByRole('link').count(), 0);
    assert.ok(!(await panel(page).innerText()).includes(outerName));

    const readOnly = state.requests.length;
    await page.goto(base + '/demo?projectId=3');
    await detailTitle(page, rootAlbumName).click();
    assert.equal(await locationLink(page, 'MaMage 图库').getAttribute('href'), '/demo');
    await page.goto(base + publicPath);
    await page.getByRole('heading', { name: middleName, exact: true }).waitFor();
    await button(page, `打开文件夹 ${folderName}`).click();
    await page.waitForURL(base + publicPath + '?sharedPath=sports');
    await button(page, `打开相册 ${albumName}`).click();
    await page.getByRole('heading', { name: albumName, exact: true }).waitFor();
    await button(page, '返回文件夹').click();
    await page.waitForURL(base + publicPath + '?sharedPath=sports');
    assert.deepEqual(positionsSince(state, readOnly), []);
    assert.deepEqual(state.errors, []);
    return { directPayload, sharedRead, sharedDestination, searchBack: true, multiplePaths: true,
      sharedRoot: true, inferredShare: true, deniedShare: true, demoAndPublicFolder: true };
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
    const sheet = process.env.ALBUM_HEADER_PHOTO_SHEET;
    const images = await Promise.all(colors.map((background, index) => sheet ?
      sharp(sheet).extract({ width: 512, height: 512, left: (index % 3) * 512, top: Math.floor(index / 3) * 512 })
        .jpeg({ quality: 90 }).toBuffer() :
      sharp({ create: { width: 640, height: 480, channels: 3, background } }).jpeg().toBuffer()));
    const viewports = [];
    const chosen = pathCheck ? [sizes[1], sizes[3]] : sizes;
    for (const viewport of chosen) viewports.push(await (pathCheck ? checkAncestorJourney : checkViewport)(browser, base, viewport, images));
    const results = { stage, viewports };
    if (!before && !pathBefore) results.directEntries = await checkDirectEntries(browser, base, images);
    if (pathCheck) {
      results.recovery = await checkLocationRecovery(browser, base, images);
      if (!pathBefore) results.entries = await checkLocationEntries(browser, base, images);
    } else if (!before) {
      results.darkMobileDetails = await checkDarkMobileDetails(browser, base, images);
      results.glassNavigation = await checkHeaderGlassNavigation(browser, base, images);
      results.desktopAlignment = await checkDesktopHeaderAlignment(browser, base, images);
    }
    await fs.writeFile(path.join(artifacts, `${pathCheck ? 'header-path' : 'header'}-${stage}-metrics.json`),
      JSON.stringify(results, null, 2) + '\n');
    console.log(JSON.stringify(results));
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
