const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const dist = path.resolve(process.env.MAMAGE_FIRST_SCREEN_DIST || path.join(__dirname, '../dist'));
const origin = 'http://album-first-screen.fixture';
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"/>';
const actor = { id: 67, organization_id: 1, activeUnitId: 2, name: '夹具用户', role: 'editor', permissions: ['photos.view', 'projects.view'] };
const albums = Array.from({ length: 24 }, (_, i) => ({
  id: i + 101, name: `夹具相册 ${i + 101}`, count: 40, unitId: 2, image: `/api/image/cover-${i + 101}.svg`,
}));
const photo = id => ({ id, title: `夹具作品 ${id}`, url: `/api/image/origin-${id}.svg`, thumbUrl: `/api/image/thumb-${id}.svg` });
const photos = Array.from({ length: 100 }, (_, i) => photo(i + 1));
const folder = (id, name, parentId = null) => ({ id, name, parentId, kind: 'manual', createdBy: 67, canEdit: true, projectIds: [] });
const files = new Map();
const contentType = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css' };
let browser;

before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function fixture(t, { width = 1440, groups = [], workspaceDelay = 0, holdImages = false } = {}) {
  const mobile = width <= 430;
  const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: mobile, hasTouch: mobile,
    reducedMotion: 'reduce', serviceWorkers: 'block' });
  let releaseImages;
  const imageGate = new Promise(resolve => { releaseImages = resolve; });
  const hits = [], errors = [], writes = [];
  t.after(async () => {
    releaseImages();
    await page.close();
    assert.deepEqual(errors, []);
    assert.deepEqual(writes, []);
  });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('mamage_jwt_token', 'offline-fixture');
    localStorage.setItem('mamage-folder-style:v1:67', 'glass');
  });
  await page.route('**/*', async route => {
    const request = route.request();
    const { origin: requestedOrigin, pathname } = new URL(request.url());
    if (requestedOrigin !== origin) return route.abort();
    if (!pathname.startsWith('/api/')) {
      const file = pathname === '/' ? 'index.html' : pathname === '/share/test' ? 'public-share.html' : pathname.slice(1);
      if (!contentType[path.extname(file)]) return route.abort();
      if (!files.has(file)) {
        files.set(file, fs.readFile(path.join(dist, file)).catch(error => {
          if (file !== 'public-share.html' || error.code !== 'ENOENT') throw error;
          return fs.readFile(path.join(dist, 'index.html'));
        }));
      }
      return route.fulfill({ contentType: contentType[path.extname(file)], body: await files.get(file) });
    }
    if (request.method() !== 'GET') writes.push(pathname);
    hits.push({ pathname, unit: request.headers()['x-mamage-unit-id'] });
    if (pathname.startsWith('/api/image/')) {
      if (holdImages) await imageGate;
      return route.fulfill({ contentType: 'image/svg+xml', body: image });
    }
    if (pathname === '/api/users/me') return route.fulfill({ json: actor });
    if (pathname === '/api/workspaces') {
      if (workspaceDelay) await new Promise(resolve => setTimeout(resolve, workspaceDelay));
      return route.fulfill({ json: { enabled: true, activeUnitId: 2, units: [{ id: 2, name: '夹具工作组', role: 'editor' }] } });
    }
    if (pathname === '/api/album-desktop') return route.fulfill({ json: {
      albums, groups, sharedAlbums: [], sharedFolders: [], canOrganize: true, workspaceRevision: 1, userRevision: 1,
      preferences: { pins: [], recentItems: [], colors: {} }, scope: { userId: 67, organizationId: 1, unitId: 2 },
    } });
    if (pathname === '/api/projects/list') return route.fulfill({ json: { list: albums, total: albums.length, hasMore: false } });
    const preview = pathname.match(/^\/api\/projects\/(\d+)\/previews$/);
    if (preview) return route.fulfill({ json: { list: Array.from({ length: 21 }, (_, i) => ({
      id: Number(preview[1]) * 100 + i, thumbUrl: `/api/image/preview-${preview[1]}-${i}.svg`,
    })) } });
    if (pathname === '/api/share/test') return route.fulfill({ json: { title: '公开分享夹具', photos, hasMore: false } });
    return route.fulfill({ json: {} });
  });
  return { page, hits, releaseImages };
}

