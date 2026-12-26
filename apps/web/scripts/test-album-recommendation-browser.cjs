const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const { userAccessProfile } = require('../../server/lib/access_policy');

const output = path.resolve(process.env.ALBUM_REVIEW_EVIDENCE || path.join(__dirname, '../../../.local/album-review-qa'));
const baseline = process.env.ALBUM_REVIEW_BASELINE === '1';
const dist = path.resolve(process.env.ALBUM_REVIEW_DIST || path.join(__dirname, '../dist'));
const widths = [320, 390, 1440];
const recommended = [104, 113, 127];
const album = { id: 1, name: '校园开放日', unitId: 1, adminId: 7, coverThumbUrl: '/api/review-image/4.jpg',
  groups: ['activities'], createdAt: '2026-11-24T09:00:00+08:00' };
const folder = { id: 'activities', name: '校园活动', projectIds: [1], kind: 'manual', createdBy: 7, canEdit: true };
const targets = [{ id: 2, name: '开放日报道用图', unitId: 1, shared: false }];
const title = { 104: '开幕现场.jpg', 113: '志愿者合影.jpg', 127: '场馆外景.jpg' };
const photos = Array.from({ length: 32 }, (_, n) => {
  const id = n + 101;
  const url = '/api/review-image/' + (n % 6) + '.jpg';
  return {
    id, title: title[id] || `开放日记录 ${n + 1}.jpg`, projectId: 1, unitId: 1,
    photographerId: id === 113 ? 8 : 7, photographerName: id === 113 ? '陈同学' : '林同学',
    type: 'normal', url, thumbUrl: url, width: 640, height: 450, aiStatus: 'done',
    ...(recommended.includes(id) ? { aiScore: 85 + id % 10 } : { aiScore: n % 2 ? 62 : 31 }),
    ...(id === 104 ? { aiQuality: { tier: 'recommended', reason: '主体清晰，画面完整' } } : {}),
    ...(id === 105 ? { aiScore: null, tags: ['推荐'] } : {}),
    ...(id === 115 ? { aiScore: 97, aiQuality: { tier: 'rejected' }, tags: ['推荐'] } : {}),
    ...(id === 121 ? { aiQuality: { tier: 'recommended' }, tags: ['不推荐'] } : {}),
    ...(id === 128 ? { type: 'video', url: '/video.mp4', aiScore: 99 } : {}),
    ...(id === 129 ? { type: 'unknown', url: '/file.bin', aiScore: 99 } : {}),
    ...(id === 130 ? { aiScore: null, aiStatus: 'skipped' } : {}),
  };
});
const button = (page, name) => page.getByRole('button', { name, exact: true });
const photo = (page, id) => page.locator(`.detail-photo-item[data-photo-id="${id}"]`);
const batch = page => page.getByRole('navigation', { name: '相册底部操作' }).filter({ has: page.locator('.album-batch-summary') });
const review = page => page.getByRole('region', { name: 'AI 推荐照片' });
const mark = (page, id) => button(page, '选择候选照片 ' + (title[id] || photos.find(item => item.id === id).title));

