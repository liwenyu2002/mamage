const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');
const { gzipSync } = require('node:zlib');

const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const artifacts = path.resolve(process.env.ALBUM_TRANSFER_ARTIFACTS || path.join(__dirname, '../../../.local/pro-ux'));
const before = process.argv.includes('--before');
const screenshots = !process.argv.includes('--no-screenshots');
const dist = path.resolve(process.env.ALBUM_TRANSFER_DIST || path.join(artifacts,
  `album-transfer-dist-${before ? 'before' : 'after'}`));
const sourceName = '校园开放日 · 摄影组现场素材';
const longName = '校园开放日纪实 / 主会场与分会场 / 志愿服务及现场采访 / 摄影组媒体归档终稿';
const sharedUnit = '党委宣传部 / 校园融媒体中心 / 摄影与影像档案组';
const targets = [
  { id: 9, name: longName, unitName: '校园摄影部', unitId: 1, date: '2026-11-24', shared: false },
  { id: 10, name: longName, unitName: sharedUnit, unitId: 2, date: '2026-11-24', shared: true },
  { id: 11, name: '校园开放日 · 人物专访', unitName: sharedUnit, unitId: 2, date: '2026-11-25', shared: true },
  { id: 12, name: '毕业典礼 · 全景与合影', unitName: '校园摄影部', unitId: 1, date: '2026-06-18', shared: false },
  { id: 13, name: '迎新特刊 · 封面备选', unitName: '校园摄影部', unitId: 1, date: '2026-09-01', shared: false },
  { id: 14, name: '运动会 · 赛场归档', unitName: '校园摄影部', unitId: 1, date: '2026-10-20', shared: false },
  { id: 15, name: '图书馆 · 读书月纪实', unitName: '校园摄影部', unitId: 1, date: '2026-04-29', shared: false },
];
const seedPhotos = Array.from({ length: 6 }, (_, index) => ({
  id: 101 + index, projectId: 1, unitId: 1, photographerId: 7, aiStatus: 'done',
  title: index === 5 ? '志愿服务现场.jpg' : `开放日照片 ${index + 1}.jpg`, type: 'normal',
  url: `/api/image/${index}.jpg`, thumbUrl: `/api/image/${index}.jpg`, width: 640, height: 480,
}));
const video = { ...seedPhotos[0], id: 200, title: '现场视频.mp4', type: 'video', mediaType: 'video' };
const sizes = [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 640 }];

