const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://person-activities.test';
const permissions = ['photos.view', 'faces.view', 'ai.generate', 'projects.view'];
const faces = [101, 102].map((faceId, i) => ({
  faceId, photoId: 1000, faceNo: i + 1, personName: '林岚', personId: 99,
  left: 0.1 + i * 0.5, top: 0.2, width: 0.24, height: 0.45, unit: 'ratio', imageWidth: 640, imageHeight: 400,
}));
const photo = { id: 1000, photoId: 1000, projectId: 9, title: '合照', faces,
  url: '/photo.svg', thumbUrl: '/photo.svg', width: 640, height: 400 };
const articleUrl = 'https://news.example.org/post?id=36';
const event = { id: 14, name: '春季论坛', date: '2026-03-21', photoCount: 3, albums: [
  { projectId: 9, title: '会务相册', sectionId: null },
  { projectId: 72, title: '融媒体相册', sectionId: 8, sectionName: '圆桌交流' },
], reports: [
  { id: 12, title: '论坛报道', url: articleUrl, channel: '官网', publishedAt: '2026-03-22' },
  { id: 13, title: '留档标题' + 'x'.repeat(90), url: 'javascript:alert(1)', channel: '校报' },
] };

// Build in memory, without loading local environment files or starting a server.
async function bundle() {
  const { build } = await import('vite');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input: path.join(root, 'src/index.jsx') } },
  });
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<link rel="stylesheet" href="/' + output.find(item => item.fileName.endsWith('.css')).fileName + '">' +
    '<div class="mamage-toast-root"><div role="status"></div><div role="alert"></div></div>' +
    '<div id="root"></div><script type="module" src="/' + output.find(item => item.isEntry).fileName + '"></script>';
  return { html, files: new Map(output.map(item => ['/' + item.fileName, item])) };
}

async function setup(browser, app, { width = 1100, omit, workspace = 11, faceResponse } = {}) {
  const viewerPhoto = faceResponse ? { ...photo, faces: undefined } : photo;
  const page = await browser.newPage({ viewport: { width, height: 850 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(7000);
  const errors = [], calls = [];
  const state = { profile: id => ({ json: { person: { personId: id, name: '林岚' } } }),
    activities: () => ({ json: { events: [] } }) };
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const read = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      return key === 'mamage_jwt_token' ? true : read.call(this, key);
    };
  });
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (req.method() !== 'GET') errors.push(req.method() + ' ' + p);
    if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
    const asset = app.files.get(p);
    if (asset) return route.fulfill({ contentType: p.endsWith('.css') ? 'text/css' : 'text/javascript', body: asset.code || asset.source });
    if (p === '/photo.svg') return route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"/>' });
    if (p === '/api/users/me') return route.fulfill({ json: { id: 7, name: '编辑', activeUnitId: 11,
      permissions: permissions.filter(key => key !== omit) } });
    if (p === '/api/workspaces') return route.fulfill({ json: { enabled: true, activeUnitId: await workspace,
      units: [{ id: 11, name: '甲组' }, { id: 22, name: '乙组' }] } });
    if (p === '/api/projects/9') return route.fulfill({ json: { id: 9, projectName: '会务相册', images: [viewerPhoto], photos: [viewerPhoto] } });
    if (p === '/api/projects/72') return route.fulfill({ json: { id: 72, name: '融媒体相册', images: [],
      timelineSections: [{ id: 2, name: '签到' }, { id: 8, name: '圆桌交流' }] } });
    if (p === '/api/photos/1000') return route.fulfill({ json: viewerPhoto });
    if (p === '/api/photos/1000/faces') return route.fulfill(faceResponse || { json: { faces } });
    const match = p.match(/^\/api\/faces\/(101|102)\/person$/);
    if (match) return route.fulfill(await state.profile(Number(match[1]) - 100));
    if (p === '/api/activity-assets/events') {
      calls.push([url.search, req.headers()['x-mamage-unit-id']]);
      return route.fulfill(await state.activities());
    }
    return route.fulfill({ json: { list: [], total: 0 } });
  });
  await page.goto(origin + '/?projectId=9&photoId=1000');
  const sheet = page.locator('.person-sheet-modal');
  const panel = sheet.getByRole('region', { name: '相关活动和报道' });
  const toggle = panel.getByRole('button', { name: '相关活动和报道' });
  async function showFaces() {
    await page.getByTitle('显示人脸框', { exact: true }).click();
  }
  async function open(index = 0) {
    await page.locator('.viewer-face-box').nth(index).click();
    await sheet.locator('.person-sheet').waitFor();
  }
  async function close() {
    await sheet.getByRole('button', { name: '关闭', exact: true }).click();
    await sheet.waitFor({ state: 'hidden' });
  }
  await showFaces();
  return { page, state, calls, sheet, panel, toggle, open, close, showFaces, async finish() {
    assert.deepEqual(errors, []);
    await page.close();
  } };
}

