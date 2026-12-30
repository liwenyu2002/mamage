const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');

const root = path.resolve(__dirname, '..');
const runtime = createRequire(path.join(root, '../server/package.json'));
const { chromium } = runtime('playwright');
const origin = 'http://mobile-viewer.fixture';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP5sAAAAASUVORK5CYII=', 'base64');
const filename = '现场原始相机文件_摄影报道与环节照片_'.repeat(8) + '.png';
const sectionName = '第十二场宣讲报名与采访安排'.repeat(5);
const sections = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, name: i === 11 ? sectionName : `第 ${i + 1} 场`, sortOrder: i }));
const photos = [101, 102].map(id => ({ id, projectId: 8, unitId: 11, title: '团代会校园活动现场', originalFilename: filename,
  url: '/api/image/local.png', thumbUrl: '/api/image/local.png', photographerId: 5, description: '校园采访照片。'.repeat(44),
  tags: ['采访', '活动'], aiStatus: 'done' }));

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/mobile-viewer-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
    plugins: [{
      name: 'mobile-viewer-fixture',
      resolveId: id => id === input ? id : null,
      load: id => id === input ? `
        import React from 'react';
        import './ui/liquidGlassKit.css';
        import './global.css';
        import { createAppRoot } from './createAppRoot';
        import { bindTabWorkspace, setToken } from './services/sessionToken';
        import { setPermissions } from './permissions/permissionStore';
        import ProjectDetail from './ProjectDetail';
        const permissions = ['photos.view', 'photos.edit', 'tags.edit', 'upload.photo'];
        setToken('isolated-viewer');
        bindTabWorkspace({ 'x-mamage-unit-id': '11' });
        setPermissions(permissions);
        createAppRoot().render(<ProjectDetail projectId={8} shareUnitId={11} compactHeader
          currentUser={{ id: 5, activeUnitId: 11, metadataEditScope: 'unit', permissions }} />);
      ` : null,
    }],
  });
  const entry = output.find(asset => asset.isEntry).fileName;
  const css = output.find(asset => asset.fileName.endsWith('.css')).fileName;
  return {
    html: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/${css}"><div id="root"></div><script type="module" src="/${entry}"></script>`,
    assets: new Map(output.map(asset => ['/' + asset.fileName, asset])),
  };
}

function visibleHit(node) {
  const rect = node.getBoundingClientRect();
  const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  const { offsetTop, height } = window.visualViewport;
  return rect.top >= offsetTop && rect.bottom <= offsetTop + height && node.contains(hit);
}

function setKeyboardHeight(page, height) {
  return page.evaluate(height => {
    const viewport = window.visualViewport;
    if (height === null) delete viewport.height;
    else Object.defineProperty(viewport, 'height', { configurable: true, value: height });
    viewport.dispatchEvent(new Event('resize'));
  }, height);
}

async function assertToneLayout(tone, keyboardOpen = false) {
  for (const [locale, labels] of [
    ['zh-CN', null],
    ['en', ['Edit photo', 'Unsaved changes', 'Exposure compensation (EV)', 'Color adjustments', 'Crop and rotate', 'Compare side by side', 'Auto lighting', 'Reset adjustments', 'Save changes']],
    ['de', ['Foto bearbeiten', 'Nicht gespeicherte Änderungen', 'Belichtungskorrektur in Lichtwerten (EV)', 'Farbanpassungen', 'Zuschneiden und drehen', 'Nebeneinander vergleichen', 'Automatische Belichtung', 'Einstellungen zurücksetzen', 'Änderungen speichern']],
  ]) {
    const { heights, ...layout } = await tone.evaluate((panel, { locale, labels }) => {
      // Exercise translated text lengths without changing the app's locale or handlers.
      const nodes = [
        '.tone-editor-title h2', '.tone-editor-title span', '#tone-exposure label',
        '.tone-edit-modes button:first-child span', '.tone-edit-modes button:last-child span',
        '.tone-compare button:first-child span', '.tone-editor-footer button:first-child',
        '.tone-editor-footer button:nth-child(2)', '.tone-save',
      ].map(selector => panel.querySelector(selector).firstChild);
      const originals = nodes.map(node => node.data);
      const originalLang = panel.lang;
      const body = panel.querySelector('.tone-editor-body');
      const scrollTop = body.scrollTop;
      try {
        panel.lang = locale;
        if (labels) nodes.forEach((node, i) => { node.data = labels[i]; });
        body.scrollTop = 0;
        const bounds = body.getBoundingClientRect();
        const exposure = panel.querySelector('#tone-exposure').getBoundingClientRect();
        const number = panel.querySelector('#tone-value-exposure').getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(nodes[2]);
        const save = panel.querySelector('.tone-save');
        const button = save.getBoundingClientRect();
        const viewport = window.visualViewport;
        return {
          heights: { exposure: exposure.height, body: bounds.height, footer: button.height },
          exposureVisible: exposure.top >= bounds.top && exposure.bottom <= bounds.bottom,
          labelFits: [...text.getClientRects()].every(rect => rect.right <= number.left || rect.bottom <= number.top),
          bodyFits: body.scrollWidth <= body.clientWidth + 1,
          footerFits: save.parentElement.scrollWidth <= save.parentElement.clientWidth + 1,
          saveReachable: button.height >= 44 && button.top >= viewport.offsetTop &&
            button.bottom <= viewport.offsetTop + viewport.height &&
            save.contains(document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2)),
        };
      } finally {
        nodes.forEach((node, i) => { node.data = originals[i]; });
        panel.lang = originalLang;
        body.scrollTop = scrollTop;
      }
    }, { locale, labels });
    assert.deepEqual(layout, {
      exposureVisible: true, labelFits: true, bodyFits: true, footerFits: true,
      // The disabled save button is expected to remain visible and have a touch target.
      saveReachable: true,
    }, `${locale}, keyboard ${keyboardOpen ? 'open' : 'closed'}: ${JSON.stringify(heights)}`);
  }
}