async function assetServer() {
  await fs.access(path.join(dist, 'index.html'));
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://fixture.test').pathname;
    const filename = pathname === '/' ? 'index.html' : pathname.slice(1);
    const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
    try {
      const file = path.resolve(dist, filename);
      if (!file.startsWith(dist + path.sep)) throw new Error('Outside fixture directory');
      const body = await fs.readFile(file);
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

async function fixture(browser, base, viewport, images, { station = false, canMove = true, large = false } = {}) {
  const context = await browser.newContext({
    viewport, isMobile: viewport.width < 500, hasTouch: viewport.width < 500,
    deviceScaleFactor: 1, locale: 'zh-CN', reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  const photos = large ? Array.from({ length: 103 }, (_, index) => ({
    ...seedPhotos[index % seedPhotos.length], id: 1001 + index,
  })) : seedPhotos;
  const state = { photos: [...photos, video], targets, unavailable: large ? [] : [106], reads: [], writes: [], errors: [],
    destinationPhotos: {}, albumChecks: [], destinationReads: [], committedTransfers: new Map() };
  const actor = { id: 7, name: '摄影编辑', role: 'admin', activeUnitId: 1, metadataEditScope: 'own', photoDeleteScope: 'unit',
    permissions: ['projects.view', 'photos.view', 'photos.edit', 'upload.photo', ...(canMove ? ['photos.delete'] : [])] };
  const album = { id: 1, name: sourceName, title: sourceName, unitId: 1, adminId: 7,
    canEdit: true, coverThumbUrl: '/api/image/0.jpg', createdAt: '2026-11-24' };
  await context.addInitScript(items => {
    localStorage.setItem('mamage_jwt_token', 'isolated-transfer-fixture');
    if (items.length) localStorage.setItem('photo-transfer-selection:7:unknown:1', JSON.stringify(items));
  }, station ? seedPhotos.slice(0, 2) : []);
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const endpoint = url.pathname;
    if (url.origin !== base) return route.abort();
    if (!endpoint.startsWith('/api/')) return route.continue();
    if (endpoint.startsWith('/api/image/')) {
      const index = Number(path.basename(endpoint, '.jpg'));
      return route.fulfill({ contentType: 'image/jpeg', body: images[index] || images[0] });
    }
    if (endpoint === '/api/photos/album-transfer-targets') {
      const ids = url.searchParams.get('photoIds').split(',').map(Number);
      state.reads.push({ ids, sourceAvailability: url.searchParams.get('sourceAvailability') });
      return (async () => {
        if (state.waitForTargets) await state.waitForTargets;
        if (state.loadError) return route.fulfill({ status: 403, json: { error: state.loadError } });
        const availablePhotoIds = ids.filter(id => !state.unavailable.includes(id));
        return route.fulfill({ json: { albums: availablePhotoIds.length ? state.targets : [], availablePhotoIds } });
      })();
    }
    if (endpoint === '/api/photos/album-transfer' && request.method() === 'POST') {
      const payload = request.postDataJSON();
      state.writes.push(payload);
      return (async () => {
        if (state.waitForSubmit) await state.waitForSubmit;
        if (state.submitError) return route.fulfill({ status: state.submitError.status, json: { error: state.submitError.code } });
        const { mode, photoIds, targetProjectId, clientRequestId } = payload;
        if (!state.committedTransfers.has(clientRequestId)) {
          const copiedIds = mode === 'move' ? photoIds : photoIds.map(id => id + 10000);
          state.destinationPhotos[targetProjectId] = [
            { ...seedPhotos[0], id: 2099, projectId: targetProjectId, title: '相册中原有的照片.jpg' },
            ...copiedIds.map((id, index) => ({ ...seedPhotos[index % seedPhotos.length],
              id, projectId: targetProjectId, title: `本批照片 ${index + 1}.jpg` })),
          ];
          if (mode === 'move') state.photos = state.photos.filter(photo => !photoIds.includes(photo.id));
          state.committedTransfers.set(clientRequestId, { mode, photoIds: copiedIds, targetProjectId });
        }
        const result = state.committedTransfers.get(clientRequestId);
        return route.fulfill(state.transferResponse?.(result) || { json: result });
      })();
    }
    if (request.method() !== 'GET') {
      state.errors.push(`Unexpected fixture request: ${request.method()} ${endpoint}`);
      return route.fulfill({ status: 405, json: {} });
    }
    let data = {};
    if (endpoint === '/api/users/me') data = actor;
    else if (endpoint === '/api/workspaces') data = { enabled: true, activeUnitId: 1, units: [{ id: 1, name: '校园摄影部', role: 'manager' }] };
    else if (endpoint === '/api/projects/1') data = { ...album, count: state.photos.length, images: state.photos };
    else if (endpoint === '/api/projects/1/sharing-status') data = { sharing: null };
    else if (/^\/api\/projects\/\d+(\/sharing-status)?$/.test(endpoint)) {
      const target = state.targets.find(entry => entry.id === Number(endpoint.split('/')[3]));
      const unit = request.headers()['x-mamage-unit-id'];
      if (endpoint.endsWith('/sharing-status')) {
        state.albumChecks.push({ id: target?.id, unit });
        if (state.checkStatus) return route.fulfill({ status: state.checkStatus, json: { error: 'PROJECT_NOT_FOUND' } });
        if (state.unknownAccess) return route.fulfill({ json: {} });
        data = { sharing: target?.shared ? { direction: 'received', mode: 'collaborate', originLabel: target.unitName } : null };
        if (state.revokeAfterCheck) {
          state.checkStatus = state.detailStatus = state.revokeAfterCheck;
          state.revokeAfterCheck = null;
        }
      } else {
        state.destinationReads.push({ id: target?.id, unit });
        if (state.waitForDetails) return state.waitForDetails.then(() =>
          route.fulfill({ status: state.detailStatus, json: { error: 'PROJECT_NOT_FOUND' } }));
        if (unit !== '1' || state.detailStatus) return route.fulfill({ status: state.detailStatus || 403, json: { error: 'PROJECT_NOT_FOUND' } });
        const photos = state.destinationPhotos[target?.id] || [];
        data = { ...target, title: target?.name, adminId: target?.shared ? 22 : 7, canEdit: true,
          photos, photoIds: photos.map(photo => photo.id), count: photos.length };
      }
    }
    else if (endpoint === '/api/projects/search') data = { albums: state.searchAlbums || [], hasMore: false };
    else if (endpoint === '/api/album-desktop') data = { albums: [album], groups: [], sharedAlbums: [],
      preferences: { pins: [], recentItems: [], colors: {} }, scope: { userId: 7, unitId: 1 }, workspaceRevision: 1, userRevision: 1 };
    else if (endpoint === '/api/projects/import-status') data = { statuses: {} };
    else if (endpoint === '/api/favorites') data = { favorites: [] };
    return route.fulfill({ json: data });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => state.errors.push(error.message));
  return { context, page, state, photos };
}

const exact = (scope, name) => scope.getByRole('button', { name, exact: true });
const sharedRow = dialog => dialog.locator('.album-photo-transfer__album').filter({ hasText: longName }).filter({ hasText: sharedUnit });
const search = dialog => dialog.getByRole('searchbox');
const primary = dialog => dialog.locator('.mamage-modal-footer .mamage-button-primary');
const receipt = page => page.getByRole('region', { name: '照片转存回执' });
const review = page => exact(receipt(page), '查看目标相册');
const captureReceipt = async (page, name) => screenshots && page.screenshot({
  path: path.join(artifacts, `transfer-receipt-${name}.png`), animations: 'disabled',
});

async function checkDestination(page, state, projectId, photoId) {
  await page.waitForURL(url => url.searchParams.get('projectId') === String(projectId));
  const card = page.locator(`[data-photo-id="${photoId}"].is-photo-focused`);
  await card.waitFor();
  assert.deepEqual(state.destinationReads.at(-1), { id: projectId, unit: '1' });
  assert.equal(await page.locator('.is-photo-focused').count(), 1);
  assert.equal(await page.locator('.viewer-overlay').count(), 0);
  assert.equal(await card.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    return bounds.top < innerHeight && bounds.bottom > 0;
  }), true);
}

async function openAlbum(page, base) {
  if (base) await page.goto(base + '/?projectId=1');
  await page.locator('.detail-photo-item').first().waitFor();
  await exact(page, '选择').click();
  await exact(page, '全选').click();
  const trigger = exact(page, '转到相册');
  await trigger.click();
  return { dialog: page.getByRole('dialog', { name: '转到相册', exact: true }), trigger };
}

async function capture(page, dialog, stage, state, width) {
  await page.evaluate(() => document.fonts.ready);
  const result = await dialog.evaluate(node => {
    const body = node.querySelector('.mamage-modal-body');
    const footer = node.querySelector('.mamage-modal-footer');
    const row = node.querySelector('.album-photo-transfer__album:has(:checked)');
    const height = selector => Math.round(node.querySelector(selector)?.getBoundingClientRect().height || 0);
    return {
      viewport: [innerWidth, innerHeight],
      dialog: [Math.round(node.getBoundingClientRect().width), Math.round(node.getBoundingClientRect().height)],
      overflowX: Math.max(node.scrollWidth - node.clientWidth, body.scrollWidth - body.clientWidth,
        footer.scrollWidth - footer.clientWidth),
      bodyOverflowY: body.scrollHeight - body.clientHeight,
      rowHeight: Math.round(row.getBoundingClientRect().height),
      searchHeight: height('input[type=search]'),
      primaryHeight: height('.mamage-modal-footer .mamage-button-primary'),
      modeHeight: height('.album-photo-transfer__mode') || height('.album-photo-transfer__modes button'),
      listViewportHeight: Math.round(Math.max(0, Math.min(
        body.getBoundingClientRect().bottom, node.querySelector('.album-photo-transfer__list').getBoundingClientRect().bottom,
      ) - node.querySelector('.album-photo-transfer__list').getBoundingClientRect().top)),
      footerWithinViewport: footer.getBoundingClientRect().bottom <= innerHeight + 1,
      targetAboveAction: Boolean(
        footer.querySelector('.album-photo-transfer__destination')?.getBoundingClientRect().bottom
          <= footer.querySelector('.mamage-button-primary').getBoundingClientRect().top,
      ),
    };
  });
  if (screenshots) await page.screenshot({ path: path.join(artifacts, `transfer-receipt-dialog-${stage}-${state}-${width}.png`), animations: 'disabled' });
  return result;
}

async function measureAssets(paths, coldStartCount) {
  const bytes = await Promise.all(paths.map(async pathname => {
    const file = path.resolve(dist, pathname.slice(1));
    assert.ok(file.startsWith(dist + path.sep));
    return gzipSync(await fs.readFile(file), { level: 5 }).length;
  }));
  const total = requests => ({
    requests, gzipBytes: bytes.slice(0, requests).reduce((sum, size) => sum + size, 0),
  });
  return { coldStart: total(coldStartCount), transferOpen: total(bytes.length) };
}

async function compare(browser, base, images, viewport) {
  const { context, page, state } = await fixture(browser, base, viewport, images);
  try {
    const paths = [];
    const trackAsset = request => {
      const { origin, pathname } = new URL(request.url());
      if (origin === base && !pathname.startsWith('/api/') && /\.(js|css)$/.test(pathname)) paths.push(pathname);
    };
    page.on('request', trackAsset);
    await page.goto(base + '/?projectId=1');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.detail-photo-item img'))
      .some(img => img.naturalWidth > 0));
    await page.waitForLoadState('networkidle');
    const coldStartCount = paths.length;
    const { dialog } = await openAlbum(page);
    await sharedRow(dialog).waitFor();
    page.off('request', trackAsset);
    await sharedRow(dialog).getByRole('radio').check();
    assert.equal(await sharedRow(dialog).getByRole('radio').isChecked(), true);
    const copy = await capture(page, dialog, before ? 'before' : 'after', 'copy', viewport.width);
    await exact(dialog, '移动').click();
    const move = await capture(page, dialog, before ? 'before' : 'after', 'move', viewport.width);
    if (!before) for (const result of [copy, move]) {
      assert.deepEqual(result.viewport, [viewport.width, viewport.height]);
      assert.equal(result.overflowX, 0);
      assert.equal(result.footerWithinViewport, true);
      assert.equal(result.targetAboveAction, true);
      assert.ok(Math.min(result.rowHeight, result.searchHeight, result.modeHeight) >= 44);
      assert.ok(result.primaryHeight >= (viewport.width < 500 ? 44 : 40));
      assert.match(await dialog.locator('.album-photo-transfer__destination').innerText(), /共同编辑.+党委宣传部/s);
    }
    assert.deepEqual(state.errors, []);
    return { width: viewport.width, copy, move, assets: await measureAssets(paths, coldStartCount) };
  } finally {
    await context.close();
  }
}

