const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');

const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const artifacts = path.resolve(process.env.STATION_FIND_ARTIFACTS || path.join(__dirname, '../../../.local/pro-ux'));
const before = process.argv.includes('--before');
const stage = before ? 'before' : 'after';
const dist = path.resolve(process.env.STATION_FIND_DIST || path.join(artifacts, `station-find-${stage}-build`));
const sharedPrefix = '校园开放日系列报道摄影素材';
const targetFilename = 'DSC_验证_0184.JPG';
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 640 }];
const albums = [
  { id: 1, title: sharedPrefix + ' · 主会场' },
  { id: 2, title: '秋季志愿服务活动 · 校园巡访' },
  { id: 3, title: sharedPrefix + ' · 分会场采访' },
].map(album => ({ ...album, name: album.title, projectName: album.title, unitId: 1, adminId: 7,
  canEdit: true, coverThumbUrl: `/fixture/${album.id}01.jpg`, eventDate: '2026-11-24' }));
const sources = new Map(albums.map(album => [album.id, Array.from({ length: 64 }, (_, index) => {
  const id = album.id * 100 + index + 1;
  return {
    id, projectId: album.id, unitId: 1, photographerId: 7, photographerName: '合成夹具',
    type: index === 0 && album.id === 2 ? 'video' : 'normal', aiStatus: 'done',
    title: id === 356 ? '分会场采访合影' : `现场记录 ${id}`,
    originalFilename: id === 356 ? targetFilename : id === 201 ? 'CAM_201.mp4' : `CAM_${id}.jpg`,
    description: id === 356 ? '采访现场合影' : '',
    url: `/fixture/${id}${index === 0 && album.id === 2 ? '.mp4' : '.jpg'}`,
    thumbUrl: `/fixture/${id}.jpg`, width: 480, height: 320,
  };
})]));
const target = sources.get(3).find(item => item.id === 356);
const all = [...sources.values()].flat();
const destination = { id: 9, name: '终稿备选', unitId: 1, unitName: '校园摄影部', date: '2026-11-26' };
const button = (root, name) => root.getByRole('button', { name, exact: true });

