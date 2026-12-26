const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');
const { createTonePreview } = require('./serve-photo-tone.cjs');

async function openFixture(t) {
  const distDirectory = process.env.MAMAGE_TONE_QA_DIST;
  assert.ok(distDirectory, '使用临时构建 MAMAGE_TONE_QA_DIST');
  const sourceBuffer = await sharp({ create: { width: 2000, height: 1400, channels: 3, background: '#769394' } }).png().toBuffer();
  const fixture = await createTonePreview({ distDirectory, sourceBuffer });
  const browser = await chromium.launch();
  await new Promise(resolve => fixture.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await browser.close(); fixture.server.closeAllConnections(); await new Promise(resolve => fixture.server.close(resolve)); });
  const origin = `http://127.0.0.1:${fixture.server.address().port}`;
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  page.setDefaultTimeout(4500);
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const viewer = page.getByRole('dialog', { name: '媒体查看器' });
  return { fixture, origin, page, viewer };
}

test('调色同时读取详情和像素，详情确认前不显示编辑器，历史返回保留最新照片信息', async t => {
  const { fixture, origin, page, viewer } = await openFixture(t);
  fixture.photos[0].description = '相册列表旧描述';
  fixture.photos[0].tags = ['列表旧标签'];
  await page.goto(`${origin}/?projectId=9001&photoId=11`);
  await viewer.waitFor();
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const workingReads = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (pathname.endsWith('/pixel-source')) workingReads.push(pathname);
  });
  await page.route(/\/api\/photos\/11$/, async route => {
    const response = await route.fetch();
    const row = await response.json();
    await gate.promise;
    await route.fulfill({ response, json: { ...row, description: '照片详情新描述', tags: ['详情新标签'] } });
  });
  const pixelRequest = page.waitForRequest(/\/api\/photos\/11\/pixel-source\?/, { timeout: 2500 });
  await viewer.getByRole('button', { name: '调色', exact: true }).click();
  await pixelRequest;
  const panel = viewer.getByRole('region', { name: '照片调色' });
  assert.equal(await panel.count(), 0);
  gate.resolve();
  await viewer.locator('canvas[data-tone-duration]').waitFor();
  await panel.getByRole('button', { name: '关闭调色' }).click();
  await viewer.getByRole('button', { name: '调色', exact: true }).click();
  await viewer.locator('canvas[data-tone-duration]').waitFor();
  assert.equal(fixture.stats.sourceRequests, 1);
  await viewer.getByRole('button', { name: '下一张' }).click();
  await viewer.getByText('旧版调色回归原图', { exact: true }).waitFor();
  await panel.waitFor({ state: 'detached' });
  assert.deepEqual(workingReads, ['/api/photos/11/pixel-source']);
  await viewer.getByRole('button', { name: '上一张' }).click();
  await page.goBack();
  await viewer.waitFor({ state: 'detached' });
  await page.goForward();
  await viewer.waitFor();
  if (await viewer.getByRole('button', { name: '显示信息' }).count()) await viewer.getByRole('button', { name: '显示信息' }).click();
  assert.equal(new URL(page.url()).searchParams.get('photoId'), '11');
  assert.equal(await viewer.locator('#viewer-description').inputValue(), '照片详情新描述');
  await viewer.getByText('详情新标签', { exact: true }).waitFor();
});

async function readRgb(image) {
  return image.evaluate(async img => {
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d');
    context.drawImage(img, 0, 0, 1, 1);
    return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
  });
}

test('延迟大预览期间显示同一照片已调色缩略图，历史返回仍显示精确像素', async t => {
  const { fixture, origin, page, viewer } = await openFixture(t);
  fixture.photos[1].adjustments = { version: 3, exposure: 0.65 };
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  let largeReads = 0;
  await page.route(/\/api\/photos\/12\/rendered$/, async route => {
    if (route.request().postDataJSON().maxSize === 1600) {
      largeReads++;
      await gate.promise;
    }
    return route.continue().catch(() => {});
  });
  await page.goto(`${origin}/?projectId=9001`);
  const card = page.locator('[data-photo-id="12"]');
  const thumbnail = card.locator('img.viewer-adjusted-render');
  const expected = await readRgb(thumbnail);
  assert.deepEqual(expected, [143, 179, 179]);
  const pending = page.waitForRequest(request => request.url().endsWith('/12/rendered') && request.postDataJSON().maxSize === 1600);
  await card.getByRole('button', { name: /打开照片/ }).click();
  const adjusted = viewer.locator('.viewer-slide img.viewer-adjusted-render');
  assert.deepEqual(await readRgb(adjusted), expected);
  assert.equal(await viewer.locator('.viewer-slide img:not(.viewer-adjusted-render):visible').count(), 0);
  const firstRead = await pending;
  const aborted = page.waitForEvent('requestfailed', request => request === firstRead);
  await page.goBack();
  await viewer.waitFor({ state: 'detached' });
  assert.match((await aborted).failure().errorText, /abort/i);
  await page.goForward();
  assert.deepEqual(await readRgb(adjusted), expected);
  gate.resolve();
  await page.waitForFunction(() => document.querySelector('.viewer-slide img.viewer-adjusted-render')?.naturalWidth > 720);
  assert.deepEqual(await readRgb(adjusted), expected);
  await page.goBack();
  await viewer.waitFor({ state: 'detached' });
  await page.goForward();
  assert.deepEqual(await readRgb(adjusted), expected);
  assert.equal(largeReads, 2, '被取消的大图不入缓存，完成后的大图可供历史返回复用');
});