async function retryTransferTool(browser, base, images) {
  const { context, page, state } = await fixture(browser, base, sizes[0], images);
  const requested = [];
  try {
    await page.route(/\/bundle\.album-(transfer|find-me|timeline-editor|external-import|person-merge|person-review|person-activities|article-edit|similar-photos)\.[^.]+\.js$/, route => {
      const name = new URL(route.request().url()).pathname.split('.')[1];
      requested.push(name);
      if (name === 'album-transfer' && requested.length === 1) return route.fulfill({ status: 503, body: '' });
      return route.continue();
    });
    await page.goto(base + '/?projectId=1');
    await page.locator('.detail-photo-item').first().waitFor();
    assert.deepEqual(requested, [], 'Browsing photos must not load unopened album tools');
    const { dialog } = await openAlbum(page);
    await exact(page.getByRole('dialog'), '重试').click();
    await sharedRow(dialog).waitFor();
    assert.deepEqual(requested, ['album-transfer', 'album-transfer']);
    assert.deepEqual(state.reads.map(read => read.ids), [[101, 102, 103, 104, 105, 106]]);
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.errors, []);
    return { retryPreservedSelection: true };
  } finally { await context.close(); }
}

async function keyboardAndMove(browser, base, images) {
  const { context, page, state } = await fixture(browser, base, sizes[0], images);
  try {
    let releaseTargets;
    state.waitForTargets = new Promise(resolve => { releaseTargets = resolve; });
    const { dialog, trigger } = await openAlbum(page, base);
    try {
      const loading = dialog.getByRole('status');
      await loading.getByText('正在加载相册').waitFor();
      assert.equal(await loading.count(), 1, 'Loading announces a single nonempty status');
      const loader = await loading.locator('svg[aria-hidden="true"]').boundingBox();
      assert.deepEqual([loader.width, loader.height], [24, 24]);
    } finally {
      releaseTargets();
    }
    const copy = exact(dialog, '复制');
    const move = exact(dialog, '移动');
    const focused = locator => locator.evaluate(node => node === document.activeElement);
    await sharedRow(dialog).waitFor();
    assert.equal(await copy.getAttribute('aria-pressed'), 'true');
    assert.equal(await primary(dialog).isDisabled(), true);
    assert.equal(await page.locator('#root').evaluate(root => root.inert), true);
    await page.keyboard.press('Tab');
    assert.equal(await focused(exact(dialog, '关闭')), true);
    await page.keyboard.press('Shift+Tab');
    assert.equal(await focused(exact(dialog, '取消')), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await focused(trigger), true);
    assert.equal(await page.locator('#root').evaluate(root => root.inert), false);

    await page.keyboard.press('Enter');
    await sharedRow(dialog).waitFor();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    assert.equal(await focused(copy), true);
    await page.keyboard.press('Tab');
    assert.equal(await focused(move), true);
    await page.keyboard.press('Space');
    assert.equal(await move.getAttribute('aria-pressed'), 'true');
    await dialog.getByText('原相册将移除本次移动的照片。').waitFor();
    await page.keyboard.press('Tab');
    assert.equal(await focused(dialog.locator('summary')), true);
    await page.keyboard.press('Enter');
    await dialog.getByText('志愿服务现场.jpg · #106', { exact: true }).waitFor();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    assert.equal(await focused(search(dialog)), true);
    await search(dialog).fill('终稿 2026-11-24');
    await dialog.locator('[aria-live="polite"]').getByText('2 个相册', { exact: true }).waitFor();
    await page.keyboard.press('Tab');
    assert.equal(await focused(exact(dialog, '清空')), true);
    await page.keyboard.press('Tab');
    await page.keyboard.press('ArrowDown');
    const destination = sharedRow(dialog).getByRole('radio');
    assert.equal(await focused(destination), true);
    assert.equal(await destination.isChecked(), true);
    const rowOutline = await sharedRow(dialog).evaluate(node => getComputedStyle(node).outlineStyle);
    assert.equal(rowOutline, 'solid');

    await search(dialog).fill('没有匹配的相册测试');
    await dialog.getByRole('status').getByText('没有找到匹配的相册', { exact: true }).waitFor();
    assert.equal(await dialog.getByRole('status').count(), 1);
    assert.match(await dialog.locator('.album-photo-transfer__destination').innerText(), /移动到[\s\S]+共同编辑/);
    assert.equal(await primary(dialog).isEnabled(), true, 'The confirmed destination remains explicit while filtering');
    await exact(dialog, '清空').click();
    assert.equal(await focused(search(dialog)), true);
    assert.equal(await destination.isChecked(), true);

    let finish;
    state.waitForSubmit = new Promise(resolve => { finish = resolve; });
    state.submitError = { status: 502, code: 'ALBUM_TRANSFER_STORAGE_ERROR' };
    try {
      await primary(dialog).focus();
      await page.keyboard.press('Enter');
      await dialog.getByRole('status').getByText('正在移动 5 张照片，请稍候…', { exact: true }).waitFor();
      assert.equal(await dialog.getByRole('status').count(), 1);
      assert.equal(await focused(dialog.locator('.album-photo-transfer__feedback')), true);
      assert.equal(await primary(dialog).isDisabled(), true);
      assert.equal(await exact(dialog, '取消').isDisabled(), true);
      await page.keyboard.press('Escape');
      await page.mouse.click(20, 20);
      assert.equal(await dialog.isVisible(), true);
      await capture(page, dialog, 'after', 'progress', sizes[0].width);
    } finally {
      finish();
    }
    await dialog.getByRole('alert').getByText(/本次没有改变相册/).waitFor();
    assert.equal(state.writes.length, 1);
    assert.deepEqual(state.photos.map(photo => photo.id), [101, 102, 103, 104, 105, 106, 200]);
    await capture(page, dialog, 'after', 'error', sizes[0].width);
    assert.equal(await destination.isChecked(), true);
    state.submitError = null;
    for (const transferResponse of [
      () => ({ contentType: 'application/json', body: '{' }),
      result => ({ json: { ...result, targetProjectId: 9 } }),
      result => ({ json: { ...result, photoIds: [...result.photoIds.slice(0, -1), 199] } }),
    ]) {
      state.transferResponse = transferResponse;
      await primary(dialog).click();
      await dialog.getByRole('alert').getByText(/尚未收到完整的转存回执/).waitFor();
      assert.equal(await receipt(page).count(), 0);
      await page.locator('.detail-photo-item[data-photo-id="101"]').waitFor({ state: 'attached' });
      assert.equal(state.committedTransfers.size, 1);
    }
    state.transferResponse = null;
    await primary(dialog).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.locator('.detail-photo-item[data-photo-id="101"]').waitFor({ state: 'detached' });
    await page.locator('.detail-photo-item[data-photo-id="106"]').waitFor();
    await receipt(page).getByRole('status').getByText(/已移动 5 张照片到/).waitFor();
    await receipt(page).getByText(/跳过 1 张/).waitFor();
    assert.equal(state.writes.length, 5);
    assert.match(state.writes[0].clientRequestId, /^[a-zA-Z0-9_-]+$/);
    for (const retry of state.writes.slice(1)) assert.deepEqual(retry, state.writes[0]);
    assert.equal(state.committedTransfers.size, 1);
    assert.deepEqual(state.writes[1].photoIds, [101, 102, 103, 104, 105]);
    assert.equal(state.writes[1].targetProjectId, 10);
    assert.equal(state.writes[1].mode, 'move');
    assert.deepEqual(state.reads[0], { ids: [101, 102, 103, 104, 105, 106], sourceAvailability: '1' });
    assert.equal(new URL(page.url()).searchParams.get('projectId'), '1');
    assert.deepEqual(state.albumChecks, []);
    await captureReceipt(page, 'album-shared-move-desktop');
    for (let tab = 0; tab < 6 && !await focused(review(page)); tab++) await page.keyboard.press('Tab');
    assert.equal(await focused(review(page)), true);
    await page.keyboard.press('Enter');
    await checkDestination(page, state, 10, 101);
    assert.deepEqual(state.albumChecks[0], { id: 10, unit: '1' });
    assert.deepEqual(state.errors, []);
  } finally {
    await context.close();
  }
  return '键盘移动、提交等待、已提交后损坏 JSON / 错误目标册 / 错误照片编号、同请求重试、跳过一张';
}

