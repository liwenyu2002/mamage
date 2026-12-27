const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');
const root = path.resolve(__dirname, '..');
const origin = 'http://wechat-photo-delivery.test';
const button = (parent, name) => parent.getByRole('button', { name, exact: true });
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true });

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/wechat-photo-delivery.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
    plugins: [{
      name: 'photo-delivery-fixture',
      resolveId: id => id === input ? id : null,
      load: id => id === input ? `
        import React from 'react';
        import './ui/liquidGlassKit.css';
        import './global.css';
        import './newsWriter.css';
        import { createAppRoot } from './createAppRoot';
        import { bindTabWorkspace, setToken } from './services/sessionToken';
        import { listRawPhotos } from './wechat/docModel';
        import { replacePickedRawPhoto } from './wechat/pickerPhoto';
        import WechatComposer from './WechatComposer';
        setToken('fixture');
        bindTabWorkspace({ 'x-mamage-unit-id': '21' });
        window.replacePhotos = html => listRawPhotos([0,1,2].reduce((body, i) =>
          replacePickedRawPhoto(body, i, { src: '/api/image/a.png?ma=fixture', photoId: 31 + i }), html));
        const doc = [
          { uid: 'cover', kind: 'styled', type: 'imageCard', photoId: 12, src: '/api/image/a.png?ma=old' },
          { uid: 'poster', kind: 'raw', html: '<p>现场记录</p><img src="/api/image/a.png?ma=old#mamage-photo=12"><picture><source srcset="/old.jpg"><img src="/api/image/b.png?ma=old" data-src="/old.jpg" srcset="/old.jpg"></picture>' },
        ];
        createAppRoot().render(<WechatComposer guided initialArticle={{ title: '校园开放日', doc }}
          currentUser={{ id: 7 }} workspaceId={21} onSnapshotChange={state => { window.snapshot = state; }} />);
      ` : null,
    }],
  });
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<link rel="stylesheet" href="/' + output.find(asset => asset.fileName.endsWith('.css')).fileName + '">' +
    '<div id="root"></div><div class="mamage-toast-root"><div role="status"></div><div role="alert"></div></div>' +
    '<script type="module" src="/' + output.find(chunk => chunk.isEntry).fileName + '"></script>';
  return { html, files: new Map(output.map(asset => ['/' + asset.fileName, asset])) };
}