async function startServer() {
  await fs.access(path.join(dist, 'index.html'));
  const types = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' };
  const server = http.createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://fixture.test').pathname;
    const name = path.resolve(dist, './' + (pathname === '/' || pathname === '/demo' ? '/index.html' : pathname));
    try {
      if (!name.startsWith(dist + path.sep)) throw new Error('Outside fixture');
      const body = await fs.readFile(name);
      response.writeHead(200, { 'Content-Type': types[path.extname(name)] || 'application/octet-stream' }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

async function fixture(browser, base, width, images, options = {}) {
  const mobile = width < 500;
  const context = await browser.newContext({
    viewport: { width, height: width === 320 ? 640 : width === 390 ? 844 : 900 },
    isMobile: mobile, hasTouch: mobile, deviceScaleFactor: 1, locale: 'zh-CN',
    reducedMotion: 'reduce', serviceWorkers: 'block', colorScheme: options.dark ? 'dark' : 'light',
  });
  if (!options.demo) await context.addInitScript(() => localStorage.setItem('mamage_jwt_token', 'album-recommendation-local'));
  const role = options.role || 'manager';
  const workspace = { userId: 7, orgId: 1, enabled: true, role, unitId: 1 };
  const actor = { id: 7, name: '相册测试账号', role: role === 'viewer' ? 'visitor' : 'editor', activeUnitId: 1, unitRole: role,
    ...userAccessProfile(workspace, ['projects.view', 'photos.view', 'photos.zip']) };
  const rows = options.async ? photos.filter(item => [104, 121, 128, 129, 130].includes(item.id))
    .map(item => item.id === 104 ? { ...item, aiScore: null, aiQuality: null, aiStatus: 'pending' } : item) : photos;
  const state = { targets: [], writes: [], errors: [], polls: 0 };
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const endpoint = url.pathname;
    if (url.origin !== base) return route.abort();
    if (!endpoint.startsWith('/api/')) return route.continue();
    if (endpoint.startsWith('/api/review-image/')) {
      return route.fulfill({ body: images[Number(path.basename(endpoint, '.jpg'))], contentType: 'image/jpeg' });
    }
    if (endpoint === '/api/photos/album-transfer' && request.method() === 'POST') {
      const payload = request.postDataJSON();
      state.writes.push(payload);
      return route.fulfill({ json: { mode: payload.mode, targetProjectId: payload.targetProjectId, photoIds: payload.photoIds.map(id => id + 1000) } });
    }
    if (request.method() !== 'GET') {
      state.errors.push(`${request.method()} ${endpoint}`);
      return route.fulfill({ status: 405, json: {} });
    }
    let data = {};
    if (endpoint === '/api/users/me') data = actor;
    else if (endpoint === '/api/workspaces') data = { enabled: true, activeUnitId: 1, units: [{ id: 1, name: '校园摄影部', role }] };
    else if (endpoint === '/api/projects/1') data = { ...album, count: rows.length, images: rows };
    else if (endpoint === '/api/projects/list') data = { list: [album], total: 1, hasMore: false };
    else if (endpoint === '/api/album-desktop') data = { albums: [album], groups: [folder], sharedAlbums: [], sharedFolders: [],
      preferences: { pins: [], recentItems: [], colors: {} },
      scope: { userId: 7, unitId: 1 }, workspaceRevision: 1, userRevision: 1 };
    else if (endpoint === '/api/photos/album-transfer-targets') {
      const ids = url.searchParams.get('photoIds').split(',').map(Number);
      state.targets.push(ids);
      data = { albums: targets, availablePhotoIds: ids };
    } else if (endpoint === '/api/photos/search') {
      const list = rows.filter(item => [105, 113, 121, 127, 129].includes(item.id))
        .map(item => ({ ...item, mediaType: 'image' }));
      data = { list, total: list.length, hasMore: false, search: { scope: { type: 'album', id: '1' } } };
    } else if (/^\/api\/photos\/\d+$/.test(endpoint)) {
      const id = Number(path.basename(endpoint));
      if (options.async && id === 104) {
        state.polls += 1;
        await state.releaseAnalysis;
      }
      data = photos.find(item => item.id === id) || {};
    } else if (endpoint === '/api/favorites') data = { favorites: [] };
    return route.fulfill({ json: data });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  page.on('pageerror', error => state.errors.push(error.message));
  if (options.async) state.releaseAnalysis = new Promise(resolve => { state.finishAnalysis = resolve; });
  return { context, page, state, rows };
}

async function screenshot(page, name) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: path.join(output, name + '.png'), animations: 'disabled' });
}

async function openAlbum(page, base, options = {}) {
  await page.goto(base + (options.demo ? '/demo' : '/') + '?projectId=1' + (options.query || ''));
  await page.locator('.detail-photo-item').first().waitFor();
  if (options.dark) await page.evaluate(() => document.documentElement.setAttribute('data-glass-theme', 'dark'));
}

async function openReview(page) {
  await button(page, '打开功能').click();
  await button(page, '查看 AI 推荐照片').click();
  await review(page).waitFor();
}

async function assertVisibleIds(page, ids) {
  const expected = ids.map(String).sort();
  await page.waitForFunction(expectedIds => {
    const values = [...document.querySelectorAll('.detail-photo-item')].map(node => node.dataset.photoId).sort();
    return JSON.stringify(values) === JSON.stringify(expectedIds);
  }, expected);
}

