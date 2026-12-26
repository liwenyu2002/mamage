const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://reader.test';
const source = 'https://mp.weixin.qq.com/s/offline-fixture';
const kept = 'a'.repeat(64);
const missing = 'b'.repeat(64);
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP5sAAAAASUVORK5CYII=', 'base64');

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/album-reader-browser-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'album-reader-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import './ui/liquidGlassKit.css';
          import './global.css';
          import { createAppRoot } from './createAppRoot';
          import { setToken, bindTabWorkspace } from './services/sessionToken';
          import Reader from './AlbumArticleReader';
          import AlbumArticleEdit from './AlbumArticleEdit';
          const root = createAppRoot();
          setToken('reader-fixture-session');
          bindTabWorkspace({ 'x-mamage-unit-id': '8' });
          window.localPreviews = 0;
          window.openReader = (id, options = {}) => root.render(<Reader
            projectId={8}
            article={{ id, title: options.title ?? '离线论坛纪要', link: options.link ?? ${JSON.stringify(source)} }}
            locateMatchedPhotos={!options.local}
            matchImage={options.local ? key => key === ${JSON.stringify(kept)} ? {
              thumbSrc: 'https://outside.test/expired-thumbnail',
              preview: () => { window.localPreviews++; },
            } : null : undefined}
            onClose={() => root.render(null)} />);
          window.openArchiveForm = () => root.render(<AlbumArticleEdit projectId={8} events={[]}
            onSaved={() => root.render(null)} onClose={() => root.render(null)} />);
          window.openReader(1);
        `;
      },
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const css = output.find(item => item.fileName.endsWith('.css')).fileName;
  const entry = output.find(item => item.isEntry).fileName;
  return { files: new Map(output.map(item => ['/' + item.fileName, item])),
    html: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/${css}"><div id="root"></div><script type="module" src="/${entry}"></script>` };
}

