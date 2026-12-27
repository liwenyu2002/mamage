const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const dist = process.env.MAMAGE_COMPACT_LIST_DIST;
const origin = 'http://compact-album-list.fixture';
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="90"/>';
const contentType = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css' };
const actor = { id: 7, organization_id: 2, activeUnitId: 3, name: '夹具用户',
  role: 'editor', permissions: ['photos.view', 'projects.view'], ownPhotosOnly: true };
const album = { id: 24, name: '仅看本人', updatedAt: '2026-03-01', coverThumbUrl: '/api/image/own-cover.svg' };
const previews = Array.from({ length: 10 }, (_, i) => ({
  id: i + 120, thumbUrl: '/api/image/own-' + i + '.svg',
}));

async function fixture(t) {
  assert.ok(dist, 'MAMAGE_COMPACT_LIST_DIST must point to an isolated build');
  const browser = await chromium.launch({ args: [
    '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND',
  ] });
  t.after(() => browser.close());
  const hits = [], errors = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('mamage_jwt_token', 'offline-fixture'));
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    const endpoint = url.pathname;
    if (!endpoint.startsWith('/api/')) {
      const file = ['/', '/demo'].includes(endpoint) ? 'index.html' : endpoint.slice(1);
      const type = contentType[path.extname(file)];
      if (!type) return route.abort();
      return route.fulfill({ contentType: type, body: await fs.readFile(path.join(dist, file)) });
    }
    hits.push({ endpoint, query: url.searchParams, method: request.method(), unit: request.headers()['x-mamage-unit-id'] });
    if (endpoint.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/svg+xml', body: image });
    if (endpoint === '/api/users/me') return route.fulfill({ json: actor });
    if (endpoint === '/api/workspaces') return route.fulfill({ json: { enabled: true, activeUnitId: 3,
      units: [{ id: 3, name: '夹具工作组', role: 'editor' }] } });
    if (endpoint === '/api/photos/search') return route.fulfill({ json: { list: [], total: 0 } });
    if (endpoint === '/api/projects/search') {
      const q = url.searchParams.get('q');
      if (q === 'forbidden') return route.fulfill({ status: 403, json: { error: 'forbidden' } });
      const albums = q === 'legacy' ? [{ id: 30, name: '旧相册', photoCount: 9 }] : [
        { id: album.id, name: album.name, coverUrl: album.coverThumbUrl, photoCount: 120 },
        { id: 25, name: '空相册', photoCount: 0 },
      ];
      return route.fulfill({ json: { albums, hasMore: false } });
    }
    if (endpoint === '/api/projects/list') {
      const keyword = url.searchParams.get('keyword');
      const listPage = Number(url.searchParams.get('page'));
      if (keyword === 'forbidden') return route.fulfill({ status: 403, json: { error: 'forbidden' } });
      if (keyword === 'legacy') return route.fulfill({ json: { list: [
        { id: 30, name: '旧相册', photoIds: Array.from({ length: 9 }, (_, i) => i + 1) },
      ], total: 1 } });
      return route.fulfill({ json: { view: 'compact', page: listPage, hasMore: listPage === 1, total: 25,
        list: [{ ...album, photoCount: 120, previewImages: previews.slice(0, 6) },
          { id: 25, name: '空相册', photoCount: 0, previewImages: [] }] } });
    }
    if (endpoint === '/api/projects/24/previews') {
      const previous = hits.filter(hit => hit.endpoint === endpoint).length;
      return previous === 1
        ? route.fulfill({ json: { list: previews } })
        : route.fulfill({ status: 404, json: {} });
    }
    if (endpoint === '/api/projects/30/previews') return route.fulfill({ status: 404, json: {} });
    if (endpoint === '/api/photos') return route.fulfill({ json: [{ id: 301, thumbUrl: '/api/image/legacy-cover.svg' }] });
    return route.fulfill({ json: {} });
  });

  const requests = endpoint => hits.filter(hit => hit.endpoint === endpoint);
  const card = title => page.locator('.app-search-project-results').getByRole('article', { name: title, exact: true });
  const search = page.locator('.mamage-nav-search-input');
  return { page, hits, errors, requests, card, search };
}