async function comparison(browser, base, width, images) {
  const { page, context, state } = await fixture(browser, base, width, images);
  try {
    await page.goto(base + '/?folder=activities');
    await button(page, '打开相册 ' + album.name).click();
    await page.locator('.detail-photo-item').first().waitFor();
    if (baseline) {
      await button(page, '打开功能').click();
      await button(page, 'AI 选片').click();
      const badge = photo(page, 104).getByText(/AI推荐/);
      await badge.waitFor({ state: 'attached' });
      await screenshot(page, `before-${width}`);
      if (width < 500) {
        assert.equal(await badge.isVisible(), false);
        await button(page, '打开照片 开幕现场.jpg').click();
        const viewer = page.getByRole('dialog', { name: '媒体查看器' });
        await button(viewer, '显示信息').click();
        await viewer.getByText('AI 选片 89 分').waitFor();
        await screenshot(page, `before-viewer-${width}`);
        assert.deepEqual(state.writes, []);
        assert.deepEqual(state.errors, []);
        return { width, galleryAiBadgeVisible: false, verifiedBadgeInViewer: true };
      }
      await badge.waitFor();
      await button(page, '选择').click();
      for (const id of recommended) {
        await photo(page, id).getByRole('button', { name: `选择照片 ${title[id]}` }).click();
      }
    } else {
      await button(page, '打开功能').click();
      const entry = button(page, '查看 AI 推荐照片');
      assert.match(await entry.innerText(), /当前范围 3 张/);
      if (width === 390) await screenshot(page, 'after-entry-390');
      await entry.click();
      await assertVisibleIds(page, recommended);
      assert.equal(await button(page, '转到相册').isDisabled(), true);
      assert.equal(await button(page, '存入中转站').isDisabled(), true);
      assert.match(await review(page).getByRole('status').innerText(), /本活动 · 3 张候选/);
      await button(page, '全选').click();
      assert.equal(await mark(page, 113).getAttribute('aria-pressed'), 'true');
      await screenshot(page, `after-${width}`);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      const actions = await batch(page).boundingBox();
      assert.ok(actions.x >= 0 && actions.x + actions.width <= width + 1);
      assert.ok(actions.y + actions.height <= page.viewportSize().height);
    }
    await button(page, '转到相册').click();
    const dialog = page.getByRole('dialog', { name: '转到相册' });
    await dialog.getByText(targets[0].name).waitFor();
    assert.deepEqual(state.targets, [recommended]);
    assert.deepEqual(state.errors, []);
    assert.deepEqual(state.writes, []);
    return { width, actionsToTransferDialog: baseline ? 7 : 4, photosToScan: baseline ? photos.length : recommended.length };
  } finally { await context.close(); }
}

async function previousSelectionAndKeyboard(browser, base, images) {
  const { page, context, state } = await fixture(browser, base, 1440, images, { role: 'editor' });
  try {
    await openAlbum(page, base);
    await button(page, '选择').click();
    await button(page, '选择照片 开放日记录 5.jpg').click();
    await button(page, '打开功能').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement.getAttribute('aria-label') === '关闭');
    await page.keyboard.press('Shift+Tab');
    await page.waitForFunction(() => document.activeElement.type === 'checkbox');
    await page.keyboard.press('Tab');
    await page.waitForFunction(() => document.activeElement.getAttribute('aria-label') === '关闭');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement.getAttribute('aria-label') === '打开功能');
    await page.keyboard.press('Enter');
    for (let i = 0; i < 14; i++) {
      if (await button(page, '查看 AI 推荐照片').evaluate(node => node === document.activeElement)) break;
      await page.keyboard.press('Tab');
    }
    assert.ok(await button(page, '查看 AI 推荐照片').evaluate(node => node === document.activeElement));
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.activeElement.textContent === 'AI 推荐照片');
    await page.keyboard.press('Tab');
    const first = button(page, '打开照片 开幕现场.jpg');
    assert.ok(await first.evaluate(node => node === document.activeElement));
    await page.keyboard.press('Enter');
    const viewer = page.getByRole('dialog', { name: '媒体查看器' });
    await viewer.getByText('1 / 3 · AI 推荐照片').waitFor();
    await page.keyboard.press('ArrowRight');
    await viewer.getByText('2 / 3 · AI 推荐照片').waitFor();
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    await button(page, '全选').click();
    await mark(page, 113).focus();
    await page.keyboard.press('Space');
    assert.equal(await mark(page, 113).getAttribute('aria-pressed'), 'false');
    await button(page, '存入中转站').click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1') || '[]').length === 2);
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('photo-transfer-selection:7:unknown:1')).map(item => Number(item.id))), [104, 127]);
    await button(page, '转到相册').click();
    const transfer = page.getByRole('dialog', { name: '转到相册' });
    await transfer.getByText(targets[0].name).click();
    await transfer.locator('.mamage-modal-footer .mamage-button-primary').click();
    await page.waitForFunction(() => document.querySelector('.album-batch-count')?.textContent.includes('0'));
    assert.deepEqual(state.targets, [[104, 127]]);
    assert.deepEqual(state.writes.map(write => [write.mode, write.targetProjectId, write.photoIds]), [['copy', 2, [104, 127]]]);
    await page.keyboard.press('Escape');
    await transfer.waitFor({ state: 'hidden' });
    await button(page, '返回相册').click();
    await review(page).waitFor({ state: 'hidden' });
    assert.equal(await button(page, '选择照片 开放日记录 5.jpg').getAttribute('aria-pressed'), 'true');
    assert.match(await batch(page).getByRole('status').innerText(), /已选 1 项/);
    assert.deepEqual(state.errors, []);
  } finally { await context.close(); }
}

