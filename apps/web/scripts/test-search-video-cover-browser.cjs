const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');
const serveMedia = require('./fixtures/media-response.cjs');

// Bundle just the search card and its real response normalization, without a server or .env.
async function fixture() {
  const { build } = await import('vite');
  const root = path.resolve(__dirname, '..');
  const entry = path.join(root, 'search-video-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'search-video-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { PhotoSearchResult } from './src/SearchFeedback';
        import { normalizeSearchPhoto } from './src/services/photoQueryService';
        const root = createRoot(document.getElementById('app'));
        window.render = rows => root.render(rows.map((row, index) =>
          <PhotoSearchResult key={index} index={index} demo onPreview={item => window.opened = item.id}
            photo={normalizeSearchPhoto({ id: index + 1, type: 'video', ...row })} />));
      ` : null,
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input: entry } },
  });
  return new Map(output.map(asset => ['/' + asset.fileName, asset]));
}

test('search video covers', async t => {
  const files = await fixture();
  const video = fs.readFileSync(path.join(__dirname, 'fixtures/video-1s.webm'));
  const browser = await chromium.launch({ executablePath: process.env.MAMAGE_WEBVIEW_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 640 }, isMobile: true, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  const errors = [], requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.protocol !== 'blob:' && url.pathname !== '/' && !files.has(url.pathname)) {
      requests.push({ url: url.pathname + url.search, range: request.headers().range, type: request.resourceType() });
    }
  });
  const gate = Promise.withResolvers();
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), p = url.pathname;
    if (url.origin !== 'http://search.test') return route.abort();
    if (p === '/') return route.fulfill({ contentType: 'text/html', body: `
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="${[...files.keys()].find(name => name.endsWith('.css'))}">
      <style>#app { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)) }</style>
      <div id="app"></div><script type="module" src="/${[...files.values()].find(a => a.isEntry).fileName}"></script>` });
    const asset = files.get(p);
    if (asset) return route.fulfill({ contentType: p.endsWith('.css') ? 'text/css' : 'text/javascript', body: asset.code || asset.source });
    if (p.startsWith('/hold')) await gate.promise;
    if (p.startsWith('/denied')) return route.fulfill({ status: 403 });
    if (p.startsWith('/missing')) return route.fulfill({ status: 404 });
    if (p.endsWith('.jpg')) return route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"/>' });
    return serveMedia(route, video, 'video/webm');
  });
  await page.addInitScript(() => {
    window.plays = 0;
    HTMLMediaElement.prototype.play = () => { window.plays++; return Promise.resolve(); };
    window.framesDrawn = [];
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
      draw.call(this, source, ...args);
      if (source instanceof HTMLVideoElement) window.framesDrawn.push(source.paused && source.currentSrc.startsWith('blob:'));
    };
    window.aborts = [];
    const fetch = window.fetch;
    window.fetch = (src, options) => {
      options.signal.addEventListener('abort', () => window.aborts.push(src));
      return fetch(src, options);
    };
  });
  await page.goto('http://search.test/');
  const render = rows => page.evaluate(rows => window.render(rows), rows);
  const covers = page.locator('.search-video-cover');
  const waitForFrames = count => page.waitForFunction(n =>
    document.querySelectorAll('.search-video-cover canvas[width="32"][height="32"]').length === n, count);

  await t.test('uses real posters, including duplicate or broken thumbnails, and preserves preview', async () => {
    const poster = '/snapshot.jpg?ma=test';
    await render([{ url: poster, thumbUrl: poster },
      { url: '/movie.webm', playbackUrl: '/proxy.webm', thumbUrl: '/small.jpg' },
      { url: '/original.jpg', thumbUrl: '/missing.jpg', playbackUrl: '/proxy.webm' },
      {}, { type: 'image', url: '/photo.jpg' }]);
    await page.waitForFunction(() => [...document.images].filter(img => img.naturalWidth).length === 4);
    assert.equal(await covers.count(), 4);
    assert.deepEqual(await covers.locator('img').evaluateAll(images => images.map(img => img.getAttribute('src'))),
      [poster, '/small.jpg', '/original.jpg']);
    assert.equal(requests.every(request => request.type === 'image'), true);
    assert.equal(await covers.last().locator('svg').isVisible(), true);
    assert.equal(await page.locator('.search-preview-button').nth(3).isDisabled(), true);
    await page.locator('.search-preview-button').nth(1).click();
    assert.equal(await page.evaluate(() => window.opened), 2);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });

  await t.test('fetches bounded prefixes only in view, cancels on exit and skips stale queued work', async () => {
    await page.evaluate(() => {
      document.documentElement.dataset.glassTheme = 'dark';
      document.getElementById('app').style.marginTop = '150vh';
    });
    requests.length = 0;
    await render([1, 2, 3, 4].map(id => ({ playbackUrl: '/hold-' + id + '.webm', url: '/original.webm' })));
    await page.waitForSelector('.search-video-cover canvas');
    await page.waitForTimeout(150);
    assert.equal(requests.length, 0);
    const started = [1, 2].map(id => page.waitForRequest('**/hold-' + id + '.webm'));
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    await Promise.all(started);
    assert.equal(requests.length, 2);
    await page.evaluate(() => scrollTo(0, 0));
    await page.waitForFunction(() => window.aborts.length === 2);
    gate.resolve();
    await render([{ thumbUrl: '/missing.jpg', playbackUrl: '/play.webm?ma=fixture', url: '/original.webm' },
      { playbackUrl: '/missing.webm', url: '/backup.webm' }]);
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    await waitForFrames(2);
    assert.deepEqual(requests.filter(r => r.type === 'fetch').map(r => r.url).sort(),
      ['/backup.webm', '/hold-1.webm', '/hold-2.webm', '/missing.webm', '/play.webm?ma=fixture']);
    assert.ok(requests.every(r => r.type === 'image' || (r.type === 'fetch' && r.range === 'bytes=0-524287')));
    assert.deepEqual(await page.evaluate(() => window.framesDrawn), [true, true]);
    assert.equal(await page.evaluate(() => window.plays), 0);
    assert.equal(await page.locator('video').count(), 0);
  });

  await t.test('stops on access denial and cancels oversized or unbounded responses before decoding', async () => {
    requests.length = 0;
    await page.evaluate(() => {
      document.getElementById('app').style.marginTop = '0';
      window.cancelled = [];
      const fetch = window.fetch;
      window.fetch = (src, options) => {
        if (!src.startsWith('/limit')) return fetch(src, options);
        const ignored = src === '/limit-ignored.webm';
        let chunks = 0;
        return new Response(new ReadableStream({
          pull(controller) {
            if (ignored || ++chunks > 3) controller.error(new Error('read beyond limit'));
            else controller.enqueue(new Uint8Array(256 * 1024));
          },
          cancel() { window.cancelled.push(src); },
        }, { highWaterMark: 0 }), ignored ? { headers: { 'Content-Length': '10485760' } } : { status: 206 });
      };
    });
    const denied = page.waitForResponse('**/denied.webm');
    await render([{ playbackUrl: '/denied.webm', url: '/original.webm' },
      { url: '/limit-ignored.webm' }, { url: '/limit-overflow.webm' }]);
    await denied;
    await page.waitForFunction(() => window.cancelled.length === 2);
    assert.deepEqual(requests.map(r => r.url), ['/denied.webm']);
    assert.equal(await page.evaluate(() => window.framesDrawn.length), 2);
    assert.match(await covers.first().evaluate(el => getComputedStyle(el).backgroundImage), /gradient/);
  });
  assert.deepEqual(errors, []);
});
