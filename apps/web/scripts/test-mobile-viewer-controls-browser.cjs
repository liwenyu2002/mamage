const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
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

test('mobile photo viewer and upload leave touch controls and full names reachable', { timeout: 45000 }, async t => {
  const app = await bundle();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const [width, height, keyboardHeight] of [[320, 568, 352], [390, 844, 523], [568, 320, 180]]) {
    await t.test(`${width}×${height}`, async t => {
      const page = await browser.newPage({ viewport: { width, height }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
      t.after(() => page.close());
      page.setDefaultTimeout(5000);
      const uploaded = [], edits = [];
      await page.route('**/*', async route => {
        const req = route.request(), url = new URL(req.url());
        if (url.origin !== origin) return route.abort();
        if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
        const asset = app.assets.get(url.pathname);
        if (asset) return route.fulfill({ contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css', body: asset.code || asset.source });
        if (url.pathname.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/png', body: png });
        if (url.pathname === '/api/projects/8') return route.fulfill({
          json: { id: 8, name: '离线校园相册', unitId: 11, photos, count: photos.length, timelineEnabled: true, timelineSections: sections },
        });
        if (url.pathname === '/api/photos/101' && req.method() === 'PATCH') {
          const { expectedMetadata, ...change } = req.postDataJSON();
          edits.push(change);
          return route.fulfill({ json: { ...photos[0], ...change, descriptionSource: 'editor' } });
        }
        if (url.pathname === '/api/photos/101') return route.fulfill({ json: photos[0] });
        if (url.pathname === '/api/upload/photo' && req.method() === 'POST') {
          const form = await new Response(req.postDataBuffer(), { headers: { 'content-type': req.headers()['content-type'] } }).formData();
          uploaded.push([form.get('file').name, form.get('timelineSectionId')]);
          return route.fulfill({ json: { id: 801, url: '/api/image/local.png', thumbUrl: '/api/image/local.png' } });
        }
        return route.fulfill({ json: { list: [], total: 0 } });
      });
      await page.goto(origin + '/?projectId=8');
      await page.locator('.detail-photo-open').first().tap();
      const viewer = page.getByRole('dialog', { name: '媒体查看器' });
      const controls = viewer.getByRole('toolbar', { name: '媒体操作' }).getByRole('button');
      await controls.last().waitFor();
      assert.equal(await controls.count(), 7);
      for (const button of await controls.all()) {
        const box = await button.boundingBox();
        assert.ok(box.width >= 44 && box.height >= 44, JSON.stringify(box));
        assert.ok(await button.evaluate(visibleHit));
      }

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
      await page.evaluate(height => {
        const viewport = window.visualViewport;
        Object.defineProperty(viewport, 'height', { configurable: true, value: height });
        viewport.dispatchEvent(new Event('resize'));
      }, keyboardHeight);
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
      await page.evaluate(() => {
        const viewport = window.visualViewport;
        delete viewport.height;
        viewport.dispatchEvent(new Event('resize'));
      });
      await viewer.getByRole('button', { name: '关闭', exact: true }).tap();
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
