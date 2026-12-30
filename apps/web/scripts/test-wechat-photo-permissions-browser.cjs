const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
const origin = 'http://wechat-photo-permissions.fixture';
const actionTimeout = 6500;
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
const photo = (id, fresh = false) => ({ id, projectId: 33, description: `照片 ${id}`,
  url: `/fixture/${fresh ? 'fresh' : 'old'}-${id}.png`, thumbUrl: `/fixture/thumb-${id}.png` });
const button = (scope, name) => scope.getByRole('button', { name, exact: true });

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/wechat-photo-permissions-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
    plugins: [{
      name: 'wechat-photo-permissions-fixture',
      resolveId: id => id === input ? id : null,
      load: id => id === input ? `
        import React from 'react';
        import './ui/liquidGlassKit.css';
        import './global.css';
        import { createAppRoot } from './createAppRoot';
        import { bindTabWorkspace, setToken } from './services/sessionToken';
        import { THEME_PRESETS } from './wechat/themes';
        import WechatComposer from './WechatComposer';
        setToken('photo-confirmation-fixture');
        bindTabWorkspace({ 'x-mamage-unit-id': '21' });
        const image = (uid, id) => ({ uid, kind: 'styled', type: 'imageCard', blockId: THEME_PRESETS.minimal.imageCard,
          photoId: id, src: '/fixture/original-' + id + '.png' });
        const article = { title: '校园活动图文', doc: [
          { uid: 'text', kind: 'para', html: '<p>现场活动正文</p>' }, image('first', 11), image('second', 12),
          { uid: 'spot', kind: 'styled', type: 'imageCard', blockId: THEME_PRESETS.minimal.imageCard, src: '', caption: '占位图：学生展览' },
        ] };
        createAppRoot().render(<WechatComposer guided initialArticle={article}
          currentUser={{ id: 7, permissions: ['photos.view'] }} workspaceId={21}
          onSnapshotChange={state => { window.canvasPhotos = state.doc.filter(b => b.type === 'imageCard').map(
            ({uid, src, photoId}) => [uid, src, photoId]); }} />);
      ` : null,
    }],
  });
  const styles = output.filter(asset => asset.fileName.endsWith('.css')).map(asset => `<link rel="stylesheet" href="/${asset.fileName}">`).join('');
  return {
    html: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles}
      <div id="root"></div><div class="mamage-toast-root"><div role="status"></div><div role="alert"></div></div>
      <script type="module" src="/${output.find(asset => asset.isEntry).fileName}"></script>`,
    files: new Map(output.map(file => ['/' + file.fileName, file])),
  };
}

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

// Playwright's action timeout does not cover promises controlled by the fixture.
async function waitForCheck(check, phase) {
  let timer;
  try {
    await Promise.race([
      check[phase].promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`station-items photo ${check.id}: timed out waiting for ${phase}`)), actionTimeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('公众号真实画布先核对相册、AI 搜图及拖放，已撤权或过时的回包不落稿', { timeout: 30000 }, async t => {
  const start = Date.now();
  const checkpoint = name => t.diagnostic(`${name} +${Date.now() - start}ms`);
  const app = await bundle();
  // Software compositing alone still runs the glass shaders on SwiftShader.
  // Use the app's CSS glass fallback for this CI workflow, keeping the real editor and input.
  const browser = await chromium.launch({ args: process.env.CI ? ['--disable-gpu-compositing', '--disable-webgl'] : [] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(actionTimeout);
  const errors = [], requests = [], foreign = [], writes = [];
  const readable = new Set([51, 52, 53]);
  let delay;
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) { foreign.push(url.href); return route.abort(); }
    if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
    const asset = app.files.get(url.pathname);
    if (asset) return route.fulfill({ contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript', body: asset.code || asset.source });
    if (url.pathname === '/api/photos/station-items') {
      assert.equal(req.method(), 'POST');
      const { photoIds } = req.postDataJSON();
      requests.push({ ids: photoIds, unit: req.headers()['x-mamage-unit-id'], auth: req.headers().authorization });
      if (delay?.id === photoIds[0]) {
        const pending = delay;
        delay = null;
        pending.started.resolve();
        await pending.release.promise;
        try { await route.fulfill({ json: { items: [photo(pending.id, true)] } }); }
        catch { /* Closing the picker may already have cancelled this request. */ }
        finally { pending.finished.resolve(); }
        return;
      }
      return route.fulfill({ json: { items: photoIds.filter(id => readable.has(id)).map(id => photo(id, true)) } });
    }
    if (req.method() !== 'GET') { writes.push(url.pathname); return route.fulfill({ status: 501 }); }
    if (url.pathname === '/api/projects/list') return route.fulfill({ json: { list: [{ id: 33, projectName: '校园相册' }] } });
    if (url.pathname === '/api/photos' || url.pathname === '/api/photos/search') {
      return route.fulfill({ json: { list: [51, 52, 53].map(id => photo(id)), total: 3 } });
    }
    if (url.pathname.startsWith('/fixture/')) return url.pathname.includes('/old-')
      ? route.fulfill({ status: 403 }) : route.fulfill({ contentType: 'image/png', body: pixel });
    return route.fulfill({ json: { list: [], items: [] } });
  });

  const canvas = page.getByLabel('正文画布');
  const picker = page.getByRole('dialog', { name: '选择照片（替换当前图片）' });
  const warning = page.getByRole('alert').getByText('所选照片已无法在当前小组使用，请重新选图', { exact: true });
  const snapshot = () => page.evaluate(() => window.canvasPhotos);
  const photoIds = async () => (await snapshot()).map(row => row[2]).filter(Boolean);
  const replace = async uid => {
    await canvas.locator(`[data-cve-uid="${uid}"] .cve-image-click-target`).click();
    await picker.waitFor();
  };
  const openAlbum = async scope => {
    await scope.getByRole('tab', { name: '相册', exact: true }).click();
    await scope.getByText('校园相册', { exact: true }).click();
  };
  const search = async () => {
    await picker.getByRole('tab', { name: 'AI 搜图', exact: true }).click();
    await picker.getByRole('textbox', { name: '描述要查找的照片' }).fill('学生合影');
    await button(picker, 'AI 搜图').click();
    await button(picker, '照片 51').waitFor();
  };
  const expectPhoto = (uid, id) => page.waitForFunction(({ uid, id }) =>
    window.canvasPhotos.some(row => row[0] === uid && row[2] === id && row[1] === `/fixture/fresh-${id}.png`), { uid, id });
  const sidebar = page.locator('.wxc-side-lib');
  const reject = async action => {
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/photos/station-items'),
      action(),
    ]);
    await warning.waitFor();
  };

  await page.goto(origin);
  await canvas.locator('[data-cve-uid="text"]').waitFor();
  checkpoint('正文画布就绪');
  await openAlbum(sidebar);
  const stale = button(sidebar, '照片 53');
  await stale.waitFor();
  readable.delete(53);
  await reject(() => stale.click());
  assert.deepEqual(await photoIds(), [11, 12]);
  checkpoint('侧栏撤权');

  await replace('first');
  await openAlbum(picker);
  await reject(() => button(picker, '照片 53').click());
  assert.deepEqual(await photoIds(), [11, 12]);
  assert.equal(await picker.isVisible(), true);

  await search();
  readable.delete(51);
  await reject(() => button(picker, '照片 51').click());
  assert.deepEqual(await photoIds(), [11, 12]);
  readable.add(51);
  const held = { id: 51, started: deferred(), release: deferred(), finished: deferred() };
  delay = held;
  await button(picker, '照片 51').click();
  await waitForCheck(held, 'started');
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });

  await replace('second');
  await search();
  await button(picker, '照片 52').click();
  await expectPhoto('second', 52);
  await picker.waitFor({ state: 'hidden' });
  held.release.resolve();
  await waitForCheck(held, 'finished');
  assert.deepEqual(await photoIds(), [11, 52]);
  checkpoint('相册、AI 搜图及旧回包');

  // Exercise the real pointer drop, including suppressing the source click.
  const drag = async () => {
    await stale.scrollIntoViewIfNeeded();
    const source = await stale.boundingBox();
    const target = await canvas.locator('[data-cve-uid="text"]').boundingBox();
    assert.ok(source && target);
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await page.mouse.down();
    // Cross the drag threshold, then land on the block. Each move waits on the renderer.
    await page.mouse.move(target.x + target.width / 2, target.y + 2, { steps: 2 });
    await page.locator('.wxc-drag-ghost').waitFor();
    await page.mouse.up();
  };
  await reject(drag);
  assert.deepEqual(await photoIds(), [11, 52]);
  readable.add(53);
  await drag();
  await page.waitForFunction(() => window.canvasPhotos.some(row => row[2] === 53 && row[1] === '/fixture/fresh-53.png'));
  assert.deepEqual(await photoIds(), [53, 11, 52]);

  const heldDrop = { id: 53, started: deferred(), release: deferred(), finished: deferred() };
  delay = heldDrop;
  await drag();
  await waitForCheck(heldDrop, 'started');
  await canvas.locator('[data-cve-uid="text"] [contenteditable="true"]').fill('画布在拖放核对期间继续编辑。');
  heldDrop.release.resolve();
  await waitForCheck(heldDrop, 'finished');
  await page.getByRole('alert').getByText('画布已变化，请重新选择照片和位置').waitFor();
  assert.deepEqual(await photoIds(), [53, 11, 52]);
  checkpoint('拖放及编辑期间的回包');

  await sidebar.getByRole('tab', { name: '模板', exact: true }).click();
  await button(sidebar, '为 1 张占位图配图').click();
  const fill = page.getByRole('dialog', { name: 'AI 配图' });
  await button(fill, '照片 51').click();
  readable.delete(51);
  await reject(() => button(fill, '替换 1 张占位图').click());
  assert.equal(await fill.isVisible(), true);
  assert.deepEqual(await photoIds(), [53, 11, 52]);
  readable.add(51);
  await button(fill, '替换 1 张占位图').click();
  await expectPhoto('spot', 51);
  await fill.waitFor({ state: 'hidden' });
  checkpoint('占位图替换');
  assert.deepEqual(requests.map(item => item.ids), [[53], [53], [51], [51], [52], [53], [53], [53], [51], [51]]);
  assert.ok(requests.every(item => item.unit === '21' && item.auth === 'Bearer photo-confirmation-fixture'));
  assert.deepEqual(errors, []);
  assert.deepEqual(foreign, []);
  assert.deepEqual(writes, []);
});
