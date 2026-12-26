const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');

const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const dist = path.resolve(process.env.MAMAGE_DETAIL_QA_DIST || path.join(__dirname, '../dist'));
const measure = process.env.MAMAGE_DETAIL_QA_MEASURE === '1';
const origin = 'http://project-detail.fixture';
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="100%" height="100%" fill="#456"/></svg>';
const button = (page, name) => page.getByRole('button', { name, exact: true });
const card = (page, id) => page.locator(`.detail-photo-item[data-photo-id="${id}"]`);
const photo = (id, overrides) => ({
  id, projectId: 1, title: `照片 ${id}`, type: 'normal', url: '/api/image/fixture.svg',
  thumbUrl: '/api/image/fixture.svg', width: 320, height: 200, aiStatus: 'done',
  unitId: 1, photographerId: 7, photographerName: '原有署名', ...overrides,
});
const actor = {
  id: 7, role: 'admin', name: 'Fixture', organization_id: 1, activeUnitId: 1,
  metadataEditScope: 'unit', photoDeleteScope: 'unit',
  permissions: ['projects.view', 'photos.view', 'photos.edit', 'photos.delete', 'upload.photo'],
};

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function fixture(t, photos, { sections = [], authorReads = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const authors = new Map();
  if (authorReads) for (const { photographerId } of photos) {
    if (!authors.has(photographerId)) authors.set(photographerId, Promise.withResolvers());
  }
  t.after(() => {
    for (const response of authors.values()) response.resolve();
    return context.close();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const album = { id: 1, unitId: 1, adminId: 7, name: '相册详情夹具', count: photos.length,
    images: photos, timelineEnabled: sections.length > 0, timelineSections: sections };
  await page.addInitScript(trackAuthorReads => {
    localStorage.setItem('mamage_jwt_token', 'project-detail-fixture');
    if (!trackAuthorReads) return;
    window.authorRequests = [];
    window.abortedAuthors = [];
    const fetch = window.fetch;
    window.fetch = (input, options) => {
      const source = input instanceof Request ? input.url : input;
      const id = new URL(source, location.href).pathname.match(/^\/api\/users\/(\d+)$/)?.[1];
      if (id) {
        window.authorRequests.push(Number(id));
        options?.signal?.addEventListener('abort', () => window.abortedAuthors.push(Number(id)), { once: true });
      }
      return fetch(input, options);
    };
  }, authorReads);
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET') return route.abort();
    const endpoint = url.pathname;
    if (endpoint === '/api/image/fixture.svg') return route.fulfill({ contentType: 'image/svg+xml', body: image });
    const author = endpoint.match(/^\/api\/users\/(\d+)$/);
    if (author) {
      const id = Number(author[1]);
      await authors.get(id)?.promise;
      return route.fulfill({ json: { name: `摄影者 ${id}` } }).catch(() => {});
    }
    if (endpoint === '/api/users/me') return route.fulfill({ json: actor });
    if (endpoint === '/api/workspaces') return route.fulfill({ json: { enabled: true, activeUnitId: 1, units: [{ id: 1, name: '测试', role: 'manager' }] } });
    if (endpoint === '/api/projects/1') return route.fulfill({ json: album });
    if (endpoint === '/api/projects/list') return route.fulfill({ json: { list: [album], total: 1 } });
    if (endpoint === '/api/album-desktop') return route.fulfill({ json: {
      albums: [album], groups: [], sharedAlbums: [], sharedFolders: [], workspaceRevision: 1, userRevision: 1,
      preferences: { pins: [], recentItems: [], colors: {} }, scope: { userId: 7, organizationId: 1, unitId: 1 },
    } });
    if (endpoint.startsWith('/api/')) return route.fulfill({ json: {} });
    const file = path.join(dist, endpoint === '/' ? 'index.html' : endpoint);
    if (!file.startsWith(dist + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return route.abort();
    return route.fulfill({ path: file });
  });
  const cdp = measure ? await context.newCDPSession(page) : null;
  await cdp?.send('Profiler.enable');
  await cdp?.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  async function counts() {
    if (!cdp) return {};
    const { result } = await cdp.send('Profiler.takePreciseCoverage');
    return Object.fromEntries(['getPhotoTimelineSectionId', 'albumRecommendationScope'].map(name => [
      name, result.filter(script => script.url.startsWith(origin + '/'))
        .flatMap(script => script.functions).filter(fn => fn.functionName === name)
        .reduce((count, fn) => count + fn.ranges[0].count, 0),
    ]));
  }
  return { page, authors, counts };
}

for (const extraOrphans of [0, 200]) {
  const orphanCount = extraOrphans + 3;
  test(`timeline selection covers all ${orphanCount} unclassified photos after locating their section`, async t => {
    const sections = Array.from({ length: 40 }, (_, index) => ({ id: index + 1, name: `环节 ${index + 1}`, sortOrder: index }));
    const photos = Array.from({ length: 2000 }, (_, index) => photo(index + 1, {
      timelineSectionId: index === 0 || index === 1999 ? 900
        : index === 120 || (index >= 1700 && index < 1700 + extraOrphans) ? null : index % sections.length + 1,
    }));
    const { page, counts } = await fixture(t, photos, { sections });
    await page.goto(origin + '/?projectId=1');
    const rail = page.getByRole('navigation', { name: '时间轴快速导航' });
    const locate = rail.getByRole('link', { name: new RegExp(`^未归类\\s*${orphanCount}$`) });
    const orphanId = (await locate.getAttribute('href')).slice(1);
    const orphan = page.locator('#' + orphanId);
    const cards = page.locator('.detail-gallery .detail-photo-item');
    await cards.first().waitFor();
    const initial = await counts();
    for (const id of [1, 121, 2000]) assert.equal(await card(page, id).count(), 0);

    await locate.press('Enter');
    await page.waitForFunction(id => {
      const first = document.getElementById(id)?.querySelector('[data-photo-id="1"]');
      const rect = first?.getBoundingClientRect();
      return document.activeElement?.id === id && rect && rect.top < innerHeight && rect.bottom > 0;
    }, orphanId);
    assert.equal(await locate.getAttribute('aria-current'), 'location');
    assert.equal(await orphan.locator('.detail-timeline-count').textContent(), `${orphanCount} 张`);
    await button(page, '选择').click();
    const selectAll = orphan.getByRole('checkbox');
    await selectAll.waitFor();
    if (extraOrphans) assert.equal(await card(page, 2000).count(), 0, '组尾照片尚未挂载');
    const enteringSelection = await counts();
    await selectAll.press('Space');
    const all = orphan.getByRole('checkbox', { name: '取消全选未归类', checked: true });
    await all.waitFor();
    const selecting = await counts();
    if (measure) {
      t.diagnostic(JSON.stringify({ initial, enteringSelection, selecting }));
      assert.ok(initial.getPhotoTimelineSectionId >= photos.length && initial.getPhotoTimelineSectionId < photos.length + 100);
      assert.ok(enteringSelection.getPhotoTimelineSectionId < 100);
      assert.ok(selecting.getPhotoTimelineSectionId < 100);
    }
    const selection = page.getByRole('navigation', { name: '相册底部操作', exact: true });
    await selection.getByText(`已选 ${orphanCount} 项`, { exact: true }).waitFor();
    await card(page, 121).getByRole('button', { pressed: true }).waitFor();
    const mountedAtHead = await cards.count();
    assert.ok(mountedAtHead < 150);
    if (extraOrphans) {
      assert.equal(await card(page, 2000).count(), 0, '组尾参与全选，仍未挂载');
      await page.evaluate(() => window.scrollTo({ top: document.scrollingElement.scrollHeight, behavior: 'instant' }));
    }
    await card(page, 2000).getByRole('button', { pressed: true }).waitFor();
    const mountedAtTail = await cards.count();
    assert.ok(mountedAtTail < 150);
    t.diagnostic(`未归类 ${orphanCount} 张，组首/组尾挂载 ${mountedAtHead}/${mountedAtTail} 张图库卡片`);
    await locate.click();
    await card(page, 1).getByRole('button', { pressed: true }).click();
    assert.equal(await selectAll.evaluate(input => input.indeterminate), true);
    await selection.getByText(`已选 ${orphanCount - 1} 项`, { exact: true }).waitFor();
    await selectAll.press('Space');
    await all.press('Space');
    assert.equal(await selectAll.isChecked(), false);
  });
}

test('photographer names apply together and preserve existing credits', async t => {
  const photos = [8, 9, 10, 11, 12, 8, 8].map((owner, index) => photo(index + 1, {
    photographerId: owner, photographerName: index === 5 ? '原有署名' : null,
    ...(index === 6 && { photographer_name: '历史署名' }),
  }));
  const { page, authors } = await fixture(t, photos, { authorReads: true });
  await page.goto(origin + '/?projectId=1');
  await page.waitForFunction(() => window.authorRequests.length === 4);
  for (const id of [8, 9, 10, 11]) authors.get(id).resolve();
  await page.waitForFunction(() => window.authorRequests.length === 5);
  assert.equal(await card(page, 1).getByText('摄影者 8', { exact: true }).count(), 0);
  authors.get(12).resolve();
  await card(page, 1).getByText('摄影者 8', { exact: true }).waitFor();
  await card(page, 5).getByText('摄影者 12', { exact: true }).waitFor();
  assert.equal(await card(page, 6).getByText('原有署名', { exact: true }).count(), 1);
  assert.equal(await card(page, 7).getByText('历史署名', { exact: true }).count(), 1);
  assert.deepEqual(await page.evaluate(() => window.authorRequests), [8, 9, 10, 11, 12]);
});

test('leaving the album aborts active photographer reads and skips later batches', async t => {
  const photos = [8, 9, 10, 11, 12].map((owner, index) => photo(index + 1, {
    photographerId: owner, photographerName: null,
  }));
  const { page } = await fixture(t, photos, { authorReads: true });
  await page.goto(origin + '/?projectId=1');
  await page.waitForFunction(() => window.authorRequests.length === 4);
  await page.getByRole('button', { name: '返回上一页', exact: true }).first().click();
  await page.locator('.album-desktop').waitFor();
  await page.waitForFunction(() => window.abortedAuthors.length === 4);
  assert.deepEqual(await page.evaluate(() => window.abortedAuthors), [8, 9, 10, 11]);
  assert.deepEqual(await page.evaluate(() => window.authorRequests), [8, 9, 10, 11]);
});

test('recommendations are evaluated only while the menu or review is open', async t => {
  const photos = [photo(1, { aiScore: 94 }), photo(2, { aiScore: 31 })];
  const { page, counts } = await fixture(t, photos);
  await page.goto(origin + '/?projectId=1');
  await card(page, 2).waitFor();
  const idle = await counts();
  await button(page, '打开功能').click();
  const entry = button(page, '查看 AI 推荐照片');
  assert.match(await entry.innerText(), /当前范围 1 张/);
  const opened = await counts();
  if (measure) {
    t.diagnostic(JSON.stringify({ idle, opened }));
    assert.equal(idle.albumRecommendationScope, 0);
    assert.equal(opened.albumRecommendationScope, 1);
  }
  await entry.click();
  await page.getByRole('region', { name: 'AI 推荐照片' }).waitFor();
  assert.equal(await card(page, 1).count(), 1);
  assert.equal(await card(page, 2).count(), 0);
  await button(page, '返回相册').click();
  await card(page, 2).waitFor();
});