test('工作空间详情到达后复用本组目录，卡片预览按交互加载，侧栏仍可接收拖放', async t => {
  const { page, hits } = await fixture(t, { groups: [folder('target', '目标文件夹')], workspaceDelay: 800 });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  const card = page.getByRole('article', { name: '夹具相册 101', exact: true });
  const thumbnails = card.locator('.project-card__thumb');
  const requested = () => [...new Set(hits.filter(({ pathname }) => pathname.startsWith('/api/image/preview-101-'))
    .map(({ pathname }) => pathname))].sort();
  await page.getByRole('navigation', { name: '相册目录' }).getByText('夹具工作组', { exact: true }).waitFor();
  await page.waitForFunction(() => {
    const imgs = [...(document.querySelector('[aria-label="夹具相册 101"]')?.querySelectorAll('.project-card__thumb:not([hidden]) img') || [])];
    return imgs.length === 3 && imgs.every(img => img.naturalWidth > 0);
  });
  await page.waitForTimeout(500);
  t.diagnostic(JSON.stringify({ initialCatalogs: hits.filter(({ pathname }) => pathname === '/api/album-desktop').length,
    coldCardImages: requested().length }));
  assert.deepEqual(hits.filter(({ pathname }) => pathname === '/api/album-desktop').map(({ unit }) => unit), ['2']);
  assert.deepEqual(requested(), [0, 1, 2].map(i => `/api/image/preview-101-${i}.svg`));
  assert.equal(await thumbnails.nth(3).locator('img').getAttribute('src'), null);
  await thumbnails.first().hover();
  await thumbnails.nth(19).waitFor();
  await page.waitForFunction(() => {
    const imgs = document.querySelectorAll('[aria-label="夹具相册 101"] .project-card__thumb img');
    return imgs.length === 20 && [...imgs].every(img => img.naturalWidth > 0);
  });
  assert.equal(requested().length, 20);
  await page.mouse.move(1, 1);
  await thumbnails.nth(19).waitFor({ state: 'hidden' });
  await card.getByRole('button', { name: '打开相册 夹具相册 101', exact: true }).focus();
  await page.keyboard.press('Tab');
  assert.equal(await thumbnails.first().evaluate(button => button === document.activeElement), true);
  await thumbnails.nth(19).waitFor();
  await page.keyboard.press('ArrowRight');
  assert.equal(await thumbnails.nth(1).evaluate(button => button === document.activeElement), true);
  await page.keyboard.press('Escape');
  await thumbnails.nth(19).waitFor({ state: 'hidden' });
  assert.equal(await thumbnails.first().evaluate(button => button === document.activeElement), true);

  const album = page.locator('.desktop-album[data-album-id="101"]');
  const target = page.locator('.acp-sidebar [data-collection-id="target"]');
  const transfer = await page.evaluateHandle(() => new DataTransfer());
  await album.dispatchEvent('dragstart', { dataTransfer: transfer });
  await target.dispatchEvent('dragover', { dataTransfer: transfer });
  await target.dispatchEvent('drop', { dataTransfer: transfer });
  const confirm = page.getByRole('dialog', { name: /确认移动相册/ });
  await confirm.getByText('目标文件夹', { exact: true }).waitFor();
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
});

test('手机打开目录只挂载一份，键盘选择、展开和滚动位置可恢复', async t => {
  const groups = Array.from({ length: 300 }, (_, i) => folder(`group-${i}`, `夹具文件夹 ${i}`));
  groups.push(folder('nested', '子文件夹', 'group-0'));
  const { page } = await fixture(t, { width: 390, groups });
  await page.goto(origin + '/?view=shared', { waitUntil: 'domcontentloaded' });
  const button = page.getByRole('button', { name: '打开相册目录', exact: true });
  const dialog = page.getByRole('dialog', { name: '相册目录', exact: true });
  const rows = page.locator('.acp-directory .acp-folder-node');
  await button.waitFor();
  t.diagnostic(JSON.stringify({ closedDirectoryRows: await rows.count() }));
  assert.equal(await rows.count(), 0);
  await button.press('Enter');
  await dialog.getByRole('button', { name: '展开 夹具文件夹 0', exact: true }).click();
  assert.equal(await rows.count(), 301);
  const scroller = dialog.locator('.acp-directory-scroll');
  const scrollTop = await scroller.evaluate(element => { element.scrollTop = 470; return element.scrollTop; });
  assert.ok(scrollTop > 0);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await rows.count(), 0);
  assert.equal(await button.evaluate(element => element === document.activeElement), true);
  await button.press('Enter');
  await dialog.getByRole('button', { name: '收起 夹具文件夹 0', exact: true }).waitFor();
  assert.equal(await scroller.evaluate(element => element.scrollTop), scrollTop);
  const child = dialog.getByRole('button', { name: '子文件夹 0', exact: true });
  await child.press('Enter');
  await page.waitForURL(url => url.searchParams.get('folder') === 'nested');
  await dialog.waitFor({ state: 'hidden' });
  await button.press('Enter');
  assert.equal(await child.getAttribute('aria-current'), 'page');
});

for (const width of [390, 1440]) {
  test(`公开分享瀑布流在图片未返回时保留占位 (${width}px)`, async t => {
    const { page, hits, releaseImages } = await fixture(t, { width, holdImages: true });
    await page.goto(origin + '/share/test', { waitUntil: 'domcontentloaded' });
    await page.locator('.share-gallery-grid .share-photo').last().waitFor();
    await page.getByLabel('瀑布流视图', { exact: true }).click();
    const last = page.locator('.share-gallery-masonry .share-photo').last();
    const { top, height, viewport } = await last.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return { top: rect.top, height: rect.height, viewport: innerHeight };
    });
    const requested = () => new Set(hits.filter(({ pathname }) => pathname.startsWith('/api/image/thumb-')).map(({ pathname }) => pathname));
    t.diagnostic(JSON.stringify({ lastCardHeight: Math.round(height), firstScreenThumbnails: requested().size }));
    assert.ok(height > 100 && top > viewport * 2);
    assert.equal(requested().has('/api/image/thumb-100.svg'), false);
    const request = page.waitForRequest(response => new URL(response.url()).pathname === '/api/image/thumb-100.svg');
    await last.scrollIntoViewIfNeeded();
    await request;
    releaseImages();
    await last.locator('img').evaluate(img => img.decode());
  });
}
