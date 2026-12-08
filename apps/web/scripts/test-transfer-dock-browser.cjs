const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const base = process.env.TRANSFER_DOCK_DEV_URL || 'http://127.0.0.1:5430';
const root = '.station-launcher';
const key = 'mamage-transfer-dock:v1';

async function openFixture(browser, options, editor) {
  const page = await browser.newPage({ reducedMotion: 'reduce', ...options });
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => console.error(error));
  page.on('response', response => { if (response.status() >= 400) console.error(response.status(), response.url()); });
  await page.route('**/__transfer-dock-test', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
      <button id="outside" style="position:fixed;z-index:100;bottom:4px;left:50%">页面操作</button><div id="root"></div><div id="drop" style="display:${editor ? 'block' : 'none'};position:fixed;z-index:3000;top:80px;left:50%;width:120px;height:60px">接收素材</div>
      <script type="module">
        import Refresh from '/@react-refresh';
        Refresh.injectIntoGlobalHook(window);
        window.$RefreshReg$ = () => {};
        window.$RefreshSig$ = () => type => type;
        await import('/__transfer-dock-test.jsx');
      </script>`,
  }));
  await page.route('**/__transfer-dock-test.jsx', async route => {
    // The real candidate modules share the Vite React runtime.
    const entry = await (await fetch(base + '/src/TransferStation.jsx')).text();
    const react = entry.match(/from "([^"]*\/.vite\/deps\/react\.js[^"]*)"/)[1];
    await route.fulfill({ contentType: 'text/javascript', body: `
      import React from '${react}';
      import { createAppRoot } from '/src/createAppRoot.js';
      import '/src/global.css';
      import '/src/ui/liquidGlassKit.css';
      import UiZoomControl, {applyDocumentZoom, useUiZoom} from '/src/UiZoomControl.jsx';
      import Station from '/src/TransferStation.jsx';
      import { addMany, getAll, setStationUser } from '/src/services/transferStore.js';
      localStorage.setItem('photo-transfer-selection:7', JSON.stringify([
        {id:23, url:'/icons/icon-512.png', projectTitle:'测试相册', originalFilename:'测试照片.jpg'}
      ]));
      setStationUser(7);
      window.addStationTestPhoto = () => addMany([{ id: 24, url: '/icons/icon-192.png' }]);
      window.getStationTestIds = () => getAll().map(item => item.id);
      const target = document.getElementById('drop');
      target.addEventListener('dragover', event => event.preventDefault());
      target.addEventListener('drop', event => {
        event.preventDefault();
        target.dataset.payload = event.dataTransfer.getData('application/x-mamage-station-photos');
      });
      document.getElementById('outside').addEventListener('click', event => { event.target.dataset.clicked = 'yes'; });
      function Fixture() {
        const [zoom, setZoom] = useUiZoom();
        React.useLayoutEffect(() => { if (${editor}) applyDocumentZoom(zoom); }, [zoom]);
        return React.createElement(React.Fragment, null,
          React.createElement(Station, { enableDraftPhotoDrag: ${editor}, onCopyAlbumPhotos: () => {} }),
          ${editor} && React.createElement(UiZoomControl, { value: zoom, onChange: setZoom }));
      }
      createAppRoot().render(React.createElement(Fixture));` });
  });
  await page.goto(base + '/__transfer-dock-test');
  await page.locator('.station-trigger').waitFor();
  return page;
}

async function assertPanelFits(page, panel = page.locator('.station-panel')) {
  await panel.waitFor();
  const { x, y, width, height } = await panel.boundingBox();
  const viewport = page.viewportSize();
  assert.ok(x >= 0 && y >= 0 && x + width <= viewport.width + 1 && y + height <= viewport.height + 1,
    'Station panel stays within the viewport');
}

async function incoming(browser, viewport) {
  const page = await openFixture(browser, { viewport }, false);
  try {
    const trigger = page.locator('.station-trigger');
    const launcher = page.locator(root);
    const nativeImage = await page.evaluateHandle(() => {
      const payload = new DataTransfer();
      payload.setData('text/uri-list', location.origin + '/icons/icon-192.png');
      return payload;
    });
    await launcher.dispatchEvent('drop', { dataTransfer: nativeImage });
    assert.deepEqual(await page.evaluate(() => window.getStationTestIds()), [23]);
    assert.equal(await page.getByText('未识别到可存入中转站的照片', { exact: true }).count(), 0);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('mamage-photo-drag-start')));
    await page.locator(`${root}.is-dragging`).waitFor();
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false', 'Starting a photo drag keeps the station closed');

    const transfer = await page.evaluateHandle(() => {
      const payload = new DataTransfer();
      payload.setData('application/x-mamage-photo', JSON.stringify({ id: 25, url: '/icons/icon-192.png' }));
      return payload;
    });
    await launcher.dispatchEvent('dragover', { dataTransfer: transfer });
    await page.locator(`${root}.is-drag-over`).waitFor();
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false', 'Hovering with a photo keeps the station closed');

    await launcher.dispatchEvent('drop', { dataTransfer: transfer });
    await page.waitForFunction(() => window.getStationTestIds().includes(25));
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false', 'Dropping a photo keeps the station closed');
    assert.equal(await page.locator(`${root}:is(.is-dragging,.is-drag-over)`).count(), 0);
    await trigger.click();
    await page.getByRole(viewport.width <= 900 ? 'button' : 'menuitem', { name: '预览', exact: true }).click();
    await page.locator('.transfer-media-item').nth(1).waitFor();
  } finally {
    await page.close();
  }
}

async function mobile(browser) {
  const page = await openFixture(browser, { viewport: { width: 320, height: 360 }, hasTouch: true, isMobile: true }, false);
  try {
    const trigger = page.locator('.station-trigger');
    const launcher = page.locator(root);
    const initial = await launcher.boundingBox();
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', {
      type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }],
    });
    const x = initial.x + initial.width / 2, y = initial.y + initial.height / 2;
    await touch('touchStart', x, y);
    await touch('touchMove', x - 3, y);
    assert.equal(await launcher.getAttribute('data-position-moving'), null);
    await touch('touchMove', x - 7, y);
    await page.waitForFunction(() => document.querySelector('.station-launcher').dataset.positionMoving === 'true');
    assert.ok((await launcher.boundingBox()).x < initial.x - 5, 'Moves before release');
    await touch('touchMove', 28, 45);
    await touch('touchEnd');
    await page.waitForFunction(() => document.querySelector('.station-launcher').dataset.dockSide === 'left');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    const moved = await launcher.boundingBox();
    assert.ok(moved.x <= 16 && moved.y < initial.y);
    const saved = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
    assert.equal(saved.side, 'left');
    await page.reload();
    await launcher.waitFor();
    const restored = await launcher.boundingBox();
    assert.ok(Math.abs(restored.y - moved.y) <= 1);
    await trigger.tap();
    const fan = page.locator('.station-fan');
    for (const ball of await fan.getByRole('button').all()) {
      await assertPanelFits(page, ball);
      const box = await ball.boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44);
      assert.equal(await ball.locator('canvas').count(), 1);
      if (process.env.TRANSFER_DOCK_WEBGL) {
        await page.waitForFunction(el => el.hasAttribute('data-glass-ready'), await ball.elementHandle());
      }
    }
    await page.locator('#outside').tap();
    assert.equal(await page.locator('#outside').getAttribute('data-clicked'), 'yes');
    await fan.waitFor({ state: 'hidden' });
    await trigger.tap();
    await page.getByRole('button', { name: '预览', exact: true }).tap();
    await assertPanelFits(page);
    const search = page.getByRole('searchbox', { name: '查找相册名或文件名' });
    await search.fill('测试照片');
    assert.equal(await page.locator('.transfer-media-item').count(), 1);
    await page.getByRole('checkbox', { name: '选择第 1 项用于复制' }).uncheck();
    await page.getByRole('button', { name: '清空', exact: true }).tap();
    const confirmation = page.getByRole('dialog', { name: '清空中转站？' });
    await confirmation.getByRole('button', { name: '取消', exact: true }).tap();
    await confirmation.waitFor({ state: 'hidden' });
    assert.equal(await search.inputValue(), '测试照片');
    assert.equal(await page.locator('.transfer-media-item').count(), 1);
    await page.getByRole('button', { name: '返回', exact: true }).tap();
    await trigger.tap();
    const left = await launcher.boundingBox();
    await touch('touchStart', left.x + left.width / 2, left.y + left.height / 2);
    await touch('touchMove', 288, 326);
    await touch('touchEnd');
    await page.waitForFunction(() => document.querySelector('.station-launcher').dataset.dockSide === 'right');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    await page.setViewportSize({ width: 320, height: 240 });
    await trigger.tap();
    await page.getByRole('button', { name: '预览', exact: true }).tap();
    await assertPanelFits(page);
    assert.equal(await page.getByRole('checkbox', { name: '选择第 1 项用于复制' }).isChecked(), false);
    await page.getByRole('button', { name: '清空', exact: true }).tap();
    await confirmation.waitFor();
    await page.evaluate(() => window.addStationTestPhoto());
    await confirmation.getByRole('button', { name: '清空', exact: true }).tap();
    await confirmation.waitFor({ state: 'hidden' });
    assert.deepEqual(await page.evaluate(() => window.getStationTestIds()), [24]);
    await trigger.tap();
    const bottom = await launcher.boundingBox();
    await touch('touchStart', bottom.x + bottom.width / 2, bottom.y + bottom.height / 2);
    await touch('touchMove', 288, 120);
    await touch('touchEnd');
    await trigger.tap();
    const compact = page.locator('.station-fan.is-compact');
    await assertPanelFits(page, compact);
    assert.ok(await compact.evaluate(el => el.scrollHeight > el.clientHeight));
  } finally {
    await page.close();
  }
}

async function desktop(browser) {
  const page = await openFixture(browser, { viewport: { width: 1150, height: 540 } }, true);
  try {
    const trigger = page.locator('.station-trigger');
    const launcher = page.locator(root);
    const grip = page.locator('.station-dock-grip');
    const target = page.locator('#drop');
    assert.equal(await trigger.getAttribute('draggable'), 'true');
    const gripBox = await grip.boundingBox();
    const startX = gripBox.x + gripBox.width / 2, startY = gripBox.y + gripBox.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX - 7, startY);
    assert.equal(await launcher.getAttribute('data-position-moving'), 'true');
    await page.mouse.move(40, 500);
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector('.station-launcher').dataset.dockSide === 'left');
    await trigger.dragTo(target);
    assert.equal(await target.getAttribute('data-payload'), 'all');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false');
    await trigger.click();
    const menu = page.getByRole('menu', { name: '中转站操作', exact: true });
    await assertPanelFits(page, menu);
    const actions = menu.getByRole('menuitem');
    assert.deepEqual(await actions.allTextContents(), ['存入', '预览', '打包', '分享', '复制', '清空']);
    const rows = await actions.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
    assert.ok(rows.every((row, index) => index === 0 || row.y >= rows[index - 1].bottom),
      'Desktop transfer actions are a single vertically stacked menu');
    await menu.getByRole('menuitem', { name: '分享', exact: true }).click();
    await page.getByRole('menu', { name: '分享有效期', exact: true }).getByRole('menuitem', { name: '返回' }).click();
    await menu.getByRole('menuitem', { name: '预览', exact: true }).click();
    await assertPanelFits(page);
    await page.locator('.transfer-media-item').first().dragTo(target);
    assert.equal(await target.getAttribute('data-payload'), '23');
    const zoom = page.getByRole('toolbar', { name: '界面缩放' });
    assert.equal(await zoom.locator('canvas').count(), 1);
    if (process.env.TRANSFER_DOCK_WEBGL) {
      await page.waitForFunction(el => el.hasAttribute('data-glass-ready'), await zoom.elementHandle());
    }
    const beforeZoom = await zoom.boundingBox();
    await zoom.getByRole('button', { name: '放大界面' }).focus();
    await page.keyboard.press('Enter');
    await zoom.getByRole('button', { name: /110%/ }).waitFor();
    const afterZoom = await zoom.boundingBox();
    assert.ok(Math.abs(beforeZoom.x - afterZoom.x) < 2 && Math.abs(beforeZoom.width - afterZoom.width) < 2, JSON.stringify({ beforeZoom, afterZoom }));
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await zoom.getByRole('button', { name: /100%/ }).waitFor();
  } finally {
    await page.close();
  }
}

(async () => {
  const browser = await chromium.launch(process.env.TRANSFER_DOCK_WEBGL ? {
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  } : {});
  try {
    await incoming(browser, { width: 1150, height: 540 });
    await incoming(browser, { width: 390, height: 720 });
    await mobile(browser);
    await desktop(browser);
    console.log('Incoming drop, transfer dock touch, fan bounds, clear confirmation, editor drag and zoom passed.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
