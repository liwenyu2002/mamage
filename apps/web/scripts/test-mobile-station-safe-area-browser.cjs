const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { openOfflineWeb } = require('./fixtures/offline-web.cjs');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const width = 320;
const height = 640;
const insets = { top: 47, right: 44, bottom: 34, left: 0 };
const dockKey = 'mamage-transfer-dock:v1';

async function assertReachable(option) {
  await option.scrollIntoViewIfNeeded();
  assert.equal(await option.evaluate(button => {
    const rect = button.getBoundingClientRect();
    const { offsetLeft, offsetTop, width, height } = visualViewport;
    return rect.left >= offsetLeft && rect.right <= offsetLeft + width &&
      rect.top >= offsetTop && rect.bottom <= offsetTop + height &&
      button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  }), true, 'The last expiry option is within the visible viewport and receives input');
}

async function mobileFixture(t, permissions = []) {
  assert.ok(process.env.NAV_DIST, 'Point NAV_DIST to a standalone fixture build');
  const { browser, base, close } = await openOfflineWeb(chromium, process.env.NAV_DIST);
  t.after(close);
  const context = await browser.newContext({
    viewport: { width, height }, hasTouch: true, isMobile: true, deviceScaleFactor: 3,
    reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  await context.addInitScript(() => localStorage.setItem('mamage_jwt_token', 'offline-mobile-station'));
  await context.route('**/api/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== base || request.method() !== 'GET') return route.abort();
    const fixtures = {
      '/api/users/me': { id: 7, name: '本地试验员', organization_id: 1, activeUnitId: 1,
        permissions: ['projects.view', 'photos.view', ...permissions] },
      '/api/workspaces': { enabled: true, activeUnitId: 1, units: [{ id: 1, name: '试验小组', role: 'manager' }] },
      '/api/album-desktop': { albums: [], groups: [], sharedAlbums: [], sharedFolders: [],
        preferences: { pins: [], colors: {} }, scope: { userId: 7, organizationId: 1, unitId: 1 } },
    };
    return route.fulfill({ json: fixtures[url.pathname] || {} });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets });
  return { page, base, cdp };
}

test('工作台窄屏中转站在明暗主题下均清晰，触控操作和预览避开安全区', async t => {
  const { page, base } = await mobileFixture(t, ['ai.generate']);
  const station = page.locator('.media-studio-station-slot .station-trigger');
  const inside = box => box.x >= insets.left && box.x + box.width <= width - insets.right &&
    box.y >= insets.top && box.y + box.height <= height - insets.bottom;
  for (const dark of [false, true]) {
    if (dark) await page.evaluate(() => localStorage.setItem('mamage-viewer-appearance', JSON.stringify({ dark: true })));
    await page.goto(base + '/function/brief');
    await station.waitFor();
    assert.ok(inside(await station.boundingBox()));
    assert.equal(await page.locator('html').getAttribute('data-glass-theme'), dark ? 'dark' : 'light');
    const contrast = await station.evaluate(button => {
      // Check the CSS colours used both for fallback and to paint the tinted glass.
      const sample = button.cloneNode(false);
      sample.removeAttribute('data-glass-ready');
      sample.style.position = 'absolute';
      button.after(sample);
      const { color, backgroundColor } = getComputedStyle(sample);
      sample.remove();
      if (![color, backgroundColor].every(value => value.startsWith('rgb('))) return 0;
      const luminance = rgb => rgb.match(/\d+/g).map(n => n / 255)
        .map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
        .reduce((sum, n, i) => sum + n * [.2126, .7152, .0722][i], 0);
      const [a, b] = [color, backgroundColor].map(luminance).sort((x, y) => x - y);
      return (b + .05) / (a + .05);
    });
    assert.ok(contrast >= 4.5, `station contrast ${contrast}`);
    await station.tap();
    const actions = page.locator('.station-fan[data-open="true"]');
    const preview = actions.getByRole('button', { name: '预览' });
    await preview.waitFor();
    const boxes = await actions.getByRole('button').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()));
    assert.equal(boxes.length, 6);
    assert.ok(boxes.every(inside));
    await preview.tap();
    assert.ok(inside(await page.locator('.station-panel').boundingBox()));
  }
});

test('移动顶栏和中转站避开安全区，捏合放大后仍能选择分享期限', { timeout: 35000 }, async t => {
  const { page, base, cdp } = await mobileFixture(t);
  await page.goto(base);
  const launcher = page.getByRole('button', { name: '中转站菜单', exact: true });
  await launcher.waitFor();
  await page.waitForFunction(expected => {
    const probe = document.createElement('i');
    probe.style.paddingTop = 'env(safe-area-inset-top)';
    document.body.append(probe);
    const actual = parseFloat(getComputedStyle(probe).paddingTop);
    probe.remove();
    return actual === expected;
  }, insets.top);
  const header = await page.locator('.mamage-topbar').boundingBox();
  assert.ok(header.y >= insets.top && header.x + header.width <= width - insets.right);

  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }],
  });
  const start = await launcher.boundingBox();
  const x = start.x + start.width / 2, y = start.y + start.height / 2;
  await touch('touchStart', x, y);
  await touch('touchMove', x, y + 15);
  await touch('touchMove', x, height - insets.bottom - 1);
  await touch('touchEnd');
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key))?.y === 1, dockKey);
  const edge = await launcher.boundingBox();
  assert.ok(edge.y + edge.height <= height - insets.bottom && edge.x + edge.width <= width - insets.right);
  assert.equal(await launcher.getAttribute('aria-expanded'), 'false');

  await page.evaluate(key => localStorage.removeItem(key), dockKey);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, right: 0, bottom: 0, left: 0 } });
  await page.reload();
  await launcher.waitFor();
  await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
  await page.waitForFunction(() => {
    const dock = document.querySelector('.station-trigger')?.getBoundingClientRect();
    return visualViewport.scale === 2 && dock && dock.right <= visualViewport.width;
  });
  const fan = page.locator('.station-fan[data-open="true"]');
  const options = page.locator('.transfer-expiry-option');
  await launcher.press('Enter');
  await fan.getByRole('button', { name: '分享', exact: true }).press('Enter');
  await options.last().waitFor();
  const boxes = await options.evaluateAll(buttons => buttons.map(button => {
    const range = document.createRange();
    range.selectNodeContents(button);
    const { x, width, height } = button.getBoundingClientRect();
    const text = range.getBoundingClientRect();
    return { x, width, height, textFits: range.getClientRects().length === 1 && text.x >= x && text.right <= x + width };
  }));
  assert.equal(boxes.length, 8);
  assert.equal(new Set(boxes.map(box => box.x)).size, 2);
  assert.ok(boxes.every(box => box.width >= 44 && box.height >= 44 && box.textFits), JSON.stringify(boxes));
  await assertReachable(options.last());

  await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.locator('.mamage-nav-search-input').focus();
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => 210 });
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await page.waitForFunction(() => document.querySelector('.station-trigger').getBoundingClientRect().bottom <= visualViewport.height);
  await launcher.press('Enter');
  await fan.getByRole('button', { name: '分享', exact: true }).press('Enter');
  await assertReachable(options.last());
  console.log(JSON.stringify({ safeInsets: insets, headerY: header.y, dockRight: edge.x + edge.width,
    dockBottom: edge.y + edge.height, pinchTarget: [boxes[0].width, boxes[0].height] }));
});