async function loadAndCopy(browser, base, images) {
  const { context, page, state } = await fixture(browser, base, sizes[2], images, { canMove: false });
  try {
    state.loadError = 'ALBUM_TRANSFER_FORBIDDEN';
    await openAlbum(page, base);
    const dialog = page.getByRole('dialog', { name: '复制到相册', exact: true });
    await dialog.getByRole('alert').getByText('你没有当前部门的上传权限。').waitFor();
    assert.equal(await dialog.locator('.album-photo-transfer__modes').count(), 0);
    assert.equal(await primary(dialog).isDisabled(), true);
    state.loadError = null;
    state.unavailable = seedPhotos.map(photo => photo.id);
    await exact(dialog, '重试').tap();
    await dialog.getByText('本批暂无可转移的照片', { exact: true }).waitFor();
    assert.equal(await primary(dialog).isDisabled(), true);
    state.unavailable = [];
    state.targets = [...targets, { ...targets[0], id: 16 }];
    await exact(dialog, '重新检查').tap();
    await dialog.getByRole('radio', { name: /相册 #16/ }).waitFor();
    await search(dialog).fill('影像档案组 终稿');
    await dialog.getByText('1 个相册', { exact: true }).waitFor();
    await sharedRow(dialog).tap();
    state.submitError = { status: 404, code: 'ALBUM_TRANSFER_TARGET_UNAVAILABLE' };
    state.targets = state.targets.filter(target => target.id !== 10);
    await primary(dialog).tap();
    await dialog.getByRole('alert').getByText(/目标相册已删除/).waitFor();
    await dialog.getByText('没有找到匹配的相册', { exact: true }).waitFor();
    assert.equal(await primary(dialog).isDisabled(), true);
    await exact(dialog, '清空').tap();
    await dialog.locator('.album-photo-transfer__album').filter({ hasText: '相册 #16' }).tap();
    state.submitError = null;
    await primary(dialog).tap();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(state.writes.map(write => [write.targetProjectId, write.mode]), [[10, 'copy'], [16, 'copy']]);
    assert.notEqual(state.writes[0].clientRequestId, state.writes[1].clientRequestId);
    assert.deepEqual(state.photos.map(photo => photo.id), [101, 102, 103, 104, 105, 106, 200]);
    await receipt(page).getByRole('status').getByText(/已复制 6 张照片到/).waitFor();
    await captureReceipt(page, 'album-copy-320');
    assert.equal(new URL(page.url()).searchParams.get('projectId'), '1');
    await review(page).tap();
    await checkDestination(page, state, 16, 10101);
    assert.equal(await page.locator('[data-photo-id="101"]').count(), 0);
    assert.deepEqual(state.albumChecks[0], { id: 16, unit: '1' });
    assert.deepEqual(state.errors, []);
  } finally {
    await context.close();
  }
  return '320 触屏、无移动权限、目标加载失败、无可用源、同名同部门同日期、目标失效后重选';
}

async function copyFromStation(browser, base, images) {
  const { context, page, state } = await fixture(browser, base, sizes[1], images, { station: true });
  try {
    await page.goto(base);
    await page.getByTitle('中转站', { exact: true }).click();
    await page.getByTitle('展开中转预览').click();
    const panel = page.locator('.transfer-preview-panel');
    await exact(panel, '复制到相册').click();
    const dialog = page.getByRole('dialog', { name: '复制到相册', exact: true });
    assert.equal(await dialog.locator('.album-photo-transfer__modes').count(), 0);
    await sharedRow(dialog).tap();
    await capture(page, dialog, 'after', 'station', sizes[1].width);
    await primary(dialog).tap();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(state.writes.map(write => [write.mode, write.targetProjectId, write.photoIds]), [['copy', 10, [101, 102]]]);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1')).map(photo => photo.id)), [101, 102]);
    await receipt(panel).getByText(/已复制 2 张照片到/).waitFor();
    assert.deepEqual(state.albumChecks, []);
    assert.equal(page.url(), base + '/');
    await captureReceipt(page, 'station-shared-copy-mobile');
    state.checkStatus = 404;
    await review(page).tap();
    await receipt(panel).getByRole('alert').getByText('目标相册已删除或你已无权查看。').waitFor();
    assert.equal(page.url(), base + '/');
    assert.deepEqual(state.destinationReads, []);
    await captureReceipt(page, 'station-target-unavailable-mobile');
    state.checkStatus = 0;
    state.unknownAccess = true;
    await review(page).tap();
    await receipt(panel).getByRole('alert').getByText('暂时无法确认目标相册能否打开，请重试。').waitFor();
    assert.equal(page.url(), base + '/');
    state.unknownAccess = false;
    await review(page).tap();
    await checkDestination(page, state, 10, 10101);
    await panel.waitFor({ state: 'hidden' });
    await captureReceipt(page, 'station-target-highlight-mobile');
    assert.deepEqual(state.errors, []);
  } finally {
    await context.close();
  }
  return '390 中转站正常入口、仅复制、保留中转素材';
}

async function keepSelectedVideo(browser, base, images, viewport, mode) {
  const { context, page, state } = await fixture(browser, base, viewport, images);
  const action = mode === 'move' ? '移动' : '复制';
  try {
    state.photos = [seedPhotos[0], seedPhotos[1], { ...video, url: '/api/image/200.mp4' },
      { ...video, id: 201, title: '另一段视频.mp4', url: '/api/image/201.mp4' }];
    await page.goto(base + '/?projectId=1');
    await exact(page, '选择').click();
    for (const photo of seedPhotos.slice(0, 2)) await exact(page, `选择照片 ${photo.title}`).click();
    await exact(page, `选择视频 ${video.title}`).click();
    await exact(page, '转到相册').click();
    const dialog = page.getByRole('dialog', { name: '转到相册', exact: true });
    await dialog.getByText('不含 1 个视频或未入库项目', { exact: true }).waitFor();
    await exact(dialog, action).click();
    await sharedRow(dialog).getByRole('radio').check();
    await primary(dialog).click();
    await receipt(page).getByText(new RegExp('已' + action + ' 2 张照片到')).waitFor();
    assert.deepEqual(state.writes.map(write => [write.mode, write.photoIds]), [[mode, [101, 102]]]);
    if (mode === 'move') await page.locator('.detail-photo-item[data-photo-id="101"]').waitFor({ state: 'detached' });
    await exact(receipt(page), '关闭转存回执').click();

    const selected = page.locator('.detail-photo-item:has([aria-pressed="true"])');
    assert.deepEqual(await selected.evaluateAll(cards => cards.map(card => Number(card.dataset.photoId))),
      [video.id], '照片全部转存后应只保留原先勾选的视频');
    await exact(page, '存入中转站').click();
    await page.getByText('已存入 1 项', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1'))
      .map(item => [item.id, item.mediaType])), [[video.id, 'video']]);
    assert.deepEqual(state.errors, []);
  } finally {
    await context.close();
  }
  return viewport.width + 'px 混选后仅' + action + '照片，保留勾选的视频直接存入中转站';
}

async function copyLastBatch(browser, base, images) {
  const { context, page, state, photos } = await fixture(browser, base, sizes[0], images, { large: true });
  try {
    const { dialog, trigger } = await openAlbum(page, base);
    const batch = dialog.getByRole('combobox', { name: '选择转移批次' });
    await sharedRow(dialog).getByRole('radio').check();
    assert.equal(state.reads[0].ids.length, 100);
    await batch.selectOption('100');
    await sharedRow(dialog).waitFor();
    assert.equal(await primary(dialog).isDisabled(), true);
    await dialog.getByText('其余 100 张将保持选中', { exact: true }).waitFor();
    await sharedRow(dialog).getByRole('radio').check();
    await primary(dialog).focus();
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(state.writes[0].photoIds, photos.slice(100).map(photo => photo.id));
    await receipt(page).getByText(/已复制 3 张照片到/).waitFor();
    await trigger.and(page.locator(':focus')).waitFor();
    assert.deepEqual(state.albumChecks, []);
    await page.keyboard.press('Enter');
    await sharedRow(dialog).waitFor();
    assert.equal(await batch.count(), 0);
    assert.deepEqual(state.reads.at(-1).ids, photos.slice(0, 100).map(photo => photo.id));
    assert.deepEqual(state.errors, []);
  } finally {
    await context.close();
  }
  return '100 张上限、更换批次需重新确认目标、剩余 100 张保持选中';
}

async function sameAlbumFromStation(browser, base, images) {
  const { context, page, state } = await fixture(browser, base, sizes[0], images, { station: true });
  try {
    state.destinationPhotos[9] = [{ ...seedPhotos[0], id: 2099, projectId: 9 }];
    await page.goto(base + '/?projectId=9');
    await page.locator('[data-photo-id="2099"]').waitFor();
    await page.getByTitle('中转站', { exact: true }).click();
    await page.getByTitle('展开中转预览').click();
    await page.locator('.station-panel:focus').waitFor();
    const trigger = exact(page.locator('.transfer-preview-panel'), '复制到相册');
    await trigger.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: '复制到相册', exact: true });
    await dialog.locator('.album-photo-transfer__album').filter({ hasText: longName })
      .filter({ hasText: '校园摄影部' }).getByRole('radio').check();
    for (const transferResponse of [
      ({ mode, targetProjectId }) => ({ json: { mode, targetProjectId } }),
      result => ({ json: { ...result, photoIds: [result.photoIds[0], String(result.photoIds[0])] } }),
    ]) {
      state.transferResponse = transferResponse;
      await primary(dialog).click();
      await dialog.getByRole('alert').getByText(/尚未收到完整的转存回执/).waitFor();
      assert.equal(await receipt(page).count(), 0);
      assert.equal(state.committedTransfers.size, 1);
    }
    state.transferResponse = null;
    await primary(dialog).focus();
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(state.writes.length, 3);
    assert.match(state.writes[0].clientRequestId, /^[a-zA-Z0-9_-]+$/);
    for (const retry of state.writes.slice(1)) assert.deepEqual(retry, state.writes[0]);
    assert.equal(state.committedTransfers.size, 1);
    assert.equal(await trigger.evaluate(node => node === document.activeElement), true,
      await page.evaluate(() => document.activeElement.outerHTML.slice(0, 360)));
    // The former success toast expired after 2.8 seconds. The action must still be reachable.
    await new Promise(resolve => setTimeout(resolve, 3000));
    await page.keyboard.press('Tab');
    assert.equal(await review(page).evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Enter');
    await checkDestination(page, state, 9, 10101);
    assert.deepEqual(state.errors, []);
  } finally {
    await context.close();
  }
  return '相册内中转复制到当前册、已提交后缺失回执或重复照片编号、同请求重试、回执持续可操作';
}