function setup(page, { html, files }) {
  const text = { type: 'paragraph', text: '现场讨论按议程进行。' };
  const savedBlock = { type: 'image', key: kept, alt: '开幕照片', imageStatus: 'saved', width: 800, height: 400 };
  const missingBlock = { type: 'image', key: missing, alt: '圆桌照片', imageStatus: 'missing', width: 400, height: 6000 };
  const caption = { type: 'caption', text: '圆桌环节' };
  const detail = {
    1: { images: { saved: 1, missing: 1 }, partial: true, blocks: [text, savedBlock, missingBlock, caption],
      layout: `<p>${text.text}</p><img data-article-image="${kept}"><img data-article-image="${missing}" style="height:6000px">` },
    2: { images: { saved: 1, missing: 0 }, blocks: [text, savedBlock],
      layout: `<p>${text.text}</p><img data-article-image="${kept}">` },
    3: { images: { saved: 0, missing: 1 }, partial: true, blocks: [text, missingBlock, caption] },
    6: { images: { saved: 0, missing: 1 }, partial: true, archiveRetry: { eventId: 10 },
      blocks: [text, { ...savedBlock, imageStatus: 'missing' }] },
  };
  const requests = [];
  const external = [];
  let allowed = true;
  let photoId = 27;
  let deniedImage = false;
  let retryCalls = 0;
  const ready = page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      external.push(url.href);
      return route.abort();
    }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    const file = files.get(url.pathname);
    if (file) return route.fulfill({ contentType: file.type === 'chunk' ? 'text/javascript' : 'text/css', body: file.code ?? file.source });
    requests.push(url.pathname + url.search);
    assert.equal(request.headers().authorization, 'Bearer reader-fixture-session');
    assert.equal(request.headers()['x-mamage-unit-id'], '8');
    if (url.pathname === '/api/activity-assets/albums/8/articles' && request.method() === 'POST') {
      return route.fulfill({ status: 201, json: { id: 6, eventId: 10, state: 'linked',
        images: { saved: 0, missing: 1, reason: 'busy', retryable: true } } });
    }
    if (url.pathname === '/api/activity-assets/events/10/assets/6' && request.method() === 'PATCH') {
      assert.deepEqual(request.postDataJSON(), { action: 'retryArchiveImages' });
      retryCalls++;
      detail[6] = { images: { saved: 1, missing: 0 }, blocks: [text, savedBlock] };
      return route.fulfill({ json: { images: detail[6].images } });
    }
    assert.equal(request.method(), 'GET');
    const reading = /^\/api\/activity-assets\/albums\/8\/articles\/(\d+)(?:\/images\/([a-f0-9]+))?$/.exec(url.pathname);
    if (reading) {
      const [, id, key] = reading;
      if (!key) {
        if (id === '4' || id === '5') return route.fulfill({ status: id === '4' ? 503 : 403, json: { error: 'fixture' } });
        return route.fulfill({ json: detail[id] });
      }
      assert.equal(key, kept, 'known missing images must not request bytes');
      if (deniedImage) return route.fulfill({ status: 403, json: { error: 'revoked' } });
      return route.fulfill({ contentType: 'image/png', body: image });
    }
    if (url.pathname.endsWith('/article-photos')) {
      assert.equal(url.searchParams.get('cached'), '1');
      if (!allowed) return route.fulfill({ status: 403, json: { error: 'revoked' } });
      return route.fulfill({ json: { matches: [{ id: url.searchParams.get('assetId'),
        imageMatches: { [kept]: photoId, [missing]: 82 } }] } });
    }
    throw Error('Unexpected fixture request: ' + url.pathname);
  });
  return { ready, requests, external, revoke() { allowed = false; }, move() { photoId = 57; },
    resetArchive() { detail[6] = { images: { saved: 0, missing: 1 }, partial: true, archiveRetry: { eventId: 10 },
      blocks: [text, { ...savedBlock, imageStatus: 'missing' }] }; },
    denyImage(value) { deniedImage = value; }, retryCalls: () => retryCalls };
}

