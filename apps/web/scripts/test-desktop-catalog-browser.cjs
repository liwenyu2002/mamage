const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const dist = path.resolve(process.env.MAMAGE_CATALOG_QA_DIST || path.join(__dirname, '../dist'));
const origin = 'http://desktop-catalog.fixture';
const type = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css' };
const bytes = new Map();
const photo = id => ({ id, thumbUrl: `/api/image/photo-${id}.svg`, type: 'photo' });
const catalog = {
  id: 101, name: '桌面相册', count: 10, updatedAt: '2026-10-12T10:00:00Z',
  image: '/api/image/legacy-cover.svg', coverThumbUrl: '/api/image/selected-cover.svg',
  previewImages: [11, 12, 13, 14].map(photo),
};
let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function fixture(t, { width = 1440, album = catalog, previewStatus = 200, desktopStatus = 200, waitForUser } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, isMobile: width <= 430,
    hasTouch: width <= 430, reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  t.after(() => page.close());
  const calls = [];
  let currentAlbum = album;
  await page.addInitScript(() => {
    localStorage.setItem('mamage_jwt_token', 'offline-catalog-fixture');
    localStorage.setItem('mamage-folder-style:v1:7', 'glass');
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()), { pathname } = url;
    if (url.origin !== origin) return route.abort();
    if (!pathname.startsWith('/api/')) {
      const file = ['/', '/demo'].includes(pathname) ? 'index.html' : pathname.slice(1);
      if (!type[path.extname(file)]) return route.abort();
      if (!bytes.has(file)) bytes.set(file, fs.readFile(path.join(dist, file)));
      return route.fulfill({ contentType: type[path.extname(file)], body: await bytes.get(file) });
    }
    calls.push(url);
    if (pathname.startsWith('/api/image/')) return route.fulfill({
      contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"/>',
    });
    if (pathname === '/api/users/me') {
      await waitForUser;
      return route.fulfill({ json: {
        id: 7, name: '夹具用户', role: 'editor', activeUnitId: 2, organization_id: 1,
        permissions: ['photos.view', 'projects.view'],
      } });
    }
    if (pathname === '/api/workspaces') return route.fulfill({ json: {
      enabled: true, activeUnitId: 2, units: [{ id: 2, name: '夹具小组', role: 'editor' }],
    } });
    if (pathname === '/api/folder-shares/6') return route.fulfill({ json: {
      share: { folderId: 'root', mode: 'view' }, albums: [],
      groups: [{ id: 'root', name: '共享素材', parentId: null, projectIds: [] }],
    } });
    if (pathname === '/api/album-desktop') {
      if (desktopStatus !== 200) return route.fulfill({ status: desktopStatus, json: { message: '无权查看桌面' } });
      return route.fulfill({ json: {
        albums: [currentAlbum], groups: [], sharedAlbums: [], sharedFolders: [],
        preferences: { pins: [], colors: {} }, scope: { userId: 7, organizationId: 1, unitId: 2 },
        workspaceRevision: 1, userRevision: 1,
      } });
    }
    if (pathname === '/api/projects/search') {
      const offset = Number(url.searchParams.get('offset'));
      return route.fulfill({ json: { albums: [{ id: offset + 1, name: `校园相册${offset + 1}`, photoCount: 0 }],
        hasMore: offset === 0 } });
    }
    if (pathname === '/api/projects/list') {
      const page = Number(url.searchParams.get('page'));
      return route.fulfill({ json: { list: [{ id: page, name: `相册列表第${page}页`, photoCount: 0 }],
        page, total: 25, hasMore: page === 1 } });
    }
    if (pathname === '/api/projects/101/previews') {
      if (previewStatus !== 200) return route.fulfill({ status: previewStatus, json: {} });
      return route.fulfill({ json: { list: [12, 15, 16, 11, 14, 17].map(photo) } });
    }
    if (pathname === '/api/photos' && url.searchParams.get('random') === '1') {
      return route.fulfill({ json: { list: [21, 22, 23].map(photo) } });
    }
    if (pathname === '/api/photos/search') return route.fulfill({ json: { list: [], total: 0, hasMore: false } });
    if (pathname === '/api/projects/import-status') return route.fulfill({ json: { statuses: {} } });
    return route.fulfill({ json: {} });
  });
  return { page, calls, setAlbum: value => { currentAlbum = value; } };
}

