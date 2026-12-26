const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const requireServer = createRequire(path.resolve(root, '../server/package.json'));
const { chromium } = requireServer('playwright');
const sharp = requireServer('sharp');
const origin = 'http://wechat-editor.fixture';
const percentile = (values, fraction) => Number(values.slice().sort((a, b) => a - b)
  .at(Math.ceil(values.length * fraction) - 1).toFixed(2));

const baseline = process.argv.find(arg => arg.startsWith('--baseline='))?.slice('--baseline='.length);

async function bundle() {
  const original = new Map(baseline ? ['src/wechat/CanvasEditor.jsx', 'src/WechatLayoutPanel.jsx'].map(file => [
    path.join(root, file),
    execFileSync('git', ['show', baseline + ':apps/web/' + file], { cwd: root, encoding: 'utf8' }),
  ]) : []);
  const { build } = await import('vite');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'count-block-renders',
      load(id) { return original.get(id); },
      transform(source, id) {
        if (!id.endsWith('/wechat/CanvasEditor.jsx')) return;
        return source.replace(/(function BlockWrapper\(\{[\s\S]*?\}\) \{)/, '$1\n  window.blockRenders++;');
      },
    }],
    build: { write: false, cssCodeSplit: false, rolldownOptions: {
      input: path.join(root, 'scripts/fixtures/wechat-long-editor.jsx'),
    } },
  });
  const styles = output.filter(file => file.fileName.endsWith('.css'))
    .map(file => '<link rel="stylesheet" href="/' + file.fileName + '">').join('');
  const js = output.find(file => file.isEntry).fileName;
  return {
    html: '<!doctype html><meta charset="utf-8">' + styles + '<div id="root"></div><script type="module" src="/' + js + '"></script>',
    files: new Map(output.map(file => ['/' + file.fileName, file])),
  };
}

async function countPaints(cdp, action) {
  let paints = 0;
  const collect = ({ value }) => { paints += value.filter(event => event.name === 'Paint').length; };
  cdp.on('Tracing.dataCollected', collect);
  await cdp.send('Tracing.start', { categories: 'devtools.timeline' });
  try {
    await action();
  } finally {
    const complete = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve));
    await cdp.send('Tracing.end');
    await complete;
    cdp.off('Tracing.dataCollected', collect);
  }
  return paints;
}

