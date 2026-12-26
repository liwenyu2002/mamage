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

async function fixture(t, {
  width = 1440, height = 844, groups = [], catalog = albums, folderStyle = 'glass', workspaceDelay = 0, holdImages = false,
} = {}) {
  const mobile = width <= 430;
  const page = await browser.newPage({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile,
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
  await page.addInitScript(style => {
    localStorage.setItem('mamage_jwt_token', 'offline-fixture');
    localStorage.setItem('mamage-folder-style:v1:67', style);
  }, folderStyle);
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
      albums: catalog, groups, sharedAlbums: [], sharedFolders: [], canOrganize: true, workspaceRevision: 1, userRevision: 1,
      preferences: { pins: [], recentItems: [], colors: {} }, scope: { userId: 67, organizationId: 1, unitId: 2 },
    } });
    if (pathname === '/api/projects/list') return route.fulfill({ json: { list: catalog, total: catalog.length, hasMore: false } });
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


const catalogFixture = (count, folderSize = 0) => Array.from({ length: count }, (_, index) => {
  const id = 1001 + index;
  const image = '/api/image/catalog-' + id + '-0.svg';
  return { id, name: '目录相册 ' + id, count: 40, unitId: 2, image, coverThumbUrl: image,
    ...(folderSize && { groups: ['directory-' + Math.floor(index / folderSize)] }),
    previewImages: Array.from({ length: 4 }, (_, n) => ({
      id: id * 10 + n, type: 'normal', thumbUrl: '/api/image/catalog-' + id + '-' + n + '.svg',
    })),
  };
});
const baselineOnly = process.env.MAMAGE_CARD_BASELINE === '1';

async function cardLayout(card) {
  return card.evaluate(node => ['.project-card__cover-image', '.project-card__thumb-grid'].map(selector => {
    const box = node.querySelector(selector).getBoundingClientRect();
    return [box.width, box.height];
  }));
}

for (const width of [1440, 390]) {
  test(`thumbnail budget keeps the album mosaic during scroll and pagination (${width}px)`, async t => {
    const { page, hits, releaseImages } = await fixture(t, { width, height: width === 1440 ? 900 : 844,
      catalog: catalogFixture(48), holdImages: true });
    const requests = () => hits.filter(({ pathname }) => pathname.startsWith('/api/image/catalog-')).map(({ pathname }) => pathname);
    const requestedAlbums = () => new Set(requests().map(url => Number(url.match(/catalog-(\d+)-/)[1])));
    const cards = page.locator('.project-card');
    const waitForMosaic = index => page.waitForFunction(i => {
      const card = document.querySelectorAll('.project-card')[i];
      const images = card && [...card.querySelectorAll('.project-card__img')];
      return images?.length === 4 && images.every(img => img.naturalWidth > 0);
    }, index);
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await cards.nth(23).waitFor();
    assert.equal(await cards.count(), 24);
    const reserved = await cardLayout(cards.first());
    releaseImages();
    await waitForMosaic(0);
    await page.waitForTimeout(300);
    const visible = await cards.evaluateAll(nodes => nodes.filter(node => {
      const box = node.getBoundingClientRect();
      return box.bottom > 0 && box.top < innerHeight;
    }).length);
    const cold = requests().length;
    const coldAlbums = requestedAlbums().size;
    assert.deepEqual(await cardLayout(cards.first()), reserved);
    if (!baselineOnly) {
      assert.ok(coldAlbums <= visible + 4, 'only a small lookahead beyond the visible cards');
      assert.ok(cold <= 4 * visible + 4, 'lookahead only fetches the next row of primary covers');
      assert.equal(await cards.nth(23).locator('.project-card__cover-image img').getAttribute('src'), null);
    }

    await cards.nth(13).scrollIntoViewIfNeeded();
    await waitForMosaic(13);
    const scrolled = requests().length;
    if (!baselineOnly) assert.ok(scrolled > cold, 'scrolling assigns source URLs to newly visible cards');
    await cards.nth(23).scrollIntoViewIfNeeded();
    await waitForMosaic(23);
    const more = page.getByRole('button', { name: '加载更多', exact: true });
    await more.click();
    await cards.nth(47).waitFor();
    assert.equal(await cards.count(), 48);
    await cards.nth(24).scrollIntoViewIfNeeded();
    await waitForMosaic(24);
    await page.waitForTimeout(250);
    const appended = [...requestedAlbums()].filter(id => id >= 1025).length;
    if (!baselineOnly) assert.ok(appended > 0 && appended < 24, 'pagination must not preload another full page');
    const firstMosaic = requests().filter(url => url.includes('catalog-1001-'));
    await cards.first().scrollIntoViewIfNeeded();
    await waitForMosaic(0);
    assert.deepEqual(await cardLayout(cards.first()), reserved);
    assert.deepEqual(requests().filter(url => url.includes('catalog-1001-')), firstMosaic, 'returning to a card keeps its loaded URLs');
    assert.equal(hits.filter(({ pathname }) => /\/previews$/.test(pathname)).length, 0,
      'seeded mosaics do not prefetch preview metadata without interaction');
    t.diagnostic(JSON.stringify({ width, visible, cold, coldAlbums, scrolled, appended, layout: reserved }));
  });
}

