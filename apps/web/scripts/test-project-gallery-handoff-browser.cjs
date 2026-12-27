const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const dist = path.resolve(process.env.MAMAGE_DETAIL_QA_DIST || path.join(__dirname, '../dist'));
const origin = 'http://gallery-handoff.fixture';
const actor = { id: 7, activeUnitId: 1, organization_id: 1, role: 'admin', name: '夹具用户',
  permissions: ['projects.view', 'photos.view', 'photos.zip', 'projects.update', 'upload.photo'] };
const photo = id => ({
  id, unitId: 1, projectId: 1, title: `照片 ${id}`, type: 'normal', aiStatus: 'done',
  url: '/api/image/fixture.svg', thumbUrl: '/api/image/fixture.svg', width: 320, height: 200,
  photographerId: 7, photographerName: '夹具摄影者',
});
const button = (page, name) => page.getByRole('button', { name, exact: true });
const card = (page, id) => page.locator(`.detail-photo-item[data-photo-id="${id}"]`);
const alertWith = (page, name) => page.getByRole('alert').filter({ hasText: name });
let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function fixture(t, firstPage = [11], statuses = [], { holdSearch = false, switchUnit = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, serviceWorkers: 'block' });
  const gates = statuses.map(() => Promise.withResolvers());
  const searchGate = Promise.withResolvers();
  const searchReplied = Promise.withResolvers();
  const workspaces = Promise.withResolvers();
  const continuation = Promise.withResolvers();
  const reads = [], errors = [];
  t.after(async () => {
    gates.forEach(gate => gate.resolve());
    searchGate.resolve();
    workspaces.resolve();
    await context.close();
    assert.deepEqual(errors, []);
  });
  await context.addInitScript(() => localStorage.setItem('mamage_jwt_token', 'gallery-handoff-fixture'));
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  let attempt = 0;
  await page.route('**/*', async route => {
    const { origin: requestOrigin, pathname, searchParams } = new URL(route.request().url());
    if (requestOrigin !== origin || route.request().method() !== 'GET') return route.abort();
    if (pathname === '/api/users/me') return route.fulfill({ json: actor });
    if (pathname === '/api/workspaces') {
      if (switchUnit) await workspaces.promise;
      const unit = switchUnit ? 2 : 1;
      return route.fulfill({ json: { enabled: true, activeUnitId: unit, units: [{ id: unit, name: '夹具小组', role: 'manager' }] } }).catch(() => {});
    }
    if (pathname === '/api/projects/1') {
      const cursor = searchParams.get('photoCursor');
      const unit = route.request().headers()['x-mamage-unit-id'];
      if (switchUnit && unit === '2') return route.fulfill({ json: {
        id: 1, name: '第二小组相册', unitId: 2, photos: [{ ...photo(22), unitId: 2 }],
      } });
      assert.equal(unit, '1');
      reads.push(cursor);
      const photoPage = { total: 3, nextCursor: cursor ? null : 'fixture-cursor' };
      if (!cursor) {
        attempt++;
        const ids = attempt === 1 ? firstPage : [12, 11];
        return route.fulfill({ json: { id: 1, name: '受控相册', unitId: 1, photos: ids.map(photo), photoPage } });
      }
      continuation.resolve();
      const index = attempt - 1;
      await gates[index]?.promise;
      const status = statuses[index] || 200;
      const ids = attempt === 1 ? [11, 12, 13].filter(id => !firstPage.includes(id)) : [13];
      return route.fulfill(status === 200 ? { json: { id: 1, photos: ids.map(photo), photoPage } } :
        { status, json: { message: '夹具续页失败' } }).catch(() => {});
    }
    if (pathname === '/api/photos/search') {
      if (holdSearch) await searchGate.promise;
      const data = { list: [photo(13)], total: 1, hasMore: false };
      return route.fulfill({ contentType: 'application/x-ndjson', body:
        JSON.stringify({ type: 'results', data }) + '\n' + JSON.stringify({ type: 'complete', data }) + '\n' })
        .catch(() => {}).finally(searchReplied.resolve);
    }
    if (pathname === '/api/image/fixture.svg') return route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"/>' });
    if (pathname.startsWith('/api/')) return route.fulfill({ json: {} });
    const asset = path.join(dist, pathname === '/' ? 'index.html' : pathname);
    if (!asset.startsWith(dist + path.sep) || !fs.existsSync(asset) || !fs.statSync(asset).isFile()) return route.abort();
    return route.fulfill({ path: asset });
  });
  return { page, reads, gates, searchGate, searchReplied, workspaces, continuation };
}