async function verify(page, fixture, width) {
  const api = setup(page, fixture);
  await api.ready;
  await page.goto(origin);
  const reader = page.getByRole('dialog', { name: '离线论坛纪要' });
  const note = reader.getByText('仅部分配图已存档（1/2 张）', { exact: false });
  await note.waitFor();
  const link = reader.getByRole('link', { name: '打开原文' });
  assert.equal(await link.getAttribute('href'), source);
  assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(await reader.getByText('配图未存档 · 圆桌环节').count(), 1);
  assert.equal(await reader.locator('.album-reader__layout').count(), 0);
  await reader.getByRole('img', { name: '开幕照片' }).waitFor();
  assert.equal(await reader.getByRole('link').count(), 1);
  assert.ok((await note.boundingBox()).height < 75);
  assert.ok(await reader.evaluate(el => {
    const box = el.getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1;
  }), `reader must fit ${width}px viewport`);

  const locate = reader.getByRole('button', { name: '在本册定位照片：开幕照片' });
  await locate.waitFor();
  api.move();
  await locate.click();
  await reader.getByText('本册照片已不可用，请刷新相册后再试。').waitFor();
  assert.equal(await locate.count(), 0);
  assert.equal(new URL(page.url()).search, '');
  assert.equal(await reader.getByRole('link').count(), 1);

  await page.evaluate(() => window.openReader(2));
  await reader.getByRole('button', { name: '在本册定位照片：开幕照片' }).click();
  await page.waitForURL('**/?projectId=8&focusPhotoId=57');
  await reader.waitFor({ state: 'detached' });
  await page.evaluate(() => {
    history.replaceState(history.state, '', '/');
    window.openReader(2, { local: true });
  });
  const preview = reader.getByRole('button', { name: '预览本册照片：开幕照片' });
  await reader.locator('.album-reader__layout').waitFor();
  await preview.click();
  await page.waitForFunction(() => window.localPreviews === 1);
  assert.equal(await reader.getByText(/部分配图|配图未存档/).count(), 0);
  assert.equal(await reader.getByRole('link', { name: '打开原文' }).getAttribute('href'), source);
  api.revoke();
  await preview.click();
  await reader.getByText('本册照片已不可用，请刷新相册后再试。').waitFor();
  assert.equal(await page.evaluate(() => window.localPreviews), 1);

  await page.evaluate(() => window.openReader(3, { title: '  ' }));
  const untitled = page.getByRole('dialog', { name: '文章阅读' });
  await untitled.getByText('配图未存档（1 张）').waitFor();
  assert.equal(await untitled.getByText('圆桌环节').count(), 1);
  assert.equal(await untitled.getByRole('link', { name: '打开原文' }).getAttribute('href'), source);
  assert.equal(await untitled.getByRole('img').count(), 0);
  assert.equal(await untitled.locator('.album-reader__placeholder').count(), 0);

  api.denyImage(true);
  await page.evaluate(() => window.openReader(1, { local: true, link: 'javascript:window.bad = true' }));
  await reader.getByText('配图暂时无法显示').waitFor();
  assert.equal(await reader.getByRole('link').count(), 0);
  assert.equal(await reader.getByRole('button', { name: /预览本册照片/ }).count(), 0);
  await page.evaluate(() => window.openReader(2, { local: true }));
  await reader.locator('.album-reader__layout').waitFor();
  await reader.getByRole('img', { name: '开幕照片' }).waitFor();
  assert.equal(await reader.getByRole('button', { name: /预览本册照片/ }).count(), 0);
  await page.evaluate(() => window.openReader(4));
  await reader.getByRole('alert').waitFor();
  assert.equal(await reader.getByRole('link', { name: '打开原文' }).getAttribute('href'), source);

  await page.evaluate(() => window.openReader(5));
  await reader.getByRole('alert').waitFor();
  assert.equal(await reader.getByRole('link', { name: '打开原文' }).count(), 0);
  await reader.getByRole('button', { name: '重试' }).click();
  assert.equal(await reader.getByRole('link', { name: '打开原文' }).count(), 0);
  await page.evaluate(() => window.openArchiveForm());
  const form = page.getByRole('dialog', { name: '添加相关文章' });
  await form.getByLabel('原文链接').fill(source);
  await form.getByLabel('报道标题').fill('已确认报道');
  await form.getByRole('button', { name: '添加并关联' }).click();
  const confirmed = page.getByRole('dialog', { name: '报道已关联' });
  await confirmed.getByText(/归档繁忙/).waitFor();
  await confirmed.getByRole('button', { name: '重试配图' }).click();
  await confirmed.getByText('配图已存档', { exact: true }).waitFor();
  await confirmed.getByRole('button', { name: '完成' }).click();
  assert.equal(api.retryCalls(), 1);

  api.resetArchive();
  api.denyImage(false);
  await page.evaluate(() => window.openReader(6));
  await reader.getByText('配图未存档（1 张）').waitFor();
  await reader.getByRole('button', { name: '重试配图' }).click();
  await reader.getByRole('img', { name: '开幕照片' }).waitFor();
  assert.equal(await reader.getByRole('button', { name: '重试配图' }).count(), 0);
  assert.equal(api.retryCalls(), 2);
  const imageRequests = api.requests.filter(url => url.includes('/images/'));
  assert.ok(imageRequests.length >= 3);
  assert.ok(imageRequests.every(url => url.endsWith(kept)));
  assert.deepEqual(api.external, []);
}

(async () => {
  const fixture = await bundle();
  const browser = await chromium.launch();
  try {
    for (const width of [390, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: 'block' });
      try { await verify(page, fixture, width); } finally { await page.close(); }
      console.log(`Album article reader: ${width}px passed`);
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