async function verifyViewerFaceRead(browser, app) {
  for (const [faceResponse, message] of [
    [{ json: { faces: [], total: 0 } }, '暂无可显示的人脸框'],
    [{ json: { faces: [], previewBoxes: null } }, '本地副本未同步人脸库，本机检测暂不可用'],
    [{ status: 403, json: { error: 'forbidden' } }, '暂无权限查看这张照片的人脸'],
  ]) {
    const { page, showFaces, finish } = await setup(browser, app, { faceResponse });
    await page.getByText(message, { exact: true }).first().waitFor();
    if (faceResponse.json.total === 0) await showFaces();
    assert.equal(await page.getByText('未检测到人脸', { exact: true }).count(), 0);
    assert.equal(await page.locator('.viewer-face-box').count(), 0);
    await finish();
  }
  const box = { left: .2, top: .3, width: .15, height: .2 };
  const { page, finish } = await setup(browser, app, { faceResponse: { json: { faces: [], previewBoxes: [box] } } });
  const preview = page.locator('.viewer-face-box').filter({ hasText: '本机检测' });
  await preview.waitFor();
  assert.equal(await preview.evaluate(el => el.matches('button, a, [role=button]')), false, '临时框不能打开人物档案');
  await page.getByTitle('隐藏人脸框').click();
  await preview.waitFor({ state: 'hidden' });
  await finish();
}

async function verifyDetails(browser, app) {
  const { page, state, calls, sheet, panel, toggle, showFaces, open, finish } = await setup(browser, app, { width: 360 });
  const profile = Promise.withResolvers();
  state.profile = () => profile.promise;
  await open();
  await sheet.getByText('正在读取人物资料…').waitFor();
  assert.equal(await panel.count(), 0, '缓存中的人物 ID 不可用于查询');
  profile.resolve({ json: { person: { personId: '1', name: '林岚' } } });
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(calls, []);
  state.activities = () => ({ json: { truncated: true, events: [event, ...[2, 3, 4].map(id =>
    ({ id, name: '活动' + id, photoCount: 1, reports: [], albums: [] }))] } });
  await toggle.click();
  const first = panel.getByRole('article', { name: event.name });
  await first.waitFor();
  assert.deepEqual(calls, [['?personId=1', '11']]);
  assert.match(await first.innerText(), /档案关联照片 3 张/);
  assert.match(await first.innerText(), /官网 · 2026-03-22/);
  assert.match(await first.innerText(), /留档标题/);
  assert.match(await panel.innerText(), /不能据此认定本人参与、发言或报道使用了这些照片/);
  const link = first.getByRole('link', { name: '论坛报道' });
  assert.equal(await link.getAttribute('href'), articleUrl);
  assert.equal(await link.getAttribute('target'), '_blank');
  assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await first.getByRole('link').count(), 3);
  assert.equal(await first.getByRole('link', { name: '会务相册' }).getAttribute('href'), '/?projectId=9');
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth), '长标题在手机上不能横向溢出');
  await panel.getByText('仅显示部分相关活动').waitFor();
  assert.equal(await panel.getByRole('article').count(), 3);
  await panel.getByRole('button', { name: '显示更多活动' }).click();
  await panel.getByText('活动4').waitFor();
  await toggle.click();
  assert.equal(await first.count(), 0);
  await toggle.click();
  await first.getByRole('link', { name: '会务相册' }).click();
  await page.waitForURL(origin + '/?projectId=9');
  await sheet.waitFor({ state: 'hidden' });
  await page.locator('.viewer-overlay').waitFor({ state: 'hidden' });
  await page.goBack();
  await showFaces();
  await open();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  await toggle.click();
  await first.getByRole('link', { name: /融媒体相册.*圆桌交流/ }).click();
  await page.waitForURL(origin + '/?projectId=72');
  await page.locator('section.detail-timeline-section:focus').filter({ hasText: '圆桌交流' }).waitFor();
  assert.equal(await panel.count(), 0);
  await finish();
}

