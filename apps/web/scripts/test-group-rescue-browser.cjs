// MAMAGE_GROUP_RESCUE_DIST=/path/to/isolated/build node --test apps/web/scripts/test-group-rescue-browser.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const load = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = load('playwright');

const dist = process.env.MAMAGE_GROUP_RESCUE_DIST;
assert.ok(dist && fs.existsSync(path.join(dist, 'index.html')), 'Provide a separate webpack output directory');
const mime = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html' };
const pagePath = '/function/group-rescue';
const apiPath = '/api/photos/group-rescue';
const resultPath = apiPath + '/results/31';
const imageUrl = id => '/api/image/fixture-' + id + '.png';
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/DfcAAAAASUVORK5CYII=', 'base64');
const view = (photoId, title) => ({ photoId, title, originalUrl: imageUrl(photoId) + '?original=1' });

test('the private result opens source originals and rechecks them on reload', async t => {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const asset = path.resolve(dist, '.' + pathname);
    const file = asset.startsWith(path.resolve(dist) + path.sep) && fs.existsSync(asset) && fs.statSync(asset).isFile()
      ? asset : path.join(dist, 'index.html');
    res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
    fs.createReadStream(file).pipe(res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch();
  t.after(() => browser.close());

  for (const width of [1280, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 860 } });
    try {
      let restricted = false;
      let editor = true;
      let resultReads = 0;
      const starts = [];
      const errors = [];
      await context.addInitScript(() => {
        localStorage.setItem('mamage_jwt_token', 'isolated-group-rescue-editor');
        localStorage.setItem('photo-transfer-selection:7:unknown:legacy', JSON.stringify(
          [1, 2, 4].map(id => ({ id, url: '/api/image/fixture-' + id + '.png', type: 'normal' }))
        ));
      });
      await context.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== base) return route.abort();
        if (url.pathname.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/png', body: image });
        if (!url.pathname.startsWith('/api/')) return route.continue();
        if (url.pathname === '/api/users/me') return route.fulfill({ json: {
          id: 7, name: '结果复核编辑', role: editor ? 'admin' : 'viewer', activeUnitId: null,
          permissions: editor ? ['projects.view', 'photos.view', 'photos.edit'] : ['projects.view', 'photos.view'],
          access: { photoReadScope: restricted ? 'own' : 'workspace' },
        } });
        if (url.pathname === '/api/workspaces') return route.fulfill({ json: { enabled: false } });
        if (url.pathname === apiPath && request.method() === 'POST') {
          starts.push(request.postDataJSON());
          return route.fulfill({ json: { jobId: 'fixture-job' } });
        }
        if (url.pathname === apiPath + '/fixture-job') return route.fulfill({
          json: { status: 'done', resultPhotoId: 31, replacedCount: 3 },
        });
        if (url.pathname === resultPath) {
          resultReads += 1;
          if (resultReads === 1) return route.fulfill({ status: 502, json: { error: 'Fixture transient failure' } });
          return route.fulfill({ json: {
            result: { ...view(31, '合影救场'), thumbUrl: imageUrl(31), replacedCount: 3 },
            base: view(1, '基底测试原图'),
            references: [
              { ...view(2, '手选参考'), source: 'ref', replacedCount: 2 },
              ...(restricted ? [] : [{ ...view(3, '隐私参考'), source: 'db', replacedCount: 1 }]),
            ],
            sourcesUnavailable: restricted,
          } });
        }
        return route.fulfill({ json: {} });
      });

      const page = await context.newPage();
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(base + pagePath);
      const picker = page.locator('.rescue-pick-grid');
      await picker.getByRole('button', { name: '#1' }).click();
      await picker.getByRole('button', { name: '#2' }).click();
      await picker.getByRole('button', { name: '#4' }).click();
      await page.getByRole('button', { name: '开始修复（基底 + 2 张参考）' }).click();
      await page.waitForURL('**' + pagePath + '?resultPhotoId=31');
      await page.getByText('暂时无法查看这个合成结果。', { exact: true }).waitFor();
      await page.getByRole('button', { name: '重试', exact: true }).click();
      const sources = page.getByRole('region', { name: '生成来源' });
      await sources.waitFor();
      assert.deepEqual(starts, [{ basePhotoId: 1, referencePhotoIds: [2, 4] }]);
      assert.deepEqual(await sources.getByRole('listitem').allTextContents(), [
        '基底 · 基底测试原图 #1 · 查看原图',
        '已用参考（替换 2 张人脸） · 手选参考 #2 · 查看原图',
        '人脸库参考（替换 1 张人脸） · 隐私参考 #3 · 查看原图',
      ]);
      const popupPromise = context.waitForEvent('page');
      await sources.getByRole('link', { name: '查看原图 #3', exact: true }).click();
      const popup = await popupPromise;
      await popup.waitForURL(base + imageUrl(3) + '?original=1');
      await popup.close();
      await page.getByRole('button', { name: '查看原图', exact: true }).click();
      await page.getByRole('img', { name: '合成结果原图' }).waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('img', { name: '合成结果原图' }).waitFor({ state: 'detached' });

      restricted = true;
      await page.reload();
      await sources.getByText('部分来源暂不可查看。').waitFor();
      assert.equal(await sources.getByRole('link', { name: '查看原图 #3', exact: true }).count(), 0);
      assert.doesNotMatch(await sources.innerText(), /隐私参考/);
      assert.equal(await page.getByRole('button', { name: /开始修复/ }).count(), 0);
      assert.equal(starts.length, 1);

      editor = false;
      const readsBefore = resultReads;
      await page.reload();
      await page.getByText('当前账号无权查看合影救场结果').waitFor();
      assert.equal(await sources.count(), 0);
      assert.equal(resultReads, readsBefore);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
});
