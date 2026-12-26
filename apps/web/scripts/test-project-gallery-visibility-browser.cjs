const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const dist = path.resolve(process.env.MAMAGE_DETAIL_QA_DIST || path.join(__dirname, '../dist'));
const origin = 'http://project-gallery-visibility.fixture';
const actor = { id: 7, activeUnitId: 1, organization_id: 1, role: 'admin', name: '夹具用户',
  permissions: ['projects.view', 'photos.view', 'photos.zip'] };
const photo = (id, photographerId) => ({
  id, projectId: 1, unitId: 1, title: `照片 ${id}`, type: 'normal', aiStatus: 'done',
  url: '/fixture.svg', thumbUrl: '/fixture.svg', width: 320, height: 200, photographerId,
});
const album = { id: 1, name: '可见性夹具', unitId: 1 };
const card = (page, id) => page.locator(`.detail-photo-item[data-photo-id="${id}"]`);
const visible = (page, value) => page.evaluate(value => window.fixtureVisibility(value), value);

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function fixture(t, { project, author } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const reads = [], authors = [], errors = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  await page.addInitScript(() => {
    localStorage.setItem('mamage_jwt_token', 'project-gallery-visibility-fixture');
    let state = 'hidden';
    Object.defineProperty(document, 'visibilityState', { get: () => state });
    window.fixtureVisibility = value => {
      state = value;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET') return route.abort();
    const endpoint = url.pathname;
    if (endpoint === '/api/users/me') return route.fulfill({ json: actor });
    if (endpoint === '/api/workspaces') return route.fulfill({ json: {
      enabled: true, activeUnitId: 1, units: [{ id: 1, name: '夹具小组', role: 'manager' }],
    } });
    if (endpoint === '/api/projects/1') {
      const cursor = url.searchParams.get('photoCursor');
      reads.push(cursor);
      return route.fulfill(await project(cursor));
    }
    const user = endpoint.match(/^\/api\/users\/(\d+)$/);
    if (user) {
      const id = Number(user[1]);
      authors.push(id);
      await author?.(id);
      return route.fulfill({ json: { name: `摄影者 ${id}` } }).catch(() => {});
    }
    if (endpoint === '/fixture.svg') return route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"/>' });
    if (endpoint.startsWith('/api/')) return route.fulfill({ json: {} });
    const asset = path.join(dist, endpoint === '/' ? 'index.html' : endpoint);
    if (!asset.startsWith(dist + path.sep) || !fs.existsSync(asset) || !fs.statSync(asset).isFile()) return route.abort();
    return route.fulfill({ path: asset });
  });
  return { page, reads, authors, open: suffix => page.goto(origin + '/?projectId=1' + (suffix || '')) };
}

test('hidden tabs stop before each continuation and resume the same cursor and deep link', { timeout: 15000 }, async t => {
  const middleRequested = Promise.withResolvers();
  const middle = Promise.withResolvers();
  t.after(() => middle.resolve());
  const rows = [11, 12, 13].map(id => ({ ...photo(id, 7), photographerName: '原有署名' }));
  const f = await fixture(t, { async project(cursor) {
    if (!cursor) return { json: { ...album, photos: [rows[0]], photoPage: { total: 3, nextCursor: 'middle' } } };
    if (cursor === 'middle') {
      middleRequested.resolve();
      await middle.promise;
      return { json: { id: 1, photos: [rows[1]], photoPage: { total: 3, nextCursor: 'last' } } };
    }
    assert.equal(cursor, 'last');
    return { json: { id: 1, photos: [rows[2]], photoPage: { total: 3, nextCursor: null, orderedIds: [11, 12, 13] } } };
  } });
  await f.open('&focusPhotoId=13');
  await card(f.page, 11).waitFor();
  assert.deepEqual(f.reads, [null]);
  assert.equal(await f.page.getByRole('button', { name: '选择', exact: true }).count(), 0);
  await visible(f.page, 'visible');
  await middleRequested.promise;
  await visible(f.page, 'hidden');
  const delivered = f.page.waitForResponse(response => new URL(response.url()).searchParams.get('photoCursor') === 'middle');
  middle.resolve();
  await delivered;
  assert.equal(await card(f.page, 13).count(), 0);
  assert.deepEqual(f.reads, [null, 'middle']);
  await visible(f.page, 'visible');
  await card(f.page, 13).and(f.page.locator('.is-photo-focused')).waitFor();
  assert.deepEqual(f.reads, [null, 'middle', 'last']);
  await f.page.getByRole('button', { name: '选择', exact: true }).waitFor();
});

test('a denied continuation clears the authorized preview even if the tab is hidden again', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  t.after(() => reply.resolve());
  const f = await fixture(t, { async project(cursor) {
    if (!cursor) return { json: { ...album, photos: [photo(11, 7)], photoPage: { total: 2, nextCursor: 'next' } } };
    started.resolve();
    await reply.promise;
    return { status: 403, json: { message: '夹具已撤权' } };
  } });
  await f.open();
  await card(f.page, 11).waitFor();
  assert.deepEqual(f.reads, [null]);
  await visible(f.page, 'visible');
  await started.promise;
  await visible(f.page, 'hidden');
  reply.resolve();
  await f.page.getByRole('alert').filter({ hasText: '相册已移除或你已无权查看' }).first().waitFor();
  await card(f.page, 11).waitFor({ state: 'detached' });
  assert.deepEqual(f.reads, [null, 'next']);
  assert.deepEqual(f.authors, []);
});