async function revokedBetweenReads(browser, base, images, viewport, status) {
  const { context, page, state } = await fixture(browser, base, viewport, images);
  const staleTitle = '撤权前缓存的共享相册';
  const staleMedia = '/api/image/cached-shared-photo.jpg';
  state.searchAlbums = [
    { id: 10, name: staleTitle, photoCount: 1 },
    { id: 1, name: sourceName, photoCount: state.photos.length, coverUrl: '/api/image/0.jpg' },
  ];
  await page.route(base + '/api/projects/10/previews', route =>
    route.fulfill({ json: { list: [{ id: 2099, thumbUrl: staleMedia }] } }));
  await context.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (url, options) => {
      if (typeof url === 'string' && new URL(url, location.href).pathname === '/api/projects/10') {
        window.targetDetailCache = options?.cache || 'default';
      }
      return fetch(url, options);
    };
  });
  let releaseDetail;
  try {
    // Populate the preview cache before access is revoked.
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/projects/search' && response.ok()),
      page.goto(base + '/?q=' + encodeURIComponent('共享相册')),
    ]);
    const showPreviews = exact(page, '预览相册');
    await showPreviews.waitFor();
    // The app shell mounts the station on idle. Its chunks can otherwise
    // arrive during the click even when previews need no extra code.
    await page.locator('[data-transfer-station-root]').waitFor({ state: 'attached' });
    const extraCode = [];
    const trackPreview = request => {
      if (['script', 'stylesheet'].includes(request.resourceType())) extraCode.push(new URL(request.url()).pathname);
    };
    page.on('request', trackPreview);
    await showPreviews.click();
    await exact(page, `打开相册 ${staleTitle}`).locator(`img[src*="${staleMedia}"]`).waitFor();
    page.off('request', trackPreview);
    assert.deepEqual(extraCode, [], '切换到相关相册预览时不再等待额外代码');
    await exact(page, `打开相册 ${sourceName}`).first().click();
    const { dialog } = await openAlbum(page);
    await sharedRow(dialog).getByRole('radio').check();
    await primary(dialog).click();
    await receipt(page).getByText(/已复制 5 张照片到/).waitFor();

    state.revokeAfterCheck = status;
    state.waitForDetails = new Promise(resolve => { releaseDetail = resolve; });
    await review(page).click();
    await page.waitForURL(url => url.searchParams.get('projectId') === '10');
    await page.waitForFunction(() => window.targetDetailCache !== undefined);
    assert.equal(await page.getByText(staleTitle, { exact: true }).count(), 0);
    assert.equal(await page.locator(`img[src*="${staleMedia}"], .detail-photo-item`).count(), 0);
    assert.equal(await page.evaluate(() => window.targetDetailCache), 'no-store');
    releaseDetail();
    await page.getByRole('alert').getByText('目标相册已删除或你已无权查看。', { exact: true }).waitFor();
    await page.locator('.detail-loading-state').waitFor({ state: 'hidden' });
    assert.equal(await page.getByText(staleTitle, { exact: true }).count(), 0);
    assert.equal(await page.locator(`img[src*="${staleMedia}"], .detail-photo-item, .is-photo-focused`).count(), 0);
    assert.deepEqual(state.albumChecks[0], { id: 10, unit: '1' });
    assert.deepEqual(state.destinationReads, [{ id: 10, unit: '1' }]);
    await exact(page, '返回上一页').click();
    await page.waitForURL(url => url.searchParams.get('projectId') === '1');
    await page.locator('.detail-photo-item[data-photo-id="101"]').waitFor();
    assert.equal(await exact(page, '选择').isEnabled(), true);
    assert.deepEqual(state.errors, []);
  } finally {
    releaseDetail?.();
    await context.close();
  }
  return `共享预检通过后详情返回 ${status}，未采用缓存、结束加载并能返回普通源相册`;
}

