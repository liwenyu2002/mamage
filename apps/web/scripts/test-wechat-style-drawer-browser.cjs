const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { openOfflineWeb } = require('./fixtures/offline-web.cjs');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const article = 'https://mp.weixin.qq.com/s/isolated-style-fixture';
const button = (root, name) => root.getByRole('button', { name, exact: true });

test('窄屏样式抽屉保留键盘焦点，软键盘打开时仍可复现和退出', { timeout: 35000 }, async t => {
  assert.ok(process.env.NAV_DIST, 'Use a standalone NAV_DIST fixture build');
  const { browser, base, close } = await openOfflineWeb(chromium, process.env.NAV_DIST);
  t.after(close);
  const context = await browser.newContext({
    viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true,
    reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  await context.addInitScript(() => localStorage.setItem('mamage_jwt_token', 'offline-style-drawer'));
  const imports = [];
  await context.route('**/api/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== base) return route.abort();
    if (url.pathname === '/api/wechat-style/import-article' && request.method() === 'POST') {
      imports.push(request.postDataJSON());
      return route.fulfill({ json: { title: '离线推文', blocks: ['<p>离线导入正文</p>'], imageCount: 0 } });
    }
    if (request.method() !== 'GET') return route.abort();
    const fixtures = {
      '/api/users/me': { id: 7, name: '本地试验员', organization_id: 1, activeUnitId: 1,
        permissions: ['projects.view', 'photos.view', 'ai.generate'] },
      '/api/workspaces': { enabled: true, activeUnitId: 1, units: [{ id: 1, name: '试验小组', role: 'manager' }] },
      '/api/wechat-style/blocks': [],
      '/api/wechat-compositions': [],
      '/api/ai/news/capabilities': { generationAvailable: false, channels: [] },
    };
    return route.fulfill({ json: fixtures[url.pathname] || {} });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  await page.goto(base + '/function/wechat-composer');
  await button(page, '新建推文').tap();
  await button(page, '自定义编辑台').tap();

  const toggle = button(page, '样式');
  await toggle.press('Enter');
  const drawer = page.locator('.wxc-side-lib.is-open');
  const dismiss = button(drawer, '关闭样式面板');
  await dismiss.waitFor();
  assert.equal(await dismiss.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Shift+Tab');
  assert.ok(await drawer.evaluate(el => el.contains(document.activeElement)), 'Reverse tab stays in the drawer');
  assert.equal(await dismiss.evaluate(el => el === document.activeElement), false);
  await page.keyboard.press('Tab');
  assert.equal(await dismiss.evaluate(el => el === document.activeElement), true, 'Forward tab wraps back to close');
  const digest = button(page, '添加摘要');
  await digest.focus();
  assert.equal(await dismiss.evaluate(el => el === document.activeElement), true, 'Background controls cannot take focus');
  assert.equal(await digest.getAttribute('aria-expanded'), 'false');
  assert.equal(await drawer.getAttribute('aria-modal'), 'true');

  const tabs = await drawer.getByRole('tab').evaluateAll(items => items.map(item => item.getBoundingClientRect().right));
  const closeBox = await dismiss.boundingBox();
  assert.ok(closeBox.width >= 44 && closeBox.height >= 44 && tabs.every(right => right <= closeBox.x));

  const input = drawer.getByPlaceholder('粘贴公众号推文链接…');
  await input.fill(article);
  assert.equal(await input.evaluate(el => getComputedStyle(el).fontSize), '16px');
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => 240 });
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await page.waitForFunction(() => document.querySelector('.wxc-side-lib.is-open')?.getBoundingClientRect().bottom <= visualViewport.height);
  assert.equal(await input.evaluate(el => el === document.activeElement), true);
  const reproduce = button(drawer, '全文复现');
  await reproduce.scrollIntoViewIfNeeded();
  const hit = await reproduce.evaluate(el => {
    const { x, y, width, height, bottom } = el.getBoundingClientRect();
    return { y, bottom, height, reachable: bottom <= visualViewport.height &&
      el.contains(document.elementFromPoint(x + width / 2, y + height / 2)) };
  });
  assert.ok(hit.reachable && hit.height >= 44, JSON.stringify(hit));
  await reproduce.tap();
  const preview = page.getByRole('dialog', { name: '推文导入预览' });
  await preview.waitFor();
  assert.deepEqual(imports, [{ url: article }]);
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('.wxc-side-lib.is-open')?.contains(document.activeElement));
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  assert.equal(await toggle.evaluate(el => el === document.activeElement), true);
  console.log(JSON.stringify({ visibleHeight: 240, closeTarget: [closeBox.width, closeBox.height], reproduce: hit }));

  await t.test('从样式抽屉套用活动回顾模板，一次撤销恢复手写标题和摘要，重做恢复模板', async () => {
    await page.evaluate(() => {
      delete visualViewport.height;
      visualViewport.dispatchEvent(new Event('resize'));
    });
    const title = page.locator('#wxc-title-input');
    const summary = page.locator('#wxc-digest-input');
    const fields = () => Promise.all([title.inputValue(), summary.inputValue()]);
    const original = ['校园读书节闭幕', '师生共读，分享本学期书单。'];
    const applied = ['{{活动名称}}，圆满落幕', '{{一句话总结}}'];
    const body = '读书节闭幕式在校图书馆举行。';
    await page.locator('.cve-para').fill(body);
    await title.fill(original[0]);
    await digest.tap();
    await summary.fill(original[1]);
    await toggle.tap();
    await drawer.getByRole('tab', { name: '模板', exact: true }).tap();
    const card = drawer.locator('.tpl-card').filter({ hasText: '活动回顾（图集型）' });
    const confirmation = page.waitForEvent('dialog').then(async dialog => {
      await dialog.accept();
      return dialog.message();
    });
    await button(card, '使用（替换画布）').tap();
    assert.match(await confirmation, /替换整个画布/);
    await dismiss.tap();
    await drawer.waitFor({ state: 'hidden' });
    const opening = page.locator('.cve-para').filter({ hasText: '开场导语' });
    await opening.waitFor();
    assert.deepEqual(await fields(), applied);
    await button(page, '撤销').tap();
    assert.deepEqual(await page.locator('.cve-para').allTextContents(), [body]);
    assert.deepEqual(await fields(), original);
    await button(page, '重做').tap();
    await opening.waitFor();
    assert.deepEqual(await fields(), applied);
  });
});