for (const width of [1440, 390]) test(`普通桌面 ${width}px 首次只读一次目录，直接显示签名封面和首批缩略图`, async t => {
  const { page, calls, setAlbum } = await fixture(t, { width });
  await page.goto(origin + '/');
  const card = page.getByRole('article', { name: catalog.name, exact: true });
  const previews = card.locator('.project-card__thumb:not([hidden])');
  await previews.nth(2).waitFor();
  assert.equal(await card.locator('.project-card__open img').getAttribute('src'), catalog.coverThumbUrl);
  assert.equal(await previews.first().locator('img').getAttribute('src'), photo(11).thumbUrl);
  await page.waitForTimeout(500);
  const catalogReads = () => calls.map(url => url.pathname).filter(name =>
    ['/api/album-desktop', '/api/projects/list', '/api/projects/101/previews'].includes(name));
  assert.deepEqual(catalogReads(), ['/api/album-desktop']);

  if (width === 1440) {
    await previews.first().hover();
    await previews.nth(4).waitFor();
    assert.equal(await previews.first().locator('img').getAttribute('src'), photo(11).thumbUrl);
    await page.mouse.move(1, 1);
    await previews.nth(4).waitFor({ state: 'hidden' });
    await previews.first().hover();
    await previews.nth(4).waitFor();
    assert.deepEqual(catalogReads(), ['/api/album-desktop', '/api/projects/101/previews']);
    await page.mouse.move(1, 1);
    setAlbum({ ...catalog, count: 4, coverThumbUrl: '/api/image/refreshed-cover.svg', previewImages: [31, 32, 33, 34].map(photo) });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await card.getByRole('button', { name: '打开相册 桌面相册' }).locator('img[src="/api/image/refreshed-cover.svg"]').waitFor();
    await previews.first().hover();
    assert.equal(await previews.first().locator('img').getAttribute('src'), photo(31).thumbUrl);
    assert.deepEqual(catalogReads(), ['/api/album-desktop', '/api/projects/101/previews', '/api/album-desktop']);
  }
  const expectedPhoto = width === 1440 ? 31 : 11;
  await previews.first().click();
  await page.waitForURL(url => url.searchParams.get('projectId') === '101' && url.searchParams.get('photoId') === String(expectedPhoto));
});

for (const status of [404, 403]) test(`旧桌面预览接口返回 ${status} 时只按原契约降级`, async t => {
  const { coverThumbUrl, previewImages, ...legacyAlbum } = catalog;
  const { page, calls } = await fixture(t, { album: legacyAlbum, previewStatus: status });
  await page.goto(origin + '/');
  const card = page.getByRole('article', { name: catalog.name, exact: true });
  await card.waitFor();
  assert.equal(await card.locator('.project-card__open img').getAttribute('src'), legacyAlbum.image);
  if (status === 404) await card.locator(`img[src="${photo(21).thumbUrl}"]`).waitFor();
  else await page.waitForTimeout(500);
  assert.equal(calls.filter(url => url.pathname === '/api/projects/101/previews').length, 1);
  assert.equal(calls.filter(url => url.searchParams.get('random') === '1').length, status === 404 ? 1 : 0);
  assert.ok(calls.every(url => url.pathname !== '/api/projects/list'));
});

for (const ext of ['js', 'css']) test(`桌面 ${ext} 下载中断时只补取一次资源，目录仍只读一次`, async t => {
  const { page, calls } = await fixture(t);
  let attempts = 0;
  await page.route(`**/bundle.album-desktop.*.${ext}`, route => {
    if (++attempts === 1) return route.fulfill({ status: 503, body: '' });
    return route.fallback();
  });
  await page.goto(origin + '/');
  const card = page.getByRole('article', { name: catalog.name, exact: true });
  await card.or(page.getByRole('alert').filter({ hasText: '相册桌面加载失败' })).waitFor();
  assert.equal(attempts, 2);
  assert.ok(await card.isVisible());
  assert.equal(calls.filter(url => url.pathname === '/api/album-desktop').length, 1);
});

