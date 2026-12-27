const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createRequire } = require('node:module');
const fromServer = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = fromServer('playwright');
const sharp = fromServer('sharp');

const root = path.resolve(__dirname, '..');
const origin = 'http://wechat-cover.test';
const widePath = '/api/image/fixture/wide.png';
const editedPath = '/api/image/uploads/photo-edits/11/revision/image.jpg';
const animatedPath = '/fixture/animation';
// Two frames with distinct colors, served without a GIF suffix or image MIME type.
const gif = Buffer.from('R0lGODlhUAAwAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAUAAwAAAIZgABCBxIsKDBgwgTKlzIsKHDhxAjSpxIsaLFixgzatzIsaPHjyBDihxJsqTJkyhTqlzJsqXLlzBjypxJs6bNmzhz6tzJs6fPn0CDCh1KtKjRo0iTKl3KtKnTp1CjSp1KtarVqwwDAgAh+QQBCgABACwAAAAAUAAwAIEAAP8AAAAAAAAAAAAIZgABCBxIsKDBgwgTKlzIsKHDhxAjSpxIsaLFixgzatzIsaPHjyBDihxJsqTJkyhTqlzJsqXLlzBjypxJs6bNmzhz6tzJs6fPn0CDCh1KtKjRo0iTKl3KtKnTp1CjSp1KtarVqwwDAgA7', 'base64');

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/wechat-cover-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'wechat-cover-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import './ui/liquidGlassKit.css';
          import './global.css';
          import { createAppRoot } from './createAppRoot';
          import WechatComposer from './WechatComposer';
          import { setToken } from './services/sessionToken';
          setToken('cover-fixture-token');
          const app = createAppRoot();
          window.renderArticle = (article, key) => app.render(
            <WechatComposer key={key} guided workspaceId={23} initialArticle={article} />
          );
          window.renderArticle(window.fixtureDraft, 'both-covers');
        `;
      },
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const css = output.find(asset => asset.fileName.endsWith('.css')).fileName;
  const script = output.find(chunk => chunk.isEntry).fileName;
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="stylesheet" href="/${css}"><div id="root"></div><script type="module" src="/${script}"></script>`;
  return { html, files: new Map(output.map(file => ['/' + file.fileName, file])) };
}

async function saveCover(page, button, filename) {
  const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
  try {
    assert.equal(download.suggestedFilename(), filename);
    return await fs.readFile(await download.path());
  } finally {
    await download.delete();
  }
}

