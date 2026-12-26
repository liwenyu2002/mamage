const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');

const serverRequire = createRequire(path.join(__dirname, '../../server/package.json'));
const { chromium } = serverRequire('playwright');
const entry = path.join(__dirname, '../src/gallery-image-loading-fixture.js');
const origin = 'http://127.0.0.1:41730';

async function openFixture(t, preview = false) {
  const { rolldown } = await import(pathToFileURL(require.resolve('rolldown')));
  const bundle = await rolldown({
    input: entry,
    platform: 'browser',
    transform: { jsx: 'react-jsx' },
    onwarn(warning, warn) { if (warning.code !== 'MODULE_LEVEL_DIRECTIVE') warn(warning); },
    resolve: { extensions: ['.js', '.jsx', '.ts', '.tsx', '.mjs'] },
    plugins: [{
      name: 'gallery-image-loading-fixture',
      resolveId(id) {
        if (id === entry) return entry;
        if (id.endsWith('.css')) return '\0fixture-css';
      },
      load(id) {
        if (id === '\0fixture-css') return '';
        if (id !== entry) return;
        if (preview) return `
          import { createElement, useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { FindMePhotoPreview, findMePreviewTarget } from './PhotoPreviewOverlay.jsx';
          const photos = [{ id: 20 }];
          const matches = [
            { photoId: 10, title: '列表外', thumbUrl: '/outside.svg?scope=fixture', url: '/outside.svg?scope=original' },
            { photoId: 20, title: '列表内', thumbUrl: '/inside.svg?scope=fixture' },
            { photoId: 30, title: '无地址' },
            { photoId: 40, title: '另一张列表外', thumbUrl: '/another.svg?scope=fixture' }
          ];
          window.albumTarget = findMePreviewTarget(photos, matches[1], [matches[1]]);
          function Fixture() {
            const [target, setTarget] = useState(null);
            return target?.matches
              ? createElement(FindMePhotoPreview, { ...target, onClose: () => setTarget(null) })
              : createElement('button', { onClick: () => setTarget(findMePreviewTarget(photos, matches[0], matches)) }, '选择列表外命中');
          }
          createRoot(document.body).render(createElement(Fixture));
        `;

        return `
          import { createElement } from 'react';
          import { flushSync } from 'react-dom';
          import { createRoot } from 'react-dom/client';
          import { useGalleryImageRatios, useGalleryPreviewWarmup } from './useGalleryImages.js';
          const images = Array.from({ length: 384 }, (_, index) => '/thumb-' + index);
          const root = createRoot(document.body);
          window.commits = 0;
          window.warmed = [];
          window.Image = class {
            set src(value) { window.warmed.push(this); this.url = value; }
            decode() { this.decoded = true; return Promise.resolve(); }
            removeAttribute(name) { if (name === 'src') this.released = true; }
          };
          function Gallery({ pictureUrls, previousSrc, nextSrc }) {
            const [ratios, onLoad] = useGalleryImageRatios(pictureUrls);
            useGalleryPreviewWarmup(previousSrc, nextSrc);
            window.commits++;
            window.ratios = ratios;
            return pictureUrls.map((src, index) => createElement('img', {
              key: index, 'data-ready': Boolean(ratios[index + '|' + src]),
              onLoad: event => onLoad(index, src, event),
            }));
          }
          window.show = (previousSrc = '', nextSrc = '', pictureUrls = images) => {
            flushSync(() => root.render(createElement(Gallery, { pictureUrls, previousSrc, nextSrc })));
          };
          window.sendLoads = count => {
            for (const img of Array.from(document.images).slice(0, count)) {
              Object.defineProperties(img, {
                naturalWidth: { value: 640, configurable: true },
                naturalHeight: { value: 480, configurable: true },
              });
              flushSync(() => img.dispatchEvent(new Event('load')));
            }
          };
          window.closeFixture = () => root.unmount();
          window.show();
        `;
      },
    }],
  });
  const { output } = await bundle.generate({ format: 'iife' });
  await bundle.close();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({
      contentType: 'text/html; charset=utf-8', body: '<!doctype html><body><script defer src="/fixture.js"></script>',
    });
    if (url.pathname === '/fixture.js') return route.fulfill({
      contentType: 'text/javascript; charset=utf-8', body: output[0].code,
    });
    if (preview && /^\/(outside|inside|another)\.svg$/.test(url.pathname)) return route.fulfill({
      contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="24"/>',
    });
    return route.abort();
  });
  page.on('pageerror', error => t.diagnostic(error.message));
  await page.goto(origin);
  if (!preview) await page.waitForFunction(() => typeof window.show === 'function');
  return page;
}