test('/demo 紧凑相册使用授权作品数和封面，翻页刷新预览，区分拒权和旧服务', async t => {
  const { page, hits, errors, requests, card, search } = await fixture(t);
  await page.goto(origin + '/demo?q=modern', { waitUntil: 'domcontentloaded' });
  const own = card('仅看本人');
  const seed = own.locator('.project-card__thumb').first();
  await own.locator('.project-card__cover-image img.is-ready.is-active[src$="/own-cover.svg"]').waitFor();
  assert.equal(await own.locator('.project-card__count').innerText(), '120 作品');
  assert.equal(await card('空相册').locator('.project-card__count').innerText(), '0 作品');
  assert.equal(requests('/api/projects/24/previews').length, 0);
  await seed.hover();
  await own.locator('.project-card__thumb img[src$="/own-9.svg"]').waitFor();
  assert.equal(requests('/api/projects/24/previews').length, 1);
  await page.locator('.app-search-project-results').getByRole('button', { name: '下一页' }).click();
  await page.waitForFunction(() => !document.querySelector('.app-search-project-results img[src$="/own-9.svg"]'));
  const deniedPreview = page.waitForResponse(response => response.url().includes('/api/projects/24/previews') && response.status() === 404);
  await seed.hover();
  await deniedPreview;
  await own.locator('.project-card__thumb-grid[aria-busy="false"]').waitFor();
  assert.equal(requests('/api/projects/24/previews').length, 2);
  assert.equal(requests('/api/photos').length, 0);
  assert.deepEqual(requests('/api/projects/list').map(hit => hit.query.get('page')), ['1', '2']);

  await search.fill('forbidden');
  await search.press('Enter');
  await page.getByRole('alert').filter({ hasText: /没有操作权限|forbidden/i }).waitFor();
  assert.equal(await page.locator('.app-search-project-results .project-card').count(), 0);
  assert.equal(requests('/api/projects/list').filter(hit => hit.query.get('keyword') === 'forbidden').length, 1);
  assert.equal(requests('/api/photos').length, 0);

  await page.goto(origin + '/demo?q=legacy', { waitUntil: 'domcontentloaded' });
  const legacy = card('旧相册');
  await legacy.locator('.project-card__cover-image img.is-ready[src$="/legacy-cover.svg"]').waitFor();
  assert.equal(await legacy.locator('.project-card__count').innerText(), '9 作品');
  assert.deepEqual(requests('/api/photos').map(hit => [hit.query.get('projectId'), hit.query.get('random'), hit.unit]), [['30', '1', undefined]]);
  assert.equal(requests('/api/projects/search').length, 0);
  assert.deepEqual(requests('/api/projects/list').map(hit => hit.query.get('keyword')), ['modern', 'modern', 'forbidden', 'legacy']);
  assert.ok(requests('/api/projects/list').every(hit => hit.query.get('view') === 'compact' && hit.query.get('demo') === '1' && !hit.unit));
  assert.ok(hits.every(hit => hit.method === 'GET'));
  assert.deepEqual(errors, []);
});

test('相关相册按工作组展示授权作品数和封面，拒权清空，仅预览旧服务时回退', async t => {
  const { page, hits, errors, requests, card, search } = await fixture(t);
  await page.goto(origin + '/?q=modern', { waitUntil: 'domcontentloaded' });
  const related = page.getByRole('region', { name: '相关相册' });
  const compact = related.getByRole('button', { name: album.name, exact: true });
  await compact.locator('img[src$="/own-cover.svg"]').waitFor();
  assert.match(await compact.innerText(), /共 120 张/);
  assert.match(await related.getByRole('button', { name: '空相册' }).innerText(), /共 0 张/);
  assert.equal(requests('/api/projects/24/previews').length, 0);
  const denied = page.waitForResponse(response => new URL(response.url()).pathname === '/api/projects/search' && response.status() === 403);
  await search.fill('forbidden');
  await search.press('Enter');
  await denied;
  await related.waitFor({ state: 'detached' });
  assert.equal(requests('/api/photos').length, 0);

  await page.goto(origin + '/?q=legacy', { waitUntil: 'domcontentloaded' });
  await related.getByRole('button', { name: '预览相册' }).click();
  const legacy = card('旧相册');
  await legacy.locator('.project-card__cover-image img.is-ready[src$="/legacy-cover.svg"]').waitFor();
  assert.equal(await legacy.locator('.project-card__count').innerText(), '9 作品');
  assert.deepEqual(requests('/api/projects/30/previews').map(hit => hit.unit), ['3']);
  assert.deepEqual(requests('/api/photos').map(hit => [hit.query.get('projectId'), hit.query.get('random'), hit.unit]), [['30', '1', '3']]);
  assert.deepEqual(requests('/api/projects/search').map(hit => [hit.query.get('q'), hit.unit]),
    [['modern', '3'], ['forbidden', '3'], ['legacy', '3']]);
  assert.equal(requests('/api/projects/list').length, 0);
  assert.ok(hits.every(hit => hit.method === 'GET'));
  assert.deepEqual(errors, []);
});