test('详情拒绝会取消预取，成功保存后重开按新修订读取像素', async t => {
  const { fixture, origin, page, viewer } = await openFixture(t);
  await page.goto(`${origin}/?projectId=9001&photoId=11`);
  await viewer.waitFor();
  const workingStarted = Promise.withResolvers();
  const releaseWorking = Promise.withResolvers();
  t.after(() => releaseWorking.resolve());
  let firstWorking = true;
  let deny = true;
  await page.route(/\/api\/photos\/11\/pixel-source\?/, async route => {
    if (firstWorking) {
      firstWorking = false;
      workingStarted.resolve();
      await releaseWorking.promise;
    }
    await route.continue().catch(() => {});
  });
  await page.route(/\/api\/photos\/11$/, async route => {
    if (route.request().method() !== 'GET' || !deny) return route.continue();
    deny = false;
    await workingStarted.promise;
    return route.fulfill({ status: 403, json: { message: '夹具拒绝读取编辑信息' } });
  });
  const aborted = page.waitForEvent('requestfailed', request => request.url().includes('/11/pixel-source?'));
  const button = viewer.getByRole('button', { name: '调色', exact: true });
  await button.click();
  assert.match((await aborted).failure().errorText, /abort/i);
  releaseWorking.resolve();
  const panel = viewer.getByRole('region', { name: '照片调色' });
  assert.equal(await panel.count(), 0);
  await button.click();
  await viewer.locator('canvas[data-tone-duration]').waitFor();
  await panel.getByRole('spinbutton', { name: '曝光数值' }).fill('0.65');
  await panel.getByRole('button', { name: '保存', exact: true }).click();
  await panel.getByText('已保存', { exact: true }).waitFor();
  assert.equal(fixture.stats.saves, 1);
  assert.equal(fixture.photos[0].adjustments.exposure, 0.65);
  await panel.getByRole('button', { name: '关闭调色' }).click();
  const baked = fixture.photos[0].adjustments.baked;
  const expected = await sharp(fixture.objects.get(baked.thumbUrl)).resize(1, 1).raw().toBuffer();
  const savedPreview = viewer.locator('.viewer-slide img.viewer-carousel-img');
  assert.equal(new URL(await savedPreview.getAttribute('src'), origin).searchParams.get('edit'), baked.revision);
  assert.deepEqual(await readRgb(savedPreview), [...expected]);
  const beforeReopen = fixture.stats.sourceRequests;
  await button.click();
  await viewer.locator('canvas[data-tone-duration]').waitFor();
  assert.equal(fixture.stats.sourceRequests, beforeReopen + 1);
  assert.equal(await panel.getByRole('spinbutton', { name: '曝光数值' }).inputValue(), '0.65');
});

test('大预览被撤权时移除已经显示的调色缩略图', async t => {
  const { fixture, origin, page, viewer } = await openFixture(t);
  fixture.photos[1].adjustments = { version: 3, exposure: 0.65 };
  const denyRender = Promise.withResolvers();
  t.after(() => denyRender.resolve());
  await page.route(/\/api\/photos\/12\/rendered$/, async route => {
    if (route.request().postDataJSON().maxSize !== 1600) return route.continue();
    await denyRender.promise;
    return route.fulfill({ status: 403, json: { message: '夹具撤权' } });
  });
  await page.goto(`${origin}/?projectId=9001`);
  const card = page.locator('[data-photo-id="12"]');
  assert.deepEqual(await readRgb(card.locator('img.viewer-adjusted-render')), [143, 179, 179]);
  await card.getByRole('button', { name: /打开照片/ }).click();
  assert.deepEqual(await readRgb(viewer.locator('.viewer-slide img.viewer-adjusted-render')), [143, 179, 179]);
  denyRender.resolve();
  await viewer.getByText('无法访问调色照片').waitFor();
  assert.equal(await viewer.locator('.viewer-slide img:visible').count(), 0);
});