async function keyboardCopyAndMissingPhoto(browser, base, images) {
  const { context, page, state } = await fixture(browser, base, sizes[0], images);
  try {
    state.unavailable = [];
    const { dialog } = await openAlbum(page, base);
    await dialog.locator('.album-photo-transfer__album').filter({ hasText: longName })
      .filter({ hasText: '校园摄影部' }).getByRole('radio').check();
    await primary(dialog).focus();
    await page.keyboard.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    const transferReceipt = receipt(page);
    await transferReceipt.getByRole('status').getByText(/已复制 6 张照片到/).waitFor();
    await transferReceipt.and(page.locator(':focus')).waitFor();
    await page.keyboard.press('Tab');
    assert.equal(await review(page).evaluate(node => node === document.activeElement), true);
    assert.deepEqual(state.albumChecks, []);
    state.destinationPhotos[9] = state.destinationPhotos[9].filter(photo => photo.id !== 10101);
    await page.keyboard.press('Enter');
    await page.waitForURL(url => url.searchParams.get('projectId') === '9');
    await page.getByText('这张照片不在当前可见相册中', { exact: true }).waitFor();
    assert.equal(await page.locator('.is-photo-focused').count(), 0);
    assert.deepEqual(state.errors, []);
  } finally {
    await context.close();
  }
  return '键盘完成整批后可直接找到回执，目标册首张已移除时反馈且不会定位其他照片';
}