test('thumbnail budget retains glass folder covers and defers covers outside the viewport', async t => {
  const groups = Array.from({ length: 16 }, (_, index) => ({
    ...folder('directory-' + index, '目录文件夹 ' + index),
    projectIds: Array.from({ length: 4 }, (_, n) => 1001 + index * 4 + n),
  }));
  const { page, hits, releaseImages } = await fixture(t, { groups, catalog: catalogFixture(64, 4), holdImages: true });
  const covers = page.locator('.acp-collection');
  const coverRequests = () => hits.filter(({ pathname }) => /^\/api\/image\/catalog-.*-0\.svg$/.test(pathname));
  const hasImages = index => page.waitForFunction(i => {
    const images = [...(document.querySelectorAll('.acp-collection')[i]?.querySelectorAll('.acp-fan-cover img') || [])];
    return images.length === 4 && images.every(img => img.naturalWidth > 0);
  }, index);
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await covers.nth(15).waitFor();
  const reserved = await covers.first().locator('.acp-fan-stage').boundingBox();
  releaseImages();
  await hasImages(0);
  await page.waitForTimeout(300);
  const cold = coverRequests().length;
  if (!baselineOnly) {
    assert.ok(cold < 64);
    assert.equal(await covers.nth(15).locator('.acp-fan-cover img[src]').count(), 0);
  }
  await covers.nth(15).scrollIntoViewIfNeeded();
  await hasImages(15);
  if (!baselineOnly) assert.ok(coverRequests().length > cold);
  await covers.first().scrollIntoViewIfNeeded();
  const restored = await covers.first().locator('.acp-fan-stage').boundingBox();
  assert.deepEqual([restored.width, restored.height], [reserved.width, reserved.height]);
  await hasImages(0);
  t.diagnostic(JSON.stringify({ folderCoversOnOpen: cold, folderCoversAfterScroll: coverRequests().length }));
});


test('thumbnail budget respects the classic folder column scroll container', async t => {
  const count = 48;
  const group = { ...folder('directory-0', '分栏夹具'), projectIds: Array.from({ length: count }, (_, i) => 1001 + i) };
  const { page, hits } = await fixture(t, { groups: [group], catalog: catalogFixture(count, count), folderStyle: 'classic' });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '浏览文件夹 分栏夹具', exact: true }).click();
  const thumbs = page.locator('.acp-column-album-thumb img');
  await thumbs.last().waitFor();
  const ready = index => page.waitForFunction(i => document.querySelectorAll('.acp-column-album-thumb img')[i]?.naturalWidth > 0, index);
  const coverRequests = () => hits.filter(({ pathname }) => /^\/api\/image\/catalog-.*-0\.svg$/.test(pathname));
  await ready(0);
  await page.waitForTimeout(300);
  const cold = coverRequests().length;
  if (!baselineOnly) {
    assert.ok(cold < count / 2);
    assert.equal(await thumbs.last().getAttribute('src'), null);
  }
  await thumbs.last().scrollIntoViewIfNeeded();
  await ready(count - 1);
  if (!baselineOnly) assert.ok(coverRequests().length > cold);
  t.diagnostic(JSON.stringify({ columnCoversOnOpen: cold, columnCoversAfterScroll: coverRequests().length }));
});