async function checkCanvasBoundaries(page, requests) {
  await page.goto(origin);
  const block = uid => page.locator(`[data-cve-uid="${uid}"]`);
  const gallery = page.locator('.cve-observed-original');
  const details = page.locator('.cve-observed-images');
  const slot = index => gallery.locator(`[data-gallery-slot="${index}"]`);
  const lastAction = () => page.evaluate(() => window.lastAction);
  await slot(1).waitFor();
  await page.evaluate(() => window.fixture.setCallbackVersion('updated'));
  await slot(1).click();
  assert.deepEqual(await lastAction(), { action: 'pick', uid: 'block-13', index: undefined, callbackVersion: 'updated' });

  await page.evaluate(() => window.fixture.patch('block-13', { src: '/fixture-image/gallery-replacement.png' }));
  await page.waitForFunction(() => document.querySelector('.cve-observed-original [data-gallery-slot="1"]')
    ?.getAttribute('href') === '/fixture-image/gallery-replacement.png');
  assert.equal(await slot(0).getAttribute('href'), '/fixture-image/12.png');
  await details.locator('summary').click();
  await block('block-13').locator('img').click();
  await block('block-13').getByRole('button', { name: '上移', exact: true }).click();
  assert.equal(await slot(0).getAttribute('href'), '/fixture-image/gallery-replacement.png');
  await slot(0).click();
  assert.equal((await lastAction()).uid, 'block-13');
  if (!await details.evaluate(element => element.open)) await details.locator('summary').click();
  await block('block-13').locator('img').click();
  await block('block-13').getByRole('button', { name: '1:1', exact: true }).click();
  await block('block-13').getByRole('button', { name: '编辑', exact: true }).click();
  assert.deepEqual(await lastAction(), { action: 'edit', uid: 'block-13', index: undefined, callbackVersion: 'updated' });
  assert.deepEqual(await page.evaluate(() => window.fixture.read().slice(12, 14).map(item => [item.uid, item.imgStyle.aspect])),
    [['block-13', '1:1'], ['block-12', '4:3']]);
  await block('block-13').getByRole('button', { name: '删除', exact: true }).click();
  await block('block-13').waitFor({ state: 'detached' });
  assert.equal(await slot(1).count(), 0);
  await slot(0).click();
  assert.equal((await lastAction()).uid, 'block-12');
  await page.evaluate(() => { window.lastAction = null; });
  await gallery.click({ position: { x: 1, y: 1 } });
  assert.equal(await lastAction(), null);

  const photo = block('block-6');
  await page.evaluate(() => window.fixture.patch('block-6', { blockId: 'builtin-imageCard-round-shadow' }));
  const caption = photo.locator('[data-cve-slot="caption"]');
  await caption.focus();
  await page.evaluate(() => {
    window.fixture.patch('block-6', { src: '/fixture-image/refreshed-photo.png' });
    window.fixture.setAccent('#abcdef');
  });
  assert.equal(await caption.evaluate(element => element === document.activeElement), true);
  await block('block-5').locator('.cve-para').click();
  await photo.locator('img[src="/fixture-image/refreshed-photo.png"]').waitFor();
  assert.equal(await caption.textContent(), 'Photo 6');
  assert.equal(await photo.locator('img').evaluate(img => img.parentElement.style.backgroundColor), 'rgb(171, 205, 239)');
  assert.ok(requests.includes('/fixture-image/refreshed-photo.png'));
  await caption.fill('正在编辑的图注');
  await page.evaluate(() => window.fixture.patch('block-6', { src: '/fixture-image/refreshed-again.png' }));
  await block('block-5').locator('.cve-para').click();
  await photo.locator('img[src="/fixture-image/refreshed-again.png"]').waitFor();
  assert.equal(await caption.textContent(), '正在编辑的图注');

  // Pointer drag uses the current order after the gallery swap and deletion.
  await block('block-4').locator('.cve-para').click();
  const handle = block('block-4').locator('.cve-drag-handle');
  await handle.hover();
  const start = await handle.boundingBox();
  const end = await block('block-2').boundingBox();
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + end.width / 2, end.y + 5, { steps: 8 });
  await page.mouse.up();
  assert.deepEqual(await page.evaluate(() => window.fixture.read().slice(0, 5).map(item => item.uid)),
    ['block-0', 'block-1', 'block-4', 'block-2', 'block-3']);

  await handle.hover();
  const movedHandle = await handle.boundingBox();
  await page.mouse.move(movedHandle.x + movedHandle.width / 2, movedHandle.y + movedHandle.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + end.width / 2, end.y + 25, { steps: 8 });
  await page.locator('.wxc-drag-ghost').waitFor();
  await page.evaluate(() => window.fixture.remove('block-4'));
  await handle.waitFor({ state: 'detached' });
  await page.mouse.up();
  assert.deepEqual(await page.evaluate(() => window.fixture.read().slice(0, 4).map(item => item.uid)),
    ['block-0', 'block-1', 'block-2', 'block-3']);

  const raw = block('block-18');
  const rawHost = raw.locator('.cve-raw-host');
  const selectRawPhoto = name => raw.getByAltText(name, { exact: true }).dispatchEvent('click');
  await raw.getByText('导入图片', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Test');
  assert.match(await rawHost.textContent(), /导入图片 Test/);
  assert.equal(await rawHost.evaluate(element => element.contains(getSelection().anchorNode)), true);
  await selectRawPhoto('导入图');
  await raw.getByRole('button', { name: '换图', exact: true }).click();
  assert.deepEqual(await lastAction(), { action: 'pick', uid: 'block-18', index: 0, callbackVersion: 'updated' });
  await rawHost.focus();
  await selectRawPhoto('导入图');
  await page.evaluate(() => window.fixture.patch('block-18', {
    html: '<p>导入图已更新</p><img width="120" height="90" src="/fixture-image/raw-refreshed.png" alt="新导入图">',
  }));
  await raw.getByAltText('新导入图').waitFor();
  assert.equal(await raw.locator('[data-cve-img-active]').count(), 0);
  assert.equal(await raw.getByRole('button', { name: '换图', exact: true }).count(), 0);
  await selectRawPhoto('新导入图');
  await raw.getByRole('button', { name: '替代文本', exact: true }).click();
  const description = page.getByRole('dialog', { name: '图片替代文本' });
  await description.getByRole('textbox').fill('旧槽位说明');
  await page.evaluate(() => window.fixture.patch('block-18', {
    html: '<p>已换另一张</p><img width="120" height="90" src="/fixture-image/raw-next.png" alt="另一张图">',
  }));
  await description.getByRole('button', { name: '保存', exact: true }).click();
  await raw.getByAltText('另一张图').waitFor();
  assert.equal(await raw.getByAltText('旧槽位说明').count(), 0);
  await selectRawPhoto('另一张图');
  await page.evaluate(() => window.fixture.patch('block-18', { html: '<p>导入图已删除</p>' }));
  await raw.getByText('导入图已删除').waitFor();
  assert.equal(await raw.locator('[data-cve-img-active]').count(), 0);
  assert.equal(await raw.getByRole('button', { name: '换图', exact: true }).count(), 0);
  await block('block-5').locator('.cve-para').click();
  assert.equal(await raw.locator('img').count(), 0);
}