async function verifyAccess(browser, app) {
  for (const omit of ['ai.generate', 'faces.view', 'photos.view']) {
    const { open, sheet, panel, calls, finish } = await setup(browser, app, { omit });
    await open();
    await sheet.getByText('人物ID: 1', { exact: true }).waitFor();
    assert.equal(await panel.count(), 0, omit);
    assert.deepEqual(calls, []);
    await finish();
  }
  const { open, close, state, calls, sheet, panel, toggle, finish } = await setup(browser, app);
  for (const personId of [null, '0', '1&name=林岚', '9007199254740992', undefined]) {
    state.profile = () => ({ json: { person: { name: '林岚', personId } } });
    await open();
    await sheet.locator('.person-sheet-progress').waitFor({ state: 'hidden' });
    assert.equal(await panel.count(), 0);
    await close();
  }
  state.profile = () => ({ status: 403, json: {} });
  await open();
  await sheet.getByText('暂无权限查看此人物').waitFor();
  assert.equal(await panel.count(), 0);
  assert.deepEqual(calls, []);
  state.profile = () => ({ json: { person: { id: 1, name: '林岚' } } });
  await sheet.getByRole('button', { name: '重新读取' }).click();
  state.activities = () => ({ status: 500, json: {} });
  await toggle.click();
  await panel.getByRole('alert').waitFor();
  state.activities = () => ({ json: { events: [] } });
  await panel.getByRole('button', { name: '重试' }).click();
  await panel.getByText('暂无相关活动和报道').waitFor();
  await toggle.click();
  state.activities = () => ({ status: 403, json: {} });
  await toggle.click();
  await panel.getByText('暂无权限查看相关活动').waitFor();
  assert.equal(calls.length, 3);
  await finish();
}

async function verifyRevocation(browser, app) {
  const { page, open, state, panel, toggle, calls, finish } = await setup(browser, app);
  const extra = { id: 99, name: '从未显示的活动', photoCount: 1, reports: [], albums: [] };
  state.activities = () => ({ json: { events: [event, ...[2, 3].map(id => ({ ...extra, id, name: '活动' + id })), extra] },
    headers: { 'cache-control': 'private, no-store' } });
  await open();
  await toggle.click();
  await panel.getByText(event.name).waitFor();
  assert.equal(await panel.getByText(extra.name).count(), 0);

  const revoked = Promise.withResolvers();
  state.activities = () => revoked.promise;
  const requested = page.waitForRequest('**/events?personId=1');
  await panel.getByRole('button', { name: '显示更多活动' }).click();
  assert.equal((await requested).headers()['x-mamage-unit-id'], '11');
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal(calls.length, 2, 'a pending recheck coalesces other visible refreshes');
  assert.equal(await panel.getByRole('article').count(), 0);
  revoked.resolve({ status: 403, json: { code: 'FACE_SEARCH_GRANT_REQUIRED' } });
  await panel.getByText('暂无权限查看相关活动').waitFor();
  assert.equal(await panel.getByText(extra.name).count(), 0);

  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await panel.getByText('暂无权限查看相关活动').waitFor();
  assert.equal(calls.length, 3);
  assert.equal(await panel.getByRole('article').count(), 0);
  await finish();
}

async function verifySwitch(browser, app, changeWorkspace) {
  // /users/me initially selects 11. A later workspace response may replace it.
  const workspace = Promise.withResolvers(), old = Promise.withResolvers();
  const { page, open, close, state, calls, sheet, panel, toggle, showFaces, finish } =
    await setup(browser, app, { workspace: changeWorkspace ? workspace.promise : 11 });
  state.activities = () => old.promise;
  await open();
  const started = page.waitForRequest('**/events?personId=1');
  await toggle.click();
  await started;
  const aborted = page.waitForEvent('requestfailed', req => req.url().endsWith('/events?personId=1'));
  if (changeWorkspace) {
    workspace.resolve(22);
    await sheet.waitFor({ state: 'hidden' });
    await showFaces();
  } else await close();
  await aborted;
  await open(changeWorkspace ? 0 : 1);
  state.activities = () => ({ json: { events: [{ ...event, name: '当前活动' }] } });
  await toggle.click();
  await panel.getByText('当前活动').waitFor();
  old.resolve({ json: { events: [event] } });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await panel.getByRole('article').count(), 1);
  assert.equal(await panel.getByText(event.name).count(), 0);
  assert.deepEqual(calls, [['?personId=1', '11'], changeWorkspace ? ['?personId=1', '22'] : ['?personId=2', '11']]);
  await finish();
}

(async () => {
  const app = await bundle();
  const browser = await chromium.launch();
  try {
    await verifyViewerFaceRead(browser, app);
    await verifyDetails(browser, app);
    await verifyAccess(browser, app);
    await verifyRevocation(browser, app);
    await verifySwitch(browser, app, false);
    await verifySwitch(browser, app, true);
    console.log('Person activities browser checks passed');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
