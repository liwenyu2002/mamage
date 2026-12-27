const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');

test('related albums are compact, keyboard accessible and isolated by query and workspace', async t => {
  const { build } = await import('vite');
  const input = path.join(root, 'src/related-albums-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'related-albums-fixture',
      resolveId: id => id === input ? input : undefined,
      load: id => id === input ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import './ui/base.css';
        import './ui/glass.css';
        import './searchFeedback.css';
        import RelatedAlbums from './RelatedAlbums';
        import './ui/darkTheme.css';
        const app = createRoot(document.getElementById('root'));
        window.show = (query, scope) => flushSync(() => app.render(
          <RelatedAlbums query={query} scope={scope} onOpenAlbum={id => window.opened = id} />
        ));
      ` : undefined,
    }],
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const origin = 'http://albums.test';
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <link rel="stylesheet" href="/${output.find(file => file.fileName.endsWith('.css')).fileName}">
      <div class="app-search-page" id="root"></div>
      <script type="module" src="/${output.find(file => file.isEntry).fileName}"></script>` });
    if (url.pathname === '/poster.svg') return route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1200"/>' });
    const file = output.find(item => '/' + item.fileName === url.pathname);
    if (file) return route.fulfill({ contentType: file.type === 'chunk' ? 'text/javascript' : 'text/css',
      body: file.code ?? file.source });
    return route.abort();
  });
  await page.addInitScript(() => {
    // Resolve even aborted requests to exercise late responses independently of fetch cancellation.
    window.reads = [];
    window.fetch = (url, options) => new Promise(resolve => {
      window.reads.push({ url, options, send: (body, status) => resolve(Response.json(body, { status })) });
    });
  });
  await page.goto(origin);
  const show = (query, unitId, userId = 7) => page.evaluate(args => {
    window.show(...args);
    return document.querySelector('#root').textContent;
  }, [query, { userId, organizationId: 1, unitId }]);
  const respond = (index, body, status = 200) =>
    page.evaluate(args => window.reads[args.index].send(args.body, args.status), { index, body, status });
  const albums = Array.from({ length: 6 }, (_, i) => ({
    id: i + 10, name: '活动相册 ' + i, photoCount: i ? 0 : 120, matchLabel: '相册描述',
    snippet: '社团活动'.repeat(14), coverUrl: ['/broken.jpg', 'poster.svg', '/clip.mp4'][i],
  }));
  const region = page.getByRole('region', { name: '相关相册' });
  const items = region.locator('.related-albums__item');
  const toggle = region.getByRole('button', { name: '展开更多相关相册' });
  const collapse = region.getByRole('button', { name: '收起相关相册', expanded: true });
  const more = region.getByRole('button', { name: '加载更多相册', exact: true });
  const params = index => page.evaluate(i => Object.fromEntries(
    new URL(window.reads[i].url, location.href).searchParams), index);

  assert.equal(await show('  ', 3), '');
  assert.equal(await show('长'.repeat(161), 3), '');
  assert.equal(await show('社团', undefined), '');
  assert.equal(await show('  社团 & 展演  ', 3), '');
  assert.deepEqual(await page.evaluate(() => window.reads.map(({ url, options }) => {
    const { pathname, searchParams } = new URL(url, location.href);
    return [options.method, pathname, Object.fromEntries(searchParams), options.headers['x-mamage-unit-id']];
  })), [['GET', '/api/projects/search', { q: '社团 & 展演', limit: '6' }, '3']]);
  await respond(0, { albums, hasMore: true });
  await toggle.waitFor();
  assert.equal(await items.count(), 3);
  assert.equal(await more.count(), 0);
  assert.match(await items.first().innerText(), /相册描述.*共 120 张/s);
  await items.first().locator('svg').waitFor();
  assert.equal(await items.nth(2).locator('img').count(), 0);
  assert.ok(await items.nth(1).locator('img').evaluate(async image => {
    await image.decode();
    return image.width === image.parentElement.clientWidth && image.height === image.parentElement.clientHeight;
  }));
  await page.keyboard.press('Tab');
  const preview = region.getByRole('button', { name: '预览相册', pressed: false });
  assert.ok(await preview.evaluate(button => button === document.activeElement));
  await page.keyboard.press('Tab');
  assert.ok(await toggle.evaluate(button => button === document.activeElement));
  await page.keyboard.press('Enter');
  await collapse.waitFor();
  assert.equal(await items.count(), 6);
  await page.keyboard.press('Space');
  await toggle.waitFor();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => window.opened), 10);

  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => { document.documentElement.dataset.glassTheme = 'dark'; });
  await items.nth(1).waitFor({ state: 'detached' });
  assert.equal(await items.count(), 1);
  assert.ok(await items.first().evaluate(button => button.offsetHeight >= 70 && button.offsetHeight < 96 &&
    button.scrollWidth <= button.clientWidth && getComputedStyle(button).colorScheme === 'dark'));
  await toggle.click();
  assert.equal(await items.count(), 6);

  await more.press('Enter');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => window.reads.length), 2);
  assert.deepEqual(await params(1), { q: '社团 & 展演', limit: '6', offset: '6' });
  await respond(1, {}, 503);
  const retry = region.getByRole('button', { name: '重试加载更多相册' });
  await retry.waitFor();
  assert.equal(await items.count(), 6);
  await retry.press('Enter');
  assert.deepEqual(await params(2), await params(1));
  const second = albums.map((item, i) => ({ ...item, id: i + 15, name: '第二页 ' + i }));
  await respond(2, { albums: second, hasMore: true });
  await items.nth(10).waitFor();
  assert.equal(await items.count(), 11);
  assert.ok(await items.nth(6).evaluate(button => button === document.activeElement));
  await collapse.click();
  assert.equal(await items.count(), 1);
  assert.equal(await more.count(), 0);
  await toggle.click();
  assert.equal(await items.count(), 11);
  await more.click();
  assert.deepEqual(await params(3), { q: '社团 & 展演', limit: '6', offset: '12' });
  await respond(3, { albums: [{ id: 21, name: '末页' }], hasMore: false });
  await more.waitFor({ state: 'detached' });
  await items.nth(11).waitFor();
  assert.equal(await items.count(), 12);
  await collapse.click();

  assert.equal(await show('换词', 3), '');
  assert.equal((await params(4)).offset, undefined);
  await respond(4, { albums, hasMore: true });
  await toggle.click();
  await more.click();
  assert.equal(await show('换词', 4), '');
  assert.ok(await page.evaluate(() => window.reads[5].options.signal.aborted));
  assert.equal(await page.evaluate(() => window.reads[6].options.headers['x-mamage-unit-id']), '4');
  assert.equal((await params(6)).offset, undefined);
  await respond(6, { albums: albums.slice(1), hasMore: true });
  await respond(5, { albums: [{ id: 1, name: '旧相册' }] });
  await toggle.waitFor();
  assert.equal(await items.count(), 1);
  assert.match(await items.first().innerText(), /活动相册 1.*共 0 张/s);
  await toggle.click();
  assert.equal(await items.count(), 5);
  await more.click();
  assert.equal((await params(7)).offset, '5');
  await respond(7, {}, 403);
  await region.waitFor({ state: 'detached' });

  assert.equal(await show('换词', 4, 8), '');
  await respond(8, { albums: [] });
  assert.equal(await region.count(), 0);
  assert.deepEqual(errors, []);
});