async function run() {
  const { html, files } = await bundle();
  const png = await sharp({ create: { width: 480, height: 360, channels: 3, background: '#799991' } }).png().toBuffer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, reducedMotion: 'reduce' });
    page.setDefaultTimeout(6000);
    const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) { errors.push(url.href); return route.abort(); }
      if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      const file = files.get(url.pathname);
      if (file) return route.fulfill({ contentType: file.type === 'chunk' ? 'application/javascript' : 'text/css',
        body: file.code || file.source });
      if (url.pathname.startsWith('/fixture-image/')) {
        requests.push(url.pathname);
        return route.fulfill({ contentType: 'image/png', headers: { 'Cache-Control': 'no-store' }, body: png });
      }
      if (url.pathname === '/api/wechat-style/monitor-templates') return route.fulfill({ json: {
        blocks: [{ id: 'heading', type: 'h2', name: '样稿标题样式', sourceUrl: 'https://mp.weixin.qq.com/s/observed-heading',
          htmlTemplate: '<p style="color:{{accent}}">{{content}}</p>' }],
        templates: [{ id: 'layout', name: '测试排版', styleIds: { h2: 'db-heading' } }],
      } });
      errors.push(url.pathname);
      return route.abort();
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]));
    const readCount = () => page.evaluate(() => window.blockRenders);
    const samples = [];
    for (let run = 0; run < 3; run++) {
      requests.length = 0;
      await page.goto(origin);
      const first = page.locator('[data-cve-uid="block-0"] .cve-para');
      await first.click();
      await page.waitForFunction(() => document.images[0]?.naturalWidth > 0);
      const initialRequests = requests.length;
      const far = page.locator('[data-cve-uid="block-293"] img');
      assert.equal(await far.count(), 1, 'the off-screen photo stays in the document');
      const previous = await readCount();
      assert.ok(previous >= 300, 'render instrumentation must cover the document');
      const before = await metrics();
      const paints = await countPaints(cdp, async () => {
        await page.keyboard.type('abcdefghijklmnopqrstuvwx', { delay: 30 });
        await page.waitForFunction(() => window.latencies.length === 24);
      });
      const after = await metrics();
      assert.match(await first.textContent(), /abcdefghijklmnopqrstuvwx/);
      assert.equal(await first.evaluate(element => element.contains(getSelection().anchorNode)), true);
      assert.equal(await page.locator('.cve-block--selected').getAttribute('data-cve-uid'), 'block-0');
      const sample = { blockRenders: (await readCount()) - previous,
        layouts: after.LayoutCount - before.LayoutCount, paints,
        scriptMs: Math.round((after.ScriptDuration - before.ScriptDuration) * 1000),
        inputP95Ms: percentile(await page.evaluate(() => window.latencies), .95),
        initialRequests, typingRequests: requests.length - initialRequests };
      assert.equal(sample.typingRequests, 0, 'typing should not request another photo');
      if (!baseline) {
        assert.ok(sample.blockRenders < 24 * 5, JSON.stringify(sample));
        assert.ok(initialRequests < 25, JSON.stringify(sample));
        assert.equal(await far.getAttribute('loading'), 'lazy');
        assert.equal(await page.locator('[data-cve-uid="block-286"] img').getAttribute('loading'), null);
      }
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      await far.scrollIntoViewIfNeeded();
      await page.waitForFunction(() => document.querySelector('[data-cve-uid="block-293"] img').naturalWidth > 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollHeight), height, 'loading a sized photo preserves scroll geometry');
      await far.click();
      assert.deepEqual(await page.evaluate(() => window.picked.at(-1)), ['block-293', undefined]);
      assert.equal(await page.locator('.cve-block--selected').getAttribute('data-cve-uid'), 'block-293');
      const original = page.locator('.cve-observed-original [data-gallery-slot="1"]');
      await original.click();
      assert.deepEqual(await page.evaluate(() => window.picked.at(-1)), ['block-13', undefined]);
      const details = page.locator('.cve-observed-images');
      await details.locator('summary').click();
      assert.equal(await details.evaluate(node => node.open), true);
      await details.locator('[data-cve-uid="block-12"] img').click();
      assert.deepEqual(await page.evaluate(() => window.picked.at(-1)), ['block-12', undefined]);
      await page.getByAltText('导入图').click();
      assert.equal(await page.locator('[data-cve-img-active="1"]').getAttribute('alt'), '导入图');
      sample.afterScrollRequests = requests.length;
      await first.click();
      await page.getByRole('button', { name: '下移', exact: true }).click();
      assert.equal(await first.locator('xpath=ancestor::*[@data-cve-uid]').getAttribute('data-cve-drop-start'), '1');
      assert.match(await first.textContent(), /abcdefghijklmnopqrstuvwx/);
      samples.push(sample);
    }

    if (!baseline) await checkCanvasBoundaries(page, requests);

    await page.goto(origin + '/?trial');
    if (!baseline) assert.equal(await page.getByRole('link', { name: '查看样稿原文' }).getAttribute('href'),
      'https://mp.weixin.qq.com/s/observed-heading');
    await page.getByRole('button', { name: '整篇试排', exact: true }).click();
    const preview = page.locator('.wechat-trial-article > div');
    await preview.locator('img').first().waitFor();
    const color = page.locator('input[type="color"]');
    await page.waitForFunction(() => [...document.querySelectorAll('.wechat-trial-article img')].every(img => img.naturalWidth));
    const trialRequestsBefore = requests.length;
    const trialMetrics = await color.evaluate(async input => {
      let redraws = 0;
      const observer = new MutationObserver(() => { redraws++; });
      observer.observe(document.querySelector('.wechat-trial-article > div'), { childList: true });
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      for (let index = 0; index < 6; index++) {
        setter.call(input, '#12345' + index);
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await Promise.resolve();
      }
      await new Promise(resolve => setTimeout(resolve, 400));
      observer.disconnect();
      const headingColor = [...document.querySelectorAll('.wechat-trial-article > div p')]
        .find(node => node.textContent === '测试标题').style.color;
      return { redraws, headingColor };
    });
    assert.equal(trialMetrics.headingColor, 'rgb(18, 52, 85)');
    assert.ok(trialMetrics.redraws > 0, 'the trial must render the new theme color');
    const trialRecolorRequests = requests.length - trialRequestsBefore;
    if (!baseline) {
      assert.equal(trialMetrics.redraws, 1);
      await page.getByRole('button', { name: '当前排版', exact: true }).click();
      await page.evaluate(() => window.fixture.refreshCurrent('/fixture-image/current-refreshed.png', '#897654'));
      await preview.locator('img[src="/fixture-image/current-refreshed.png"]').first().waitFor();
      assert.equal(await preview.getByText('测试标题', { exact: true }).evaluate(element => element.style.color), 'rgb(137, 118, 84)');
      await page.getByRole('button', { name: '试排效果', exact: true }).click();
      assert.equal(await preview.getByText('测试标题', { exact: true }).evaluate(element => element.style.color), 'rgb(18, 52, 85)');
      assert.equal(await preview.locator('img[src="/fixture-image/current-refreshed.png"]').count(), 0);
    }
    await color.evaluate(input => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '#123456');
      input.dispatchEvent(new Event('change', { bubbles: true }));
      queueMicrotask(() => [...document.querySelectorAll('button')]
        .find(button => button.textContent === '使用此排版').click());
    });
    await page.waitForFunction(() => document.querySelector('output').textContent === '#123456');
    if (!baseline) for (const count of [121, 300]) {
      await page.goto(origin + '/?longTrial=' + count);
      await page.getByRole('button', { name: 'AI 排版', exact: true }).click();
      await page.getByLabel('排版风格描述').fill('校园纪实');
      await page.getByText(`当前有 ${count} 个内容块。`, { exact: false }).waitFor();
      assert.ok(await page.getByRole('button', { name: 'AI 自动排版', exact: true }).isDisabled());
      await page.getByRole('button', { name: '已有模板', exact: true }).click();
      await page.getByRole('button', { name: '整篇试排', exact: true }).click();
      await page.getByRole('button', { name: '使用此排版', exact: true }).click();
      const result = await page.locator('output').textContent();
      assert.deepEqual(JSON.parse(result), { trialBlocks: count, writtenBlocks: count + 1, manualStyle: true,
        ending: ['画布末段编辑', '画布新增段落'] });
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ samples, trialRedraws: trialMetrics.redraws, trialRecolorRequests }));
  } finally { await browser.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