test('leaving a paused album discards its pending continuation', async t => {
  const f = await fixture(t, { project: cursor => {
    assert.equal(cursor, null);
    return { json: { ...album, photos: [photo(11, 7)], photoPage: { total: 2, nextCursor: 'next' } } };
  } });
  await f.open();
  await card(f.page, 11).waitFor();
  await f.page.getByRole('button', { name: '返回上一页', exact: true }).first().click();
  await f.page.waitForURL(url => !url.searchParams.has('projectId'));
  await visible(f.page, 'visible');
  await card(f.page, 11).waitFor({ state: 'detached' });
  assert.deepEqual(f.reads, [null]);
  assert.deepEqual(f.authors, []);
});

test('name lookup starts when visible, pauses between batches and preserves uploader filtering', { timeout: 15000 }, async t => {
  const firstBatch = Promise.withResolvers();
  const releaseAuthors = Promise.withResolvers();
  t.after(() => releaseAuthors.resolve());
  const rows = [7, 8, 9, 10, 11].map((owner, i) => photo(i + 11, owner));
  const f = await fixture(t, { project: () => ({ json: { ...album, photos: rows, photoPage: { total: 5, nextCursor: null } } }),
    async author(id) {
      if (id === 10) firstBatch.resolve();
      if (id < 11) await releaseAuthors.promise;
    } });
  await f.open();
  await card(f.page, 11).waitFor();
  await f.page.getByRole('button', { name: '打开功能', exact: true }).click();
  await f.page.getByRole('checkbox', { name: '只看我上传的' }).press('Space');
  await card(f.page, 12).waitFor({ state: 'detached' });
  assert.deepEqual(f.authors, []);
  await visible(f.page, 'visible');
  await firstBatch.promise;
  await visible(f.page, 'hidden');
  releaseAuthors.resolve();
  await f.page.waitForTimeout(350);
  assert.deepEqual(f.authors.slice().sort((a, b) => a - b), [7, 8, 9, 10]);
  await visible(f.page, 'visible');
  await card(f.page, 11).getByText('摄影者 7', { exact: true }).waitFor();
  assert.equal(await card(f.page, 12).count(), 0);
  await f.page.getByRole('button', { name: '打开功能', exact: true }).click();
  await f.page.getByRole('checkbox', { name: '只看我上传的' }).press('Space');
  await card(f.page, 15).getByText('摄影者 11', { exact: true }).waitFor();
  assert.deepEqual(f.authors.slice().sort((a, b) => a - b), [7, 8, 9, 10, 11]);
});