test('共享文件夹脚本连续失败后可手动重试，始终不读私人目录', async t => {
  const { page, calls } = await fixture(t);
  let attempts = 0;
  await page.route('**/bundle.shared-folder-view.*.js', route => {
    if (++attempts <= 2) return route.abort('failed');
    return route.fallback();
  });
  await page.goto(origin + '/?sharedFolder=6');
  const alert = page.getByRole('alert').filter({ hasText: '共享文件夹加载失败' });
  await alert.waitFor();
  assert.equal(attempts, 2);
  await alert.getByRole('button', { name: '重新加载' }).click();
  await page.getByRole('region', { name: '共享文件夹内容' }).waitFor();
  assert.equal(attempts, 3);
  assert.ok(calls.every(url => !['/api/album-desktop', '/api/projects/list'].includes(url.pathname)));
  assert.equal(calls.filter(url => url.pathname === '/api/folder-shares/6').length, 1);
});

test('桌面接口拒绝访问时不从分页列表回退', async t => {
  const { page, calls } = await fixture(t, { desktopStatus: 403 });
  await page.goto(origin + '/');
  await page.getByRole('alert').getByText('无权查看桌面').waitFor();
  assert.ok(calls.every(url => url.pathname !== '/api/projects/list' && !url.pathname.endsWith('/previews')));
});

test('新版桌面展开预览返回 404 时不再探测旧照片接口', async t => {
  const { page, calls } = await fixture(t, { previewStatus: 404 });
  await page.goto(origin + '/');
  const thumb = page.getByRole('article', { name: catalog.name }).locator('.project-card__thumb').first();
  const preview = page.waitForResponse(response => new URL(response.url()).pathname === '/api/projects/101/previews');
  await thumb.hover();
  assert.equal((await preview).status(), 404);
  await page.getByRole('group', { name: '桌面相册 照片预览', exact: true })
    .and(page.locator('[aria-busy="false"]')).waitFor();
  assert.ok(calls.every(url => url.searchParams.get('random') !== '1'));
});

test('/?q=校园 相关相册按偏移量追加预览，不读取桌面或公开列表', async t => {
  const { page, calls } = await fixture(t);
  await page.goto(origin + '/?q=校园');
  const related = page.getByRole('region', { name: '相关相册' });
  await related.getByRole('button', { name: '校园相册1', exact: true }).waitFor();
  assert.equal(await related.getByRole('article').count(), 0);
  await related.getByRole('button', { name: '预览相册' }).click();
  await related.getByRole('article', { name: '校园相册1' }).waitFor();
  const more = related.getByRole('button', { name: '加载更多相册', exact: true });
  await more.click();
  await related.getByRole('article', { name: '校园相册2' }).waitFor();
  assert.equal(await related.getByRole('article', { name: '校园相册1' }).count(), 1);
  assert.equal(await more.count(), 0);
  const requests = calls.filter(url => url.pathname === '/api/projects/search');
  assert.deepEqual(requests.map(url => Object.fromEntries(url.searchParams)), [
    { q: '校园', limit: '6' }, { q: '校园', limit: '6', offset: '1' },
  ]);
  assert.ok(calls.every(url => !['/api/album-desktop', '/api/projects/list'].includes(url.pathname)));
});

test('/demo 保留项目列表分页', async t => {
  const account = Promise.withResolvers();
  t.after(account.resolve);
  const { page, calls } = await fixture(t, { waitForUser: account.promise });
  const firstPage = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/projects/list' && url.searchParams.get('page') === '1';
  });
  await page.goto(origin + '/demo');
  // The public list can complete before the signed-in account is known.
  await firstPage;
  await page.getByText('正在检查登录状态', { exact: true }).waitFor();
  account.resolve();
  await page.getByRole('article', { name: '相册列表第1页' }).waitFor();
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await page.getByRole('article', { name: '相册列表第2页' }).waitFor();
  const requests = calls.filter(url => url.pathname === '/api/projects/list');
  assert.deepEqual(requests.map(url => url.searchParams.get('page')), ['1', '2']);
  assert.ok(requests.every(url => url.searchParams.get('demo') === '1'));
  assert.ok(calls.every(url => !['/api/album-desktop', '/api/projects/search'].includes(url.pathname)));
});