test('recoverable continuation failure keeps the preview, retry completes and remaps the open viewer', async t => {
  const { page, reads, gates } = await fixture(t, [11], [503, 200]);
  await page.goto(origin + '/?projectId=1');
  await card(page, 11).waitFor();
  assert.equal(await button(page, '选择').count(), 0);
  gates[0].resolve();
  await alertWith(page, '夹具续页失败').waitFor();
  assert.equal(await card(page, 11).count(), 1);
  await button(page, '重试加载相册').click();
  await card(page, 11).getByRole('button', { name: '打开照片 照片 11' }).click();
  const viewer = page.getByRole('dialog', { name: '媒体查看器' });
  await viewer.locator('.viewer-topbar-title').getByText('照片 11', { exact: true }).waitFor();
  assert.equal(await viewer.getByTitle('下载该照片', { exact: true }).isDisabled(), true);
  gates[1].resolve();
  await page.waitForFunction(() => document.querySelector('.viewer-topbar-counter')?.textContent.trim() === '2 / 3');
  assert.equal(await viewer.locator('.viewer-topbar-title').innerText(), '照片 11');
  assert.equal(await viewer.getByTitle('下载该照片', { exact: true }).isEnabled(), true);
  assert.deepEqual(reads, [null, 'fixture-cursor', null, 'fixture-cursor']);
});

test('search owns the display until cleared, then reuses the completed album', async t => {
  const { page, reads, gates } = await fixture(t, [11], [200]);
  await page.goto(origin + '/?projectId=1&q=搜索夹具');
  await card(page, 13).waitFor();
  assert.equal(await card(page, 11).count(), 0);
  assert.equal(await button(page, '选择').count(), 0);
  gates[0].resolve();
  await button(page, '选择').waitFor();
  assert.equal(await card(page, 11).count(), 0);
  await button(page, '查看全部').click();
  await page.locator('.album-search-summary').waitFor({ state: 'detached' });
  assert.equal(await page.locator('.mamage-nav-search-input').inputValue(), '');
  await card(page, 11).waitFor();
  await card(page, 12).waitFor();
  await card(page, 13).waitFor();
  assert.deepEqual(reads, [null, 'fixture-cursor']);
});

test('401 on continuation hides the active viewer and album header', async t => {
  const { page, gates } = await fixture(t, [11], [401]);
  await page.goto(origin + '/?projectId=1&photoId=11');
  const viewer = page.getByRole('dialog', { name: '媒体查看器' });
  await viewer.waitFor();
  gates[0].resolve();
  await alertWith(page, '登录已过期').waitFor();
  await viewer.waitFor({ state: 'detached' });
  assert.equal(await card(page, 11).count(), 0);
  assert.equal(await page.getByText('受控相册', { exact: true }).count(), 0);
  assert.equal(await button(page, '重试加载相册').count(), 0);
});

test('a late search response cannot repopulate an album after revocation', async t => {
  const { page, gates, searchGate, searchReplied } = await fixture(t, [11], [403], { holdSearch: true });
  const search = page.waitForRequest(req => new URL(req.url()).pathname === '/api/photos/search');
  await page.goto(origin + '/?projectId=1&q=搜索夹具');
  await search;
  gates[0].resolve();
  await alertWith(page, '你已无权查看').waitFor();
  searchGate.resolve();
  await searchReplied.promise;
  assert.equal(await page.locator('.detail-photo-item').count(), 0);
  assert.equal(await button(page, '选择').count(), 0);
});

test('changing the loaded workspace cancels an in-flight page for the same album ID', async t => {
  const { page, gates, workspaces, continuation } = await fixture(t, [11], [200], { switchUnit: true });
  await page.goto(origin + '/?projectId=1');
  await card(page, 11).waitFor();
  await continuation.promise;
  const cancelled = page.waitForEvent('requestfailed', req =>
    new URL(req.url()).searchParams.get('photoCursor') === 'fixture-cursor');
  workspaces.resolve();
  await card(page, 22).waitFor();
  assert.match((await cancelled).failure()?.errorText, /abort|cancel/i);
  gates[0].resolve();
  assert.equal(await card(page, 11).count(), 0);
  assert.equal(await card(page, 13).count(), 0);
});