async function assetServer() {
  await fs.access(path.join(dist, 'index.html'));
  const colors = ['#437a8a', '#a07552', '#638676'];
  // Locally generated geometric JPEGs with a visible ID, independent of file metadata.
  const images = new Map(await Promise.all(all.map(async ({ id, projectId }) => {
    const color = colors[projectId - 1];
    const x = 118 + id % 6 * 31;
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320">
      <path fill="#e7dccc" d="M0 0h480v320H0z"/>
      <path fill="${color}" d="M0 229l135-115 85 72 108-111 152 145v100H0z"/>
      <circle cx="${x}" cy="86" r="35" fill="#e9a767"/>
      <path fill="#243c45" d="M0 257l166-39 101 63 213-52v91H0z"/>
      <text x="240" y="255" fill="#fff" text-anchor="middle" font-size="52" font-family="sans-serif" font-weight="bold">${id}</text>
    </svg>`);
    return [id, await sharp(svg).jpeg().toBuffer()];
  })));
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://fixture.test').pathname;
    const image = pathname.match(/^\/fixture\/(\d+)\.jpg$/);
    if (image && images.has(Number(image[1]))) {
      return res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(images.get(Number(image[1])));
    }
    if (pathname === '/api/photos/zip') {
      return res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="station.zip"' })
        .end(Buffer.from('PK-synthetic-station-download'));
    }
    const file = path.resolve(dist, pathname === '/' ? 'index.html' : pathname.slice(1));
    try {
      if (!file.startsWith(dist + path.sep)) throw new Error('Outside fixture directory');
      const body = await fs.readFile(file);
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

async function fixture(browser, base, viewport, canCopy = true) {
  const context = await browser.newContext({
    viewport, isMobile: viewport.width < 500, hasTouch: viewport.width < 500, deviceScaleFactor: 1,
    locale: 'zh-CN', reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  const state = { unit: 1, lookups: [], attempts: [], writes: [], errors: [], pack: [], zipTickets: [], sourceReads: [], deniedProjects: new Set() };
  await context.addInitScript(() => {
    localStorage.setItem('mamage_jwt_token', 'isolated-station-fixture');
    localStorage.setItem('mamage-entry-pref', 'public');
    Object.defineProperty(window, 'isSecureContext', { value: false });
  });
  await context.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    const endpoint = url.pathname;
    if (url.origin !== base) return route.abort();
    if (!endpoint.startsWith('/api/') || endpoint === '/api/photos/zip') return route.continue();
    const albumId = Number(endpoint.match(/^\/api\/projects\/(\d+)$/)?.[1]);
    const photos = sources.get(albumId);
    const album = albums.find(item => item.id === albumId);
    let data = {};
    if (endpoint === '/api/users/me') data = { id: 7, name: '摄影编辑', role: canCopy ? 'admin' : 'viewer', activeUnitId: state.unit,
      permissions: ['projects.view', 'photos.view', ...(canCopy ? ['upload.photo'] : [])] };
    else if (endpoint === '/api/workspaces') data = { enabled: true, activeUnitId: state.unit,
      units: [{ id: state.unit, name: '校园摄影部', role: canCopy ? 'manager' : 'viewer' }] };
    else if (album) {
      state.sourceReads.push(albumId);
      if (state.deniedProjects.has(albumId)) return route.fulfill({ status: 403, json: { error: 'forbidden' } });
      data = { ...album, count: photos.length, photos };
    } else if (endpoint === '/api/projects/list') data = { list: albums, total: albums.length, hasMore: false };
    else if (endpoint === '/api/album-desktop') data = { albums, groups: [], sharedAlbums: [],
      preferences: { pins: [], recentItems: [], colors: {} }, scope: { userId: 7, unitId: 1 }, workspaceRevision: 1, userRevision: 1 };
    else if (endpoint === '/api/projects/import-status') data = { statuses: {} };
    else if (endpoint === '/api/photos/station-items') {
      const { photoIds } = req.postDataJSON();
      state.lookups.push(photoIds);
      assert.equal(req.method(), 'POST');
      assert.equal(req.headers()['x-mamage-unit-id'], String(state.unit));
      assert.ok(photoIds.length <= 200);
      if (state.deniedProjects.size) return route.fulfill({ status: 403, json: { error: 'UNIT_FORBIDDEN' } });
      const permitted = new Set(state.unit === 1 ? [101, 102, 103] : [104]);
      data = { items: photoIds.filter(id => permitted.has(id)).map(id => ({
        id, mediaType: id === 102 ? 'video' : 'image', originalFilename: `本组素材-${id}.${id === 102 ? 'mp4' : 'jpg'}`,
        url: `/fixture/${id}.jpg`, thumbUrl: `/fixture/${id}.jpg`,
      })).reverse() };
    }
    else if (endpoint === '/api/photos/album-transfer-targets') {
      const photoIds = url.searchParams.get('photoIds').split(',').map(Number);
      state.attempts.push(photoIds);
      data = { albums: [destination], availablePhotoIds: photoIds };
    } else if (endpoint === '/api/photos/album-transfer' && req.method() === 'POST') {
      const { mode, photoIds, targetProjectId } = req.postDataJSON();
      state.writes.push({ mode, photoIds, targetProjectId });
      data = { mode, photoIds: photoIds.map(id => id + 10000), targetProjectId };
    } else if (endpoint === '/api/photos/video-downloads/summary') {
      const { photoIds } = req.postDataJSON();
      state.pack.push(photoIds);
      data = { items: photoIds.map(id => ({ id, name: `${id}.jpg`, size: 1024 })),
        totalBytes: 1024 * photoIds.length, unknownSizeCount: 0,
        mediaCounts: { videos: 1, photos: photoIds.length - 1 }, zipName: '中转站.zip' };
    } else if (endpoint === '/api/photos/zip-ticket') {
      state.zipTickets.push(req.postDataJSON());
      data = { ticket: 'station-fixture' };
    } else if (endpoint === '/api/photos/zip-direct') data = { jobs: [] };
    else if (endpoint === '/api/favorites') data = { favorites: [] };
    else if (req.method() !== 'GET') {
      state.errors.push(`Unexpected request: ${req.method()} ${endpoint}`);
      return route.fulfill({ status: 405, json: {} });
    }
    return route.fulfill({ json: data });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(9000);
  page.on('pageerror', error => state.errors.push(error.message));
  return { context, page, state };
}

const launcher = page => page.locator('.station-launcher');
const panel = page => launcher(page).locator('.station-panel');
const rows = page => panel(page).locator('.transfer-media-item');

async function openPreview(page) {
  await launcher(page).getByTitle('中转站', { exact: true }).click();
  await page.getByTitle('展开中转预览').click();
  await panel(page).locator('.transfer-preview-panel').waitFor();
}

async function storedIds(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1') || '[]').map(item => item.id));
}

async function collect(page, base, selectedAlbums = albums) {
  for (const album of selectedAlbums) {
    await page.goto(`${base}/?projectId=${album.id}`);
    const count = (await storedIds(page)).length;
    await page.locator('.detail-photo-item').first().waitFor();
    await button(page, '选择').click();
    await button(page, '全选').click();
    await launcher(page).getByTitle('中转站', { exact: true }).click();
    await page.getByTitle('存入当前选择').click();
    await page.waitForFunction(expected => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1') || '[]').length === expected,
      count + sources.get(album.id).length);
  }
}

async function screenshot(page, label, width) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(artifacts, `station-find-${stage}-${width}-${label}.png`), animations: 'disabled' });
}

function scrollMetrics(row) {
  return row.evaluate(node => {
    const scroll = node.closest('.transfer-preview-list') || node.closest('.station-panel');
    const target = node.getBoundingClientRect();
    const clip = scroll.getBoundingClientRect();
    return {
      scrollTop: Math.round(scroll.scrollTop),
      listViewportPx: scroll.clientHeight,
      listScrollRangePx: scroll.scrollHeight - scroll.clientHeight,
      targetBelowVisibleAreaPx: Math.max(0, Math.ceil(target.bottom - clip.top - scroll.clientTop - scroll.clientHeight)),
      horizontalOverflowPx: Math.max(scroll.scrollWidth - scroll.clientWidth,
        scroll.closest('.station-panel').scrollWidth - scroll.closest('.station-panel').clientWidth),
    };
  });
}

async function compare(browser, base, viewport) {
  const { context, page, state } = await fixture(browser, base, viewport);
  try {
    await collect(page, base);
    assert.deepEqual(await storedIds(page), all.map(photo => photo.id));
    // Open the preview on a different page from the collection.
    const readsBeforePreview = [...state.sourceReads];
    await page.goto(base);
    await openPreview(page);
    await rows(page).nth(191).waitFor({ state: 'attached' });
    assert.equal(await rows(page).count(), 192);
    const row = rows(page).filter({ has: page.locator(`img[src$="/${target.id}.jpg"]`) });
    const initial = await scrollMetrics(row);
    const slot = await row.evaluate(node => Array.from(node.parentElement.children).indexOf(node) + 1);
    assert.equal(slot, 184);
    assert.ok(initial.targetBelowVisibleAreaPx > 10000);
    if (!before) {
      await row.getByText(targetFilename, { exact: true }).waitFor({ state: 'attached' });
      assert.deepEqual(state.sourceReads, readsBeforePreview, 'New station entries carry their filename without reloading the source albums');
    }
    await screenshot(page, 'start', viewport.width);
    if (before) {
      const firstSource = await rows(page).first().locator('span').last().innerText();
      const targetSource = await row.locator('span').last().innerText();
      assert.equal(firstSource, targetSource);
      assert.equal(await panel(page).getByRole('searchbox').count(), 0);
      await row.scrollIntoViewIfNeeded();
      await page.waitForFunction(id => document.querySelector(`.transfer-media-item img[src$="/${id}.jpg"]`)?.naturalWidth > 0, target.id);
      await screenshot(page, 'target', viewport.width);
      return { viewport, items: 192, targetPosition: slot, initial, afterLocate: await scrollMetrics(row),
        renderedSourceForBothAlbums: targetSource, filenameVisible: (await row.innerText()).includes(targetFilename) };
    }
    return await verifyFind(page, state, viewport, row, initial, slot, base);
  } finally {
    await context.close();
  }
}

const searchBox = page => panel(page).getByRole('searchbox', { name: '查找相册名或文件名' });
const scope = (page, inside, outside) =>
  panel(page).getByText(`结果内勾选 ${inside} 张 · 结果外勾选 ${outside} 张`, { exact: true }).waitFor();

async function verifyFind(page, state, viewport, row, initial, slot, base) {
  const search = searchBox(page);
  const expectedBeforeCopy = all.map(photo => photo.id).filter(id => id !== 357);
  const sourceCounts = [...state.sourceReads];
  assert.deepEqual(sourceCounts.slice(-3).sort(), [1, 2, 3]);
  await search.fill('分会场采访');
  await panel(page).getByText('找到 64 / 192 项', { exact: true }).waitFor();
  assert.equal(await rows(page).count(), 64);
  assert.equal(await rows(page).first().getByText(albums[2].title, { exact: true }).count(), 1);
  await scope(page, 0, 100);
  assert.equal(await button(panel(page), '复制结果中勾选的 0 张到相册').isDisabled(), true);
  assert.equal(await row.getByRole('checkbox').isDisabled(), true);
  let middleScroll;
  if (viewport.width === 1440) {
    await row.scrollIntoViewIfNeeded();
    middleScroll = (await scrollMetrics(row)).scrollTop;
    assert.ok(middleScroll > 1000);
    const [searchBounds, panelBounds] = await Promise.all([search.boundingBox(), panel(page).boundingBox()]);
    assert.ok(searchBounds.y >= panelBounds.y && searchBounds.y + searchBounds.height <= panelBounds.y + panelBounds.height);
    assert.deepEqual(state.sourceReads, sourceCounts, 'Typing does not reread source albums');
    await screenshot(page, 'album-tail', viewport.width);
  }

  await search.fill('  DSC_验证_0184.jpg  ');
  await panel(page).getByText('找到 1 / 192 项', { exact: true }).waitFor();
  assert.equal(await rows(page).count(), 1);
  assert.deepEqual(await storedIds(page), all.map(photo => photo.id));
  const located = await scrollMetrics(row);
  assert.equal(located.scrollTop, 0);
  assert.equal(located.listScrollRangePx, 0);
  assert.equal(located.targetBelowVisibleAreaPx, 0);
  assert.equal(located.horizontalOverflowPx, 0);
  await page.waitForFunction(id => document.querySelector(`.transfer-media-item img[src$="/${id}.jpg"]`)?.naturalWidth > 0, target.id);
  await screenshot(page, 'target', viewport.width);
  await button(panel(page), '复制这张照片到相册').click();
  const exactDialog = page.getByRole('dialog', { name: '复制到相册', exact: true });
  await exactDialog.getByRole('radio', { name: /^终稿备选/ }).waitFor();
  assert.deepEqual(state.attempts, [[target.id]], 'Only the single search result is offered to the transfer dialog');
  await button(exactDialog, '取消').click();
  assert.ok(await search.isVisible(), 'Cancelling the destination dialog keeps the station search open');
  await scope(page, 0, 100);
  assert.equal(await search.inputValue(), '  DSC_验证_0184.jpg  ');

  await button(panel(page), '清空全部勾选').click();
  await scope(page, 0, 0);
  await row.getByRole('checkbox').check();
  await scope(page, 1, 0);
  await search.fill('CAM_201.mp4');
  await panel(page).getByText('找到 1 / 192 项', { exact: true }).waitFor();
  await rows(page).getByText('视频', { exact: true }).waitFor();
  assert.equal(await rows(page).getByRole('checkbox').count(), 0);
  assert.equal(await button(panel(page), '复制这张照片到相册').count(), 0);
  await scope(page, 0, 1);
  await search.fill('没有这份文件');
  await panel(page).getByText('找到 0 / 192 项', { exact: true }).waitFor();
  await panel(page).getByText('没有匹配的素材', { exact: true }).waitFor();
  await button(panel(page), '清除').click();
  assert.equal(await search.inputValue(), '');
  assert.equal(await search.evaluate(node => node === document.activeElement), true);
  assert.equal(await panel(page).getByRole('checkbox', { checked: true }).count(), 1);
  assert.equal(await row.getByRole('checkbox').isChecked(), true);
  await panel(page).getByLabel('选择复制批次').selectOption('100');

  await search.fill('验证_0184');
  await scope(page, 1, 90);
  const checkbox = row.getByLabel('选择第 184 项用于复制', { exact: true });
  await checkbox.uncheck();
  await scope(page, 0, 90);
  await checkbox.check();
  await scope(page, 1, 90);
  await screenshot(page, 'copy-scope', viewport.width);

  if (viewport.width === 1440) {
    const transfer = await page.evaluateHandle(() => new DataTransfer());
    await row.dispatchEvent('dragstart', { dataTransfer: transfer });
    assert.equal(await transfer.evaluate(data => JSON.parse(data.getData('application/x-mamage-photo')).id), target.id);
    await row.dispatchEvent('dragend', { dataTransfer: transfer });
    await transfer.dispose();
    await search.focus();
    await search.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
    assert.equal(await search.isVisible(), true);
    await search.press('Escape');
    await page.getByTitle('展开中转预览').waitFor();
    const menu = page.getByRole('menu', { name: '中转站操作', exact: true });
    await page.waitForFunction(() => document.activeElement?.closest('.transfer-station-menu'));
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    assert.equal(await launcher(page).getByTitle('中转站', { exact: true }).evaluate(node => node === document.activeElement), true);
    await openPreview(page);
    assert.equal(await search.inputValue(), '');
    assert.equal(await panel(page).getByRole('checkbox', { checked: true }).count(), 91);
  }

  const sibling = viewport.width === 1440 ? await page.context().newPage() : null;
  if (sibling) {
    await sibling.goto(base);
    await openPreview(sibling);
    await searchBox(sibling).fill('CAM_357');
    await panel(sibling).getByText('找到 1 / 192 项', { exact: true }).waitFor();
  }
  await search.fill('CAM_357');
  await panel(page).getByText('找到 1 / 192 项', { exact: true }).waitFor();
  const remove = button(rows(page), '移出中转站');
  if (viewport.width === 1440) {
    await remove.press('Enter');
    assert.equal(await search.evaluate(node => node === document.activeElement), true);
  } else {
    await remove.tap();
  }
  await panel(page).getByText('找到 0 / 191 项', { exact: true }).waitFor();
  assert.deepEqual(await storedIds(page), expectedBeforeCopy);
  if (sibling) {
    await panel(sibling).getByText('找到 0 / 191 项', { exact: true }).waitFor();
    await sibling.close();
  }

  await search.fill(targetFilename);
  await scope(page, 1, 89);
  await button(panel(page), '复制结果中勾选的 1 张到相册').click();
  const dialog = page.getByRole('dialog', { name: '复制到相册', exact: true });
  await dialog.getByRole('radio', { name: /^终稿备选/ }).check();
  assert.equal(await button(dialog, '移动').count(), 0);
  await button(dialog, '复制 1 张照片').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(state.attempts, [[target.id], [target.id]]);
  assert.deepEqual(state.writes, [{ mode: 'copy', photoIds: [target.id], targetProjectId: destination.id }]);
  assert.deepEqual(await storedIds(page), expectedBeforeCopy);

  if (viewport.width === 1440) {
    await panel(page).getByRole('region', { name: '照片转存回执' }).waitFor();
    assert.equal(await search.inputValue(), targetFilename, 'Copy keeps the station open at the same filtered results');
    await scope(page, 1, 89);
    await button(panel(page), '返回').click();
    const download = page.waitForEvent('download');
    await page.getByTitle('打包下载').click();
    const zip = await download;
    assert.equal(await zip.failure(), null);
    assert.deepEqual(await fs.readFile(await zip.path()), Buffer.from('PK-synthetic-station-download'));
    assert.deepEqual(state.pack, [expectedBeforeCopy]);
    assert.deepEqual(state.zipTickets.map(ticket => ticket.photoIds), [expectedBeforeCopy]);
  }
  assert.deepEqual(state.errors, []);
  return { viewport, items: 192, targetPosition: slot, initial, afterLocate: located,
    albumOnlyScrollTop: middleScroll, removedId: 357, copiedIds: state.writes[0].photoIds,
    checkedOutsideAtCopy: 89, packCount: state.pack[0]?.length };
}

async function verifyPermissions(browser, base) {
  const { context, page, state } = await fixture(browser, base, viewports[0], false);
  try {
    // Existing entries still work without the source album. The mock denies one filename lookup.
    await context.addInitScript(({ name, photoId }) => {
      if (localStorage.getItem('photo-transfer-selection:7:unknown:1')) return;
      localStorage.setItem('photo-transfer-selection:7:unknown:1', JSON.stringify([
        { id: photoId, url: '/fixture/356.jpg', projectId: 3, projectTitle: name },
        { id: '/fixture/101.jpg', url: '/fixture/101.jpg', title: '旧稿原图.jpg', source: '旧相册' },
      ]));
    }, { name: albums[2].title, photoId: target.id });
    state.deniedProjects.add(3);
    await page.goto(base);
    await openPreview(page);
    await searchBox(page).fill('分会场采访');
    await panel(page).getByText('找到 1 / 2 项 · 部分文件名不可用', { exact: true }).waitFor();
    await rows(page).getByText(`照片 #${target.id}`, { exact: true }).waitFor();
    assert.equal(await panel(page).getByRole('checkbox').count(), 0);
    assert.equal(await panel(page).getByRole('button', { name: /复制/ }).count(), 0);
    await searchBox(page).fill('旧稿原图');
    await rows(page).getByText('缺少图库编号', { exact: true }).waitFor();
    assert.equal(await rows(page).count(), 1);
    await button(rows(page), '移出中转站').click();
    await panel(page).getByText('找到 0 / 1 项 · 部分文件名不可用', { exact: true }).waitFor();
    assert.deepEqual(await storedIds(page), [target.id]);
    assert.deepEqual(state.lookups, [[target.id]]);
    assert.ok(!state.sourceReads.includes(3), 'no full album read for one missing filename');
    assert.deepEqual(state.attempts, []);
    assert.deepEqual(state.errors, []);
    return { permissions: '无上传权限可查找和移出，无法勾选或复制；来源读取 403 可继续按相册查找；旧暂存标题可查找' };
  } finally {
    await context.close();
  }
}

async function verifyRecovery(browser, base) {
  const { context, page, state } = await fixture(browser, base, viewports[0]);
  const ids = Array.from({ length: 205 }, (_, i) => 101 + i);
  const old = ids.map(id => ({ id, title: '不显示的旧版标题', originalFilename: '旧文件.jpg', url: '/fixture/old.jpg' }));
  try {
    await context.addInitScript(previous => {
      if (!localStorage.getItem('photo-transfer-selection:7')) localStorage.setItem('photo-transfer-selection:7', JSON.stringify(previous));
    }, old);
    let previewLoads = 0;
    await page.route(/\/bundle\.station-preview\.[\w-]+\.js$/, route =>
      ++previewLoads === 1 ? route.abort() : route.continue());
    await page.goto(base);
    await launcher(page).getByTitle('中转站', { exact: true }).click();
    assert.equal(previewLoads, 0, 'opening actions does not load the preview');
    await page.getByTitle('展开中转预览').click();
    await panel(page).getByText('中转预览加载失败').waitFor();
    assert.deepEqual(state.lookups, []);
    await button(panel(page), '重试').click();
    await panel(page).locator('.transfer-preview-panel').waitFor();
    assert.equal(previewLoads, 2);
    const find = button(panel(page), '找回旧选择');
    const recover = button(panel(page), '存入本组');
    assert.equal(await rows(page).count(), 0);
    assert.deepEqual(state.lookups, []);
    await find.click();
    await recover.waitFor();
    assert.deepEqual(state.lookups.map(batch => batch.length), [200, 5]);
    assert.equal(await rows(page).count(), 0, 'review never imports silently');
    assert.doesNotMatch(await panel(page).innerText(), /不显示的旧版标题|旧文件/);
    await button(panel(page), '取消').click();
    assert.deepEqual(await storedIds(page), []);
    await find.click();
    await recover.click();
    await rows(page).getByText('本组素材-102.mp4').waitFor();
    assert.deepEqual(await storedIds(page), [101, 102, 103]);
    assert.deepEqual(state.lookups.at(-1), [101, 102, 103], 'recheck approved subset immediately before saving');
    assert.doesNotMatch(await panel(page).innerText(), /旧文件|104/);
    state.unit = 2;
    await page.reload();
    await openPreview(page);
    assert.equal(await rows(page).count(), 0, 'another unit starts with a separate station');
    assert.doesNotMatch(await panel(page).innerText(), /本组素材/);
    await find.click();
    await recover.click();
    await rows(page).getByText('本组素材-104.jpg').waitFor();
    assert.equal(await rows(page).count(), 1);
    assert.deepEqual(await storedIds(page), [101, 102, 103], 'first station survives the switch');
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7'))), old);
    state.unit = 1;
    await page.reload();
    await openPreview(page);
    assert.equal(await rows(page).count(), 3);
    assert.deepEqual(state.errors, []);
    return { previous: ids.length, units: 2, restored: [3, 1] };
  } finally { await context.close(); }
}

async function main() {
  await fs.mkdir(artifacts, { recursive: true });
  const server = await assetServer();
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    const base = `http://127.0.0.1:${server.address().port}`;
    const results = [];
    for (const viewport of viewports) results.push(await compare(browser, base, viewport));
    if (!before) results.push(await verifyPermissions(browser, base), await verifyRecovery(browser, base));
    const report = { stage, images: '本脚本生成的 192 个几何图形 JPEG，图内数字为图库编号', results };
    await fs.writeFile(path.join(artifacts, `station-find-${stage}-metrics.json`), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