test('gallery publishes a burst of thumbnail dimensions in one render', async t => {
  const page = await openFixture(t);
  const immediateCommits = await page.evaluate(() => {
    window.commits = 0;
    window.sendLoads(384);
    return window.commits;
  });
  assert.equal(immediateCommits, 0);
  await page.waitForFunction(() => document.querySelectorAll('img[data-ready="true"]').length === 384);
  assert.deepEqual(await page.evaluate(() => [window.commits, window.ratios['383|/thumb-383']]), [1, 4 / 3]);

  await page.evaluate(() => {
    window.show('', '', ['/replacement']);
    window.sendLoads(1);
    window.show('', '', ['/next-album']);
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(await page.evaluate(() => window.ratios), {});
  await page.evaluate(() => window.sendLoads(1));
  await page.waitForFunction(() => window.ratios['0|/next-album'] === 4 / 3);
});

test('preview keeps only the neighboring images warm without decoding them', async t => {
  const page = await openFixture(t);
  const requests = await page.evaluate(() => {
    window.show('/a', '/b');
    window.show('/b', '/c');
    window.show('/c', '/c');
    const summarize = () => window.warmed.map(({ url, fetchPriority, decoded, released }) =>
      [url, fetchPriority ?? null, Boolean(decoded), Boolean(released)]);
    const whileOpen = summarize();
    window.closeFixture();
    return { whileOpen, closed: summarize() };
  });
  const released = ['/a', '/b', '/c'].map(url => [url, 'low', false, true]);
  assert.deepEqual(requests, {
    whileOpen: [released[0], released[1], ['/c', 'low', false, false]],
    closed: released,
  });
});

test('find-me opens an out-of-list hit and follows authorized result order', async t => {
  const page = await openFixture(t, true);
  await page.getByRole('button', { name: '选择列表外命中' }).click({ timeout: 5000 });
  const viewer = page.getByRole('dialog', { name: '照片预览' });
  const image = viewer.locator('img.viewer-carousel-img');
  await page.waitForFunction(() => document.querySelector('img.viewer-carousel-img')?.naturalWidth === 32);
  assert.equal(await image.getAttribute('src'), '/outside.svg?scope=fixture');
  await viewer.getByRole('button', { name: '下一张' }).click();
  assert.equal(await image.getAttribute('src'), '/inside.svg?scope=fixture');
  await viewer.focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await image.getAttribute('src'), '/another.svg?scope=fixture');
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => window.albumTarget), { index: 0, indexes: [0] });
});

test('find-me keeps keyboard focus on the activated pagination button', async t => {
  const page = await openFixture(t, true);
  await page.getByRole('button', { name: '选择列表外命中' }).click();
  const viewer = page.getByRole('dialog', { name: '照片预览' });
  const image = viewer.locator('img.viewer-carousel-img');
  const next = viewer.getByRole('button', { name: '下一张' });
  const previous = viewer.getByRole('button', { name: '上一张' });

  await viewer.getByRole('button', { name: '原图', exact: true }).click();
  assert.equal(await image.getAttribute('src'), '/outside.svg?scope=original');
  await next.focus();
  for (const src of ['/inside.svg', '/another.svg']) {
    await page.keyboard.press('Enter');
    assert.equal(await image.getAttribute('src'), src + '?scope=fixture');
    assert.ok(await next.evaluate(button => button === document.activeElement));
  }
  await previous.focus();
  for (const src of ['/inside.svg', '/outside.svg']) {
    await page.keyboard.press('Enter');
    assert.equal(await image.getAttribute('src'), src + '?scope=fixture');
    assert.ok(await previous.evaluate(button => button === document.activeElement));
  }
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'detached' });
});