async function verifyTone(page, viewer, keyboardHeight, renders, saves) {
  const toolbar = viewer.getByRole('toolbar', { name: '媒体操作' });
  const button = toolbar.getByRole('button', { name: '调色', exact: true });
  await button.tap();
  const tone = viewer.getByRole('region', { name: '照片调色' });
  const canvas = viewer.locator('canvas[data-tone-duration]');
  await canvas.waitFor({ state: 'attached' });
  const image = await canvas.boundingBox();
  assert.ok(image.height >= 136 && image.width >= 208, `调色预览尺寸 ${JSON.stringify(image)}`);
  assert.ok(await canvas.evaluate(visibleHit));
  await assertToneLayout(tone);
  const exposureSlider = tone.getByRole('slider', { name: '曝光 EV' });
  await tone.getByRole('spinbutton', { name: '曝光数值' }).press('Tab');
  assert.equal(await exposureSlider.evaluate(el => document.activeElement === el), true);

  await tone.getByRole('tab', { name: '裁切与旋转' }).tap();
  await tone.getByRole('button', { name: '1:1', exact: true }).tap();
  const grip = viewer.locator('.ReactCrop__drag-handle.ord-nw');
  await grip.waitFor();
  const selection = viewer.locator('.ReactCrop__crop-selection');
  await selection.evaluate(el => el.addEventListener('click', () => { el.dataset.clicked = 'yes'; }));
  const session = await page.context().newCDPSession(page);
  try {
    // A small correction can fall inside the browser's tap threshold.
    for (const distance of [6, 16]) {
      const before = await selection.boundingBox();
      const handle = await grip.boundingBox();
      assert.ok(await grip.evaluate(visibleHit));
      const point = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 };
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: point.x + distance, y: point.y + distance }] });
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const after = await selection.boundingBox();
      assert.ok(after.width < before.width - 4, '拖动裁剪手柄会缩小选区');
      assert.ok(Math.abs(after.width - after.height) <= 2, '拖动后仍保留 1:1 比例');
      assert.equal(await selection.getAttribute('data-clicked'), null, '拖动裁剪手柄松手时不应触发点击');
    }
  } finally { await session.detach(); }

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    toolbar.getByRole('button', { name: '下载当前调色', exact: true }).tap(),
  ]);
  assert.match(download.suggestedFilename(), /\.jpg$/);
  assert.equal(await download.failure(), null);
  const originals = renders.filter(request => request.variant === 'original');
  assert.equal(originals.length, 1, '拖动后轻触一次只下载一次');
  assert.ok(originals[0].adjustments.crop?.width > 0);

  await tone.getByRole('tab', { name: '调色', exact: true }).tap();
  const exposure = tone.getByRole('spinbutton', { name: '曝光数值' });
  await exposure.tap();
  await exposure.fill('0.5');
  await setKeyboardHeight(page, keyboardHeight);
  await page.waitForFunction(height =>
    document.querySelector('.viewer-overlay--workspace').getBoundingClientRect().bottom <= height + 1, keyboardHeight);
  const save = tone.getByRole('button', { name: '保存', exact: true });
  await page.waitForFunction(() => !document.querySelector('.tone-save').disabled);
  assert.ok(await exposure.evaluate(visibleHit));
  assert.ok(await save.evaluate(visibleHit));
  await assertToneLayout(tone, true);
  assert.ok((await canvas.boundingBox()).height >= 72, '键盘打开时仍能看到调色照片');
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/photos/101' &&
      response.request().method() === 'PATCH' && response.ok()),
    save.tap(),
  ]);
  await tone.getByText('已保存', { exact: true }).waitFor();
  assert.equal(saves[0].adjustments.exposure, 0.5);
  assert.deepEqual(saves[0].adjustments.crop, originals[0].adjustments.crop);
  await tone.getByRole('button', { name: '关闭调色', exact: true }).tap();
  await tone.waitFor({ state: 'hidden' });
  await setKeyboardHeight(page, null);
  assert.ok(await button.evaluate(el => document.activeElement === el));
}