async function main() {
  await fs.mkdir(artifacts, { recursive: true });
  const server = await assetServer();
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    const base = `http://127.0.0.1:${server.address().port}`;
    const colors = ['#698b83', '#9f977f', '#8296a1', '#8f8196', '#8b9b73', '#9e806c'];
    const images = await Promise.all(colors.map(background =>
      sharp({ create: { width: 640, height: 480, channels: 3, background } }).jpeg().toBuffer()));
    const viewports = [];
    for (const viewport of sizes) viewports.push(await compare(browser, base, images, viewport));
    const flows = before ? [] : [
      await retryTransferTool(browser, base, images),
      await revokedBetweenReads(browser, base, images, sizes[0], 403),
      await revokedBetweenReads(browser, base, images, sizes[1], 404),
      await keyboardAndMove(browser, base, images),
      await loadAndCopy(browser, base, images),
      await copyFromStation(browser, base, images),
      await copyLastBatch(browser, base, images),
      await sameAlbumFromStation(browser, base, images),
      await keyboardCopyAndMissingPhoto(browser, base, images),
      await keepSelectedVideo(browser, base, images, sizes[0], 'copy'),
      await keepSelectedVideo(browser, base, images, sizes[1], 'move'),
    ];
    const results = { stage: before ? 'before' : 'after', viewports, flows };
    await fs.writeFile(path.join(artifacts, `transfer-receipt-browser-metrics-${results.stage}.json`), JSON.stringify(results, null, 2) + '\n');
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