async function filters(browser, base, images) {
  const { page, context, state } = await fixture(browser, base, 390, images);
  try {
    await openAlbum(page, base, { query: '&q=现场' });
    await button(page, '打开功能').click();
    await page.getByRole('checkbox', { name: '只看我上传的' }).click();
    await openReview(page);
    await assertVisibleIds(page, [127]);
    assert.match(await review(page).getByRole('status').innerText(), /已加载的检索结果 · 我上传的 · 1 张候选/);
    await button(page, '返回相册').click();
    await assertVisibleIds(page, [105, 121, 127, 129]);
    assert.equal(new URL(page.url()).searchParams.get('q'), '现场');
    await button(page, '打开功能').click();
    assert.equal(await page.getByRole('checkbox', { name: '只看我上传的' }).isChecked(), true);
    const videoFilter = page.getByRole('radio', { name: '只看视频 0', exact: true });
    await videoFilter.click();
    await openReview(page);
    await review(page).getByText('当前只看视频。返回相册可调整筛选。').waitFor();
    assert.equal(await button(page, '全选').isDisabled(), true);
    await button(page, '返回相册').click();
    await button(page, '打开功能').click();
    assert.equal(await videoFilter.getAttribute('aria-checked'), 'true');
    assert.deepEqual(state.errors, []);
  } finally { await context.close(); }
}

async function pendingAndEmpty(browser, base, images) {
  const { page, context, state } = await fixture(browser, base, 320, images, { async: true, dark: true });
  try {
    await openAlbum(page, base, { dark: true });
    await openReview(page);
    await review(page).getByText(/0 张候选 · 1 张分析中/).waitFor();
    assert.equal(await button(page, '全选').isDisabled(), true);
    assert.equal(await button(page, '转到相册').isDisabled(), true);
    assert.equal(await page.locator('.detail-photo-item').count(), 0);
    await screenshot(page, 'after-320-dark-pending');
    state.finishAnalysis();
    await assertVisibleIds(page, [104]);
    assert.ok(state.polls > 0);
    assert.equal(await mark(page, 104).getAttribute('aria-pressed'), 'false');
    assert.equal(await button(page, '存入中转站').isDisabled(), true);
    await screenshot(page, 'after-320-dark-ready');
    assert.deepEqual(state.errors, []);
  } finally { state.finishAnalysis(); await context.close(); }
}

async function readOnly(browser, base, images, demo) {
  const settings = { role: 'viewer', demo };
  const { page, context, state } = await fixture(browser, base, 390, images, settings);
  try {
    await openAlbum(page, base, settings);
    await openReview(page);
    await assertVisibleIds(page, recommended);
    assert.equal(await button(page, '转到相册').count(), 0);
    assert.equal(await button(page, '存入中转站').count(), 0);
    assert.equal(await mark(page, 104).count(), 0);
    await button(page, '打开照片 开幕现场.jpg').click();
    const viewer = page.getByRole('dialog', { name: '媒体查看器' });
    await viewer.waitFor();
    assert.equal(await viewer.getByRole('button', { name: '人工推荐' }).count(), 0);
    await page.keyboard.press('Escape');
    await button(page, '返回相册').click();
    await review(page).waitFor({ state: 'hidden' });
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.errors, []);
  } finally { await context.close(); }
}

async function main() {
  await fs.mkdir(output, { recursive: true });
  const colors = ['#aab7a1', '#797c6e', '#638199', '#b1977a', '#788e91', '#b6a2a0'];
  const images = await Promise.all(colors.map((background, index) => sharp(Buffer.from(
    `<svg width="640" height="450" xmlns="http://www.w3.org/2000/svg">
      <defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="${background}"/><stop offset="1" stop-color="#e7dbbf"/></linearGradient></defs>
      <rect width="640" height="450" fill="url(#sky)"/>
      <path d="M0 330 L${120 + index * 37} ${125 + index * 20} L440 300 L640 160 V450 H0Z" fill="${background}"/>
      <path d="M0 382 Q260 255 640 342 V450 H0Z" fill="#363e3d" opacity=".58"/>
      <circle cx="${440 - index * 37}" cy="${105 + index * 13}" r="21" fill="#fcf0d2" opacity=".82"/>
    </svg>`)).jpeg().toBuffer()));
  const server = await startServer();
  const browser = await chromium.launch();
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const results = [];
    for (const width of widths) results.push(await comparison(browser, base, width, images));
    if (!baseline) {
      await previousSelectionAndKeyboard(browser, base, images);
      await filters(browser, base, images);
      await pendingAndEmpty(browser, base, images);
      await readOnly(browser, base, images, false);
      await readOnly(browser, base, images, true);
    }
    console.log(JSON.stringify({ results, baseline }, null, 2));
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