async function verify(browser, app, width, png) {
  const page = await browser.newPage({
    viewport: { width, height: 720 }, isMobile: width === 320, hasTouch: width === 320, reducedMotion: 'reduce',
  });
  page.setDefaultTimeout(7000);
  const errors = [];
  const manifests = [];
  const media = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.addInitScript(draft => { window.fixtureDraft = draft; }, {
      title: '样稿',
      doc: [{ uid: 'body', kind: 'para', html: '<p>用于封面检查的正文。</p>' }],
      meta: { coverBig: widePath + '?ma=stale#mamage-photo=11', coverSmall: animatedPath },
    });
    await page.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
      const asset = app.files.get(url.pathname);
      if (asset) return route.fulfill({
        contentType: asset.fileName.endsWith('.css') ? 'text/css' : 'text/javascript', body: asset.source || asset.code,
      });
      if (url.pathname === '/api/photos/delivery-sources') {
        manifests.push({ method: request.method(), body: request.postDataJSON(), headers: request.headers() });
        return route.fulfill({ json: { items: [{ id: 11, url: widePath + '?ma=fresh&original=1' }] } });
      }
      if (url.pathname === widePath) {
        media.push({ query: url.search, headers: request.headers() });
        if (url.search === '?ma=fresh') {
          return route.fulfill({ contentType: 'image/png', body: png });
        }
        return route.fulfill({ status: 403 });
      }
      if (url.pathname === editedPath) return route.fulfill({ contentType: 'image/png', body: png });
      if (url.pathname === animatedPath) return route.fulfill({ contentType: 'application/octet-stream', body: gif });
      return route.fulfill({ json: { items: [], list: [] } });
    });
    await page.goto(origin);
    const preview = page.getByRole('dialog', { name: '推文预览' });
    const editor = page.getByRole('dialog', { name: '图片编辑' });
    const previewButton = page.getByRole('button', { name: '推文预览', exact: true });
    const previewAction = name => preview.getByRole('button', { name, exact: true });
    const editAction = name => editor.getByRole('button', { name, exact: true });
    const apply = editAction('应用');
    const assertSelected = preset => editAction(preset).and(page.locator('[aria-pressed="true"]')).waitFor();
    const openPreview = async () => {
      if (width <= 520) {
        await page.getByRole('button', { name: '更多', exact: true }).tap();
        await page.getByRole('menuitem', { name: '推文预览', exact: true }).tap();
      } else {
        await previewButton.click();
      }
      if (width > 768) await previewAction('推文信息').click();
    };

    await openPreview();
    const bigDownload = previewAction('下载大图封面');
    const smallDownload = previewAction('下载小图封面');
    assert.deepEqual(await saveCover(page, bigDownload, '样稿-大图封面.png'), png);
    assert.deepEqual(await saveCover(page, smallDownload, '样稿-小图封面.gif'), gif);

    await previewAction('裁剪大图封面').click();
    await assertSelected('2.35:1');
    await editor.locator('.wie-cropbox').waitFor();
    await editor.locator('.wie-stage').evaluate((stage, viewport) => {
      const area = stage.parentElement;
      const img = stage.querySelector('img').getBoundingClientRect();
      const crop = stage.querySelector('.wie-cropbox').getBoundingClientRect();
      if (area.scrollWidth > area.clientWidth + 1 || crop.left < 0 || crop.right > viewport ||
        Math.abs(img.width / img.height - 1000 / 600) > 0.01) {
        throw new Error('封面编辑舞台、图像和裁剪框须在可视宽度内保持同一比例');
      }
    }, width);
    await editAction('自由').click();
    await assertSelected('自由');
    await editAction('重置全部').click();
    await assertSelected('2.35:1');
    await apply.click();
    await editor.waitFor({ state: 'hidden' });
    const croppedBig = await saveCover(page, bigDownload, '样稿-大图封面.png');
    const wide = await sharp(croppedBig).metadata();
    assert.equal(wide.format, 'png');
    assert.equal(wide.hasAlpha, true);
    assert.ok(Math.abs(wide.width / wide.height - 2.35) < 0.01, `wide crop: ${wide.width}×${wide.height}`);

    await previewAction('裁剪小图封面').click();
    await assertSelected('1:1');
    const consent = editor.getByRole('checkbox', { name: /GIF 封面将保存为静态图片/ });
    await consent.waitFor();
    assert.equal(await consent.isChecked(), false);
    assert.equal(await apply.isDisabled(), true);
    await editAction('关闭').click();
    await editor.waitFor({ state: 'hidden' });
    assert.deepEqual(await saveCover(page, smallDownload, '样稿-小图封面.gif'), gif);

    await previewAction('裁剪小图封面').click();
    await consent.check();
    await apply.click();
    await editor.waitFor({ state: 'hidden' });
    const small = await sharp(await saveCover(page, smallDownload, '样稿-小图封面.jpg')).metadata();
    assert.equal(small.format, 'jpeg');
    assert.equal(small.width, small.height);
    assert.deepEqual(await saveCover(page, bigDownload, '样稿-大图封面.png'), croppedBig);

    assert.equal(manifests.length, 2, 'only uncropped managed cover download and edit renew their source');
    for (const { method, body, headers } of manifests) {
      assert.equal(method, 'POST');
      assert.deepEqual(body, { photoIds: [11] });
      assert.equal(headers.authorization, 'Bearer cover-fixture-token');
      assert.equal(headers['x-mamage-unit-id'], '23');
    }
    const fresh = media.filter(({ query }) => query === '?ma=fresh');
    assert.ok(fresh.length > 0);
    assert.ok(fresh.every(({ headers }) => !headers.authorization && !headers.cookie));
    assert.equal(media.some(({ query }) => query.includes('original=1')), false);

    await page.evaluate(coverBig => window.renderArticle({
      ...window.fixtureDraft, title: '仅大封面', meta: { coverBig },
    }, 'one-cover'), editedPath + '?ma=edited#mamage-photo=11');
    await openPreview();
    assert.deepEqual(await saveCover(page, bigDownload, '仅大封面-大图封面.png'), png);
    assert.equal(await smallDownload.count(), 0, 'the card fallback does not create a confirmed small cover');
    await previewAction('裁剪大图封面').click();
    await editAction('自由').click();
    await apply.click();
    await editor.waitFor({ state: 'hidden' });
    const free = await sharp(await saveCover(page, bigDownload, '仅大封面-大图封面.png')).metadata();
    assert.deepEqual([free.width, free.height], [800, 480]);
    assert.deepEqual(errors, []);
    console.log(`${width}px 大小封面裁剪、GIF 确认、独立下载通过`);
  } finally {
    await page.close();
  }
}

async function main() {
  assert.equal((await sharp(gif, { animated: true }).metadata()).pages, 2);
  const png = await sharp({
    create: { width: 1000, height: 600, channels: 4, background: { r: 25, g: 100, b: 140, alpha: 0.45 } },
  }).png().toBuffer();
  const app = await bundle();
  const browser = await chromium.launch();
  try {
    for (const width of [1440, 320]) await verify(browser, app, width, png);
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