let app, browser;
before(async () => {
  app = await bundle();
  browser = await chromium.launch();
});
after(() => browser?.close());

async function openViewerPage(t, viewport, handleApi) {
  const page = await browser.newPage({ viewport, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
    const asset = app.assets.get(url.pathname);
    if (asset) return route.fulfill({ contentType: asset.fileName.endsWith('.css') ? 'text/css' : 'text/javascript', body: asset.code || asset.source });
    return handleApi(route, req, url);
  });
  await page.goto(origin + '/?projectId=8');
  return page;
}

test('slow direct storage eligibility only signs the active slide after switching or closing', { timeout: 15000 }, async t => {
  const rows = Array.from({ length: 128 }, (_, i) => ({ ...photos[0], id: 101 + i, thumbUrl: `/api/image/${101 + i}.png` }));
  const status = Promise.withResolvers();
  t.after(() => status.resolve());
  let checks = 0;
  const signed = [];
  const page = await openViewerPage(t, { width: 390, height: 844 }, async (route, req, url) => {
    if (url.pathname === '/api/projects/8') return route.fulfill({ json: { id: 8, unitId: 11, photos: rows, count: rows.length } });
    if (url.pathname.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/png', body: png });
    if (url.pathname === '/api/photos/direct-status') {
      checks++;
      await status.promise;
      return route.fulfill({ json: { eligible: true } });
    }
    const id = url.pathname.match(/^\/api\/photos\/(\d+)\/direct-url$/)?.[1];
    if (id) {
      signed.push(id);
      return route.fulfill({ json: { url: `/api/image/signed-${id}.png`, expiresIn: 60 } });
    }
    return route.fulfill({ json: { list: [], total: 0 } });
  });
  const open = () => page.locator('[data-photo-id="101"] .detail-photo-open').tap();
  const image = name => page.locator(`.viewer-slide img[src$="/${name}.png"]`).waitFor();
  await Promise.all([page.waitForRequest('**/api/photos/direct-status'), open()]);
  for (const id of [102, 103]) {
    await page.keyboard.press('ArrowRight');
    await image(id);
  }
  await page.keyboard.press('Escape');
  await page.locator('.viewer-overlay').waitFor({ state: 'detached' });
  await open();
  await image(101);
  await page.keyboard.press('ArrowRight');
  await image(102);
  status.resolve();
  await image('signed-102');
  assert.deepEqual(signed, ['102']);
  await page.keyboard.press('ArrowRight');
  await image('signed-103');
  await page.keyboard.press('ArrowLeft');
  await image('signed-102');
  assert.deepEqual(signed, ['102', '103'], 'Returning to a live URL should reuse it');
  assert.equal(checks, 1, 'All slides share the eligibility check');
});

test('mobile photo viewer and upload leave touch controls and full names reachable', { timeout: 45000 }, async t => {
  const pixels = await runtime('sharp')({ create: { width: 640, height: 360, channels: 3, background: '#556677' } }).jpeg().toBuffer();
  for (const [width, height, keyboardHeight] of [[320, 568, 352], [360, 640, 385], [390, 844, 523], [568, 320, 180], [844, 390, 220]]) {
    await t.test(`${width}×${height}`, async t => {
      const uploaded = [], edits = [], renders = [], saves = [];
      let photo = { ...photos[0], editRevision: 'fixture-v1' };
      const page = await openViewerPage(t, { width, height }, async (route, req, url) => {
        if (url.pathname.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/jpeg', body: pixels });
        if (url.pathname === '/api/photos/101/pixel-source' || url.pathname === '/api/photos/101/rendered') {
          if (req.method() === 'POST') renders.push(req.postDataJSON());
          return route.fulfill({ contentType: 'image/jpeg', body: pixels, headers: {
            'X-MaMage-Tone-Engine': 'mamage-tone-v3-srgb', 'X-MaMage-Source-Width': '640', 'X-MaMage-Source-Height': '360',
          } });
        }
        if (url.pathname === '/api/projects/8') return route.fulfill({
          json: { id: 8, name: '离线校园相册', unitId: 11, photos, count: photos.length, timelineEnabled: true, timelineSections: sections },
        });
        if (url.pathname === '/api/photos/101' && req.method() === 'PATCH') {
          const { expectedMetadata, ...change } = req.postDataJSON();
          if (change.adjustments) {
            saves.push(change);
            photo = { ...photo, adjustments: { ...change.adjustments, baked: true }, editRevision: 'fixture-v2' };
          } else {
            edits.push(change);
            photo = { ...photo, ...change, descriptionSource: 'editor' };
          }
          return route.fulfill({ json: photo });
        }
        if (url.pathname === '/api/photos/101') return route.fulfill({ json: photo });
        if (url.pathname === '/api/upload/photo' && req.method() === 'POST') {
          const form = await new Response(req.postDataBuffer(), { headers: { 'content-type': req.headers()['content-type'] } }).formData();
          uploaded.push([form.get('file').name, form.get('timelineSectionId')]);
          return route.fulfill({ json: { id: 801, url: '/api/image/local.png', thumbUrl: '/api/image/local.png' } });
        }
        return route.fulfill({ json: { list: [], total: 0 } });
      });
      await page.locator('.detail-photo-open').first().tap();
      const viewer = page.getByRole('dialog', { name: '媒体查看器' });
      const controls = viewer.getByRole('toolbar', { name: '媒体操作' }).getByRole('button');
      await controls.last().waitFor();
      assert.equal(await controls.count(), 7);
      const rows = await controls.evaluateAll(buttons => [...new Set(buttons.map(button => Math.round(button.getBoundingClientRect().y)))]);
      assert.equal(rows.length, 1, '常用按钮在一行内可达');
      for (const button of await controls.all()) {
        const box = await button.boundingBox();
        assert.ok(box.width >= 44 && box.height >= 44, JSON.stringify(box));
        assert.ok(await button.evaluate(visibleHit));
      }

      await verifyTone(page, viewer, keyboardHeight, renders, saves);

      await viewer.getByRole('button', { name: '显示信息', exact: true }).tap();
      const info = viewer.getByRole('complementary', { name: '媒体信息' });
      const initialHeight = await info.evaluate(el => el.clientHeight);
      await info.getByRole('button', { name: '查看全名' }).tap();
      const name = info.locator('.viewer-sidebar-head strong');
      assert.equal(await name.textContent(), filename);
      assert.equal(await info.evaluate(el => el.clientHeight), initialHeight);
      assert.ok(await name.evaluate(el => el.scrollHeight <= el.clientHeight + 1));
      const tag = info.locator('#viewer-tag-input');
      await tag.scrollIntoViewIfNeeded();
      assert.ok(await tag.evaluate(visibleHit), 'expanding a long filename leaves the form reachable in the same scroll area');

      await info.locator('#viewer-description').fill('现场补记已核对');
      await tag.tap();
      await setKeyboardHeight(page, keyboardHeight);
      const save = info.getByRole('button', { name: '保存', exact: true });
      await page.waitForFunction(h => document.querySelector('.viewer-overlay--workspace').getBoundingClientRect().bottom <= h + 1, keyboardHeight);
      assert.ok(await tag.evaluate(visibleHit), 'the focused editor is visible above the keyboard');
      await save.scrollIntoViewIfNeeded();
      assert.ok(await save.evaluate(visibleHit), 'save can be reached while the keyboard is up');
      await Promise.all([
        page.waitForResponse(res => new URL(res.url()).pathname === '/api/photos/101' && res.request().method() === 'PATCH' && res.ok()),
        save.tap(),
      ]);
      assert.deepEqual(edits, [{ description: '现场补记已核对' }]);
      await setKeyboardHeight(page, null);
      await viewer.getByRole('button', { name: '关闭', exact: true }).tap();
      await viewer.waitFor({ state: 'hidden' });
      // This width uses the desktop upload form even in landscape touch mode.
      if (width > 768) return;
      await page.getByRole('button', { name: '上传照片或视频', exact: true }).tap();
      const upload = page.getByRole('dialog', { name: '上传照片与视频' });
      await upload.getByText(sectionName, { exact: true }).tap();
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        upload.getByRole('button', { name: '添加照片或视频', exact: true }).tap(),
      ]);
      await chooser.setFiles({ name: filename, mimeType: 'image/png', buffer: png });
      const stagedName = upload.getByText(filename, { exact: true });
      await stagedName.scrollIntoViewIfNeeded();
      assert.ok(await stagedName.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      assert.equal(await upload.locator('.detail-upload-destination strong').innerText(), sectionName);
      const confirm = upload.getByRole('button', { name: '确认上传', exact: true });
      assert.ok(await confirm.evaluate(visibleHit));
      await Promise.all([
        page.waitForResponse(res => new URL(res.url()).pathname === '/api/upload/photo' && res.ok()),
        confirm.tap(),
      ]);
      assert.deepEqual(uploaded, [[filename, '12']]);
    });
  }
});