test('导入排版换图后可核验、复制与手机预览，撤权时定位同图的全部位置', async t => {
  const app = await bundle();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const width of [1440, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 700 }, isMobile: width === 320,
      hasTouch: width === 320, reducedMotion: 'reduce', serviceWorkers: 'block' });
    page.setDefaultTimeout(7500);
    const errors = [], previews = [], manifests = [];
    let denied = false;
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => {
      window.copies = [];
      document.execCommand = cmd => {
        if (cmd !== 'copy') return false;
        const clipboardData = new DataTransfer();
        document.dispatchEvent(new ClipboardEvent('copy', { cancelable: true, clipboardData }));
        window.copies.push(clipboardData.getData('text/html'));
        return true;
      };
    });
    await page.route('**/*', route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
      const asset = app.files.get(url.pathname);
      if (asset) return route.fulfill({ contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript', body: asset.code || asset.source });
      const photo = id => ({ id, projectId: 33, description: '现场合影', url: '/api/image/' + id + '.png?ma=fresh' });
      if (url.pathname === '/api/projects/list') return route.fulfill({ json: { list: [{ id: 33, projectName: '开放日' }] } });
      if (url.pathname === '/api/photos') return route.fulfill({ json: { list: [photo(25)], total: 1 } });
      if (url.pathname === '/api/photos/station-items') {
        return route.fulfill({ json: { items: req.postDataJSON().photoIds.filter(id => !denied || id !== 12).map(photo) } });
      }
      if (url.pathname === '/api/photos/delivery-sources') {
        const { photoIds } = req.postDataJSON();
        manifests.push(photoIds);
        if (denied && photoIds.includes(12)) return route.fulfill({ status: 404, json: { error: 'PHOTO_NOT_FOUND' } });
        return route.fulfill({ json: { items: photoIds.map(id => ({ id, url: '/api/image/' + id + '.png?ma=renewed&original=1' })) } });
      }
      if (url.pathname === '/api/wechat-preview') {
        previews.push(req.postDataJSON());
        return route.fulfill({ json: { path: '/preview/fixture' } });
      }
      return route.fulfill({ json: { items: [], list: [] } });
    });
    await page.goto(origin);
    const check = button(page, '交稿前检查'), copy = button(page, '复制到公众号');
    const review = dialog(page, '交稿前检查'), failed = dialog(page, '配图核验未通过');
    const replace = scope => button(scope, '更换第 2 块第 2 张图');
    const picker = dialog(page, '选择照片（替换当前图片）');
    const preview = async () => {
      if (width === 320) {
        await button(page, '更多').tap();
        await page.getByRole('menuitem', { name: '手机预览', exact: true }).tap();
      } else await button(page, '手机预览').click();
    };
    await check.click();
    assert.deepEqual(await page.evaluate(() => window.replacePhotos('<img><svg><image/></svg><section style="background-image:url(/old.png)"></section>')
      .map(p => p.url)), [31, 32, 33].map(id => '/api/image/a.png?ma=fixture#mamage-photo=' + id));
    await replace(review).waitFor();
    assert.equal(await review.getByRole('listitem').count(), 1);
    await replace(review).press('Enter');
    await picker.waitFor();
    await page.keyboard.press('Escape');
    await picker.waitFor({ state: 'hidden' });
    assert.ok(await replace(review).evaluate(el => el === document.activeElement));
    await page.keyboard.press('Escape');
    await copy.click();
    await replace(failed).waitFor();
    assert.deepEqual(manifests, []);
    await page.keyboard.press('Escape');
    await preview();
    if (width === 320) await replace(failed).tap();
    else await replace(failed).click();
    await picker.getByRole('tab', { name: '相册', exact: true }).click();
    await picker.getByText('开放日', { exact: true }).click();
    await button(picker, '现场合影').click();
    await picker.waitFor({ state: 'hidden' });
    await failed.waitFor({ state: 'hidden' });
    const body = await page.evaluate(() => window.snapshot.doc[1].html);
    assert.match(body, /现场记录.*mamage-photo=12.*mamage-photo=25/);
    assert.doesNotMatch(body, /old\.jpg|srcset|data-src/);
    await check.click();
    await review.waitFor();
    assert.match(await review.innerText(), /本次检查未发现待处理项/);
    await page.keyboard.press('Escape');
    await copy.click();
    await page.waitForFunction(() => window.copies.length === 1);
    assert.deepEqual(manifests, [[12, 25]]);
    assert.match(await page.evaluate(() => window.copies[0]), /25\.png\?ma=renewed#mamage-photo=25/);
    await preview();
    await dialog(page, '手机预览').waitFor();
    assert.match(previews[0].html, /25\.png\?ma=fresh/);
    await page.keyboard.press('Escape');
    denied = true;
    for (const action of [preview, () => copy.click()]) {
      await action();
      await button(failed, '更换第 1 块第 1 张图').waitFor();
      await button(failed, '更换第 2 块第 1 张图').waitFor();
      assert.equal(await replace(failed).count(), 0);
      await button(failed, '定位到第 2 块').click();
      await page.waitForFunction(() => document.activeElement.dataset.cveUid === 'poster');
    }
    assert.equal(previews.length, 1);
    assert.equal(await page.evaluate(() => window.copies.length), 1);
    assert.equal(await page.evaluate(() => window.snapshot.doc[1].html), body);
    assert.deepEqual(errors, []);
    await page.close();
  }
});
