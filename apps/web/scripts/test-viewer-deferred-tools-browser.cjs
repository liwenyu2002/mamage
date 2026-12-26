const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const { createTonePreview } = require('./serve-photo-tone.cjs');

test('首图和已调色缩略图独立渲染，按需工具失败后可重试且保留草稿', async t => {
  const distDirectory = process.env.MAMAGE_TONE_QA_DIST;
  assert.ok(distDirectory, '必须指定隔离构建目录 MAMAGE_TONE_QA_DIST');
  const sourceBuffer = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#758c90' } }).png().toBuffer();
  const fixture = await createTonePreview({ distDirectory, sourceBuffer });
  fixture.photos[1].adjustments = { version: 3, exposure: 0.6 };
  await new Promise(resolve => fixture.server.listen(0, '127.0.0.1', resolve));
  t.after(() => { fixture.server.closeAllConnections(); return new Promise(resolve => fixture.server.close(resolve)); });
  const origin = `http://127.0.0.1:${fixture.server.address().port}`;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(7500);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const tools = new Map(['activity-assets', 'tone-controls', 'crop'].map(tool => [tool, {
    requests: 0, release: Promise.withResolvers(),
  }]));
  t.after(() => { for (const { release } of tools.values()) release.resolve(); });
  let activityReads = 0;
  await page.context().route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const chunk = url.pathname.match(/^\/bundle\.viewer-(activity-assets|tone-controls|crop)\.[^.]+\.js$/)?.[1];
    if (chunk) {
      const state = tools.get(chunk);
      if (++state.requests === 1) {
        await state.release.promise;
        return route.fulfill({ status: 503, body: 'isolated failure' });
      }
    }
    if (url.pathname === '/api/activity-assets/albums/9001') {
      activityReads++;
      return route.fulfill({ json: { events: [], canEdit: false } });
    }
    if (url.pathname === '/api/users/me') {
      const response = await route.fetch();
      const user = await response.json();
      return route.fulfill({ response, json: { ...user, permissions: [...user.permissions, 'ai.generate'] } });
    }
    return route.continue();
  });

  await page.goto(`${origin}/?projectId=9001`);
  await page.locator('[data-photo-id="11"] img.is-ready').waitFor();
  await page.locator('[data-photo-id="12"] .viewer-adjusted-render').waitFor();
  const initialRenders = fixture.stats.renders;
  assert.ok(initialRenders > 0);
  assert.deepEqual([...tools.values()].map(tool => tool.requests), [0, 0, 0]);

  await page.getByRole('button', { name: '打开功能', exact: true }).click();
  await page.getByRole('button', { name: '活动资料', exact: true }).click();
  const activity = page.getByRole('dialog', { name: '活动资料', exact: true });
  await activity.getByText('正在加载活动资料…').waitFor();
  assert.equal(activityReads, 0);
  tools.get('activity-assets').release.resolve();
  await activity.getByRole('button', { name: '重试加载活动资料' }).click();
  await activity.getByText('本册还没有关联场次').waitFor();
  assert.equal(activityReads, 1);
  await page.keyboard.press('Escape');
  await activity.waitFor({ state: 'hidden' });

  await page.locator('[data-photo-id="11"] .detail-photo-open').click();
  const dialog = page.getByRole('dialog', { name: '媒体查看器' });
  await dialog.locator('img.viewer-carousel-img').waitFor();
  assert.equal(fixture.stats.sourceRequests, 0, '普通查看器无需加载调色工作像素');
  assert.equal(tools.get('tone-controls').requests, 0);
  await dialog.getByRole('button', { name: '调色', exact: true }).click();
  await dialog.getByText('正在加载照片编辑工具…').waitFor();
  await dialog.locator('img.viewer-carousel-img').waitFor();
  tools.get('tone-controls').release.resolve();
  await dialog.getByRole('button', { name: '重试加载编辑工具' }).click();
  const panel = dialog.getByRole('region', { name: '照片调色' });
  const exposure = panel.getByRole('spinbutton', { name: '曝光数值' });
  await exposure.fill('0.7');
  await exposure.blur();
  assert.equal(tools.get('crop').requests, 0);
  await panel.getByRole('tab', { name: '裁切与旋转' }).click();
  await dialog.getByText('正在加载裁切工具…').waitFor();
  tools.get('crop').release.resolve();
  await dialog.getByRole('button', { name: '重试加载裁切工具' }).click();
  await dialog.locator('.ReactCrop__crop-selection').waitFor();
  await panel.getByRole('button', { name: '1:1', exact: true }).click();
  await panel.getByRole('tab', { name: '调色', exact: true }).click();
  assert.equal(await exposure.inputValue(), '0.7');
  await dialog.getByRole('button', { name: '显示信息' }).click();
  await panel.waitFor({ state: 'detached' });
  const discardPrompt = page.waitForEvent('dialog', { timeout: 7500 });
  page.once('dialog', prompt => prompt.dismiss());
  await page.keyboard.press('ArrowRight');
  assert.match((await discardPrompt).message(), /尚未保存/);
  assert.equal(new URL(page.url()).searchParams.get('photoId'), '11');
  await dialog.getByRole('button', { name: '调色', exact: true }).click();
  assert.equal(await exposure.inputValue(), '0.7');
  assert.equal(await panel.getByRole('button', { name: '撤销调色' }).isEnabled(), true);
  assert.deepEqual([...tools.values()].map(tool => tool.requests), [2, 2, 2]);
  assert.deepEqual(errors, []);
});
