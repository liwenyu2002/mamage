// Run against the local Vite server. All album data and thumbnails stay in this fixture.
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const base = new URL(process.env.ALBUM_FUNCTIONS_DEV_URL || 'http://127.0.0.1:5188').origin;
const album = {
  id: 154, unitId: 1, title: 'Grid',
  images: Array.from({ length: 30 }, (_, i) => ({
    id: i + 1, projectId: 154, title: `Photo ${i}`, type: i === 29 ? 'video' : 'normal',
    width: 320, height: 240, url: `/api/image/${i}.jpg`, thumbUrl: `/api/image/${i}.jpg`,
  })),
};

async function openAlbum(browser, { dark, reduced, fallback }) {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    reducedMotion: reduced ? 'reduce' : 'no-preference', serviceWorkers: 'block',
  });
  if (fallback) await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      return type === 'webgl2' ? null : original.call(this, type, ...args);
    };
  });
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== base || route.request().method() !== 'GET') return route.abort();
    if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: `
      <!DOCTYPE html><meta name="viewport" content="width=device-width, initial-scale=1">
      <div id="root"></div><script type="module">
        import Refresh from '/@react-refresh';
        Refresh.injectIntoGlobalHook(window);
        window.$RefreshReg$ = () => {};
        window.$RefreshSig$ = () => type => type;
      </script><script type="module">
        import React from '/node_modules/.vite/deps/react.js';
        import '/src/ui/liquidGlassKit.css';
        import '/src/global.css';
        import { createAppRoot } from '/src/createAppRoot.js';
        import ProjectDetail from '/src/ProjectDetail.jsx';
        import '/src/ui/darkTheme.css';
        localStorage.setItem('mamage-viewer-appearance', JSON.stringify({ dark: ${dark} }));
        createAppRoot().render(React.createElement(ProjectDetail, {
          projectId: 154, galleryMode: 'grid', compactHeader: true, currentUser: { id: 7 },
        }));
      </script>` });
    if (pathname.startsWith('/api/image/')) {
      const color = ['#eee9ad', '#4774ce', '#a2483a'][parseInt(path.basename(pathname), 10) % 3];
      return route.fulfill({ contentType: 'image/svg+xml', body:
        `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="${color}"/></svg>` });
    }
    if (pathname.startsWith('/api/')) return route.fulfill({ json: pathname === '/api/projects/154' ? album : [] });
    return route.continue();
  });
  await page.goto(base + '/?projectId=154');
  await page.waitForFunction(() => [...document.querySelectorAll('.detail-photo img')].filter(img => img.naturalWidth).length >= 6);
  return page;
}

async function checkOpening(page, trigger, { dark, reduced, fallback }) {
  const software = await page.evaluate(async () => {
    const { getGlassEngine } = await import('/src/components/liquid-glass/engine.ts');
    return getGlassEngine()?.software;
  });
  // A down/up pair in one frame can miss the press light entirely. Let it rise before release.
  const touch = await page.context().newCDPSession(page);
  const box = await trigger.boundingBox();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
    { x: box.x + box.width / 2, y: box.y + box.height / 2 },
  ] });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(() => {
    const frames = [];
    function sample() {
      const panel = document.querySelector('.album-functions-popover[data-open]');
      if (panel) {
        const list = getComputedStyle(panel.querySelector('[data-glass-list]'));
        if (panel.hasAttribute('data-glass-off')) {
          const style = getComputedStyle(panel);
          window.openingFrames = [{ tone: panel.dataset.glassTone, fill: style.backgroundColor,
            backdrop: style.backdropFilter, animation: style.animationName, opacity: Number(list.opacity) }];
          return;
        }
        const canvas = panel.querySelector(':scope > canvas');
        const rect = canvas.getBoundingClientRect();
        const glass = panel.querySelector('[data-glass-card-shadow]').getBoundingClientRect();
        if (rect.width && Number(list.opacity) > 0) {
          // Sample the moving glass itself, before the text and buttons are composited.
          const x = (glass.left + glass.width / 2 - rect.left) * canvas.width / rect.width;
          const y = (glass.top + glass.height / 2 - rect.top) * canvas.height / rect.height;
          const [r, g, b, alpha] = canvas.getContext('2d').getImageData(x, y, 1, 1).data;
          frames.push({ tone: panel.dataset.glassTone, filter: list.filter,
            luma: Math.round(.2126 * r + .7152 * g + .0722 * b), alpha, opacity: Number(list.opacity) });
          if (list.opacity === '1' && list.clipPath === 'none') {
            window.openingFrames = frames;
            return;
          }
        }
      }
      requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
  });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await touch.detach();
  const frames = await (await page.waitForFunction(() => window.openingFrames)).jsonValue();
  if (fallback || software) {
    const [first] = frames;
    assert.equal(first.tone, dark ? 'dark' : 'light');
    assert.equal(first.fill, dark ? 'rgba(26, 28, 31, 0.97)' : 'rgba(248, 249, 250, 0.97)');
    assert.match(first.backdrop, /blur/);
    assert.equal(first.opacity, 1);
    assert.equal(first.animation === 'none', !!reduced);
    return;
  }
  assert.equal(frames.some(f => f.opacity < 1), !reduced, 'Respect the motion preference');
  const settled = frames.at(-1);
  assert.ok(dark ? settled.luma < 80 : settled.luma > 200, 'Glass must match the site theme');
  for (const f of frames) {
    assert.equal(f.tone, dark ? 'dark' : 'light');
    assert.ok(f.alpha > 240 && Math.abs(f.luma - settled.luma) < 25, `Unexpected glass pixel ${JSON.stringify(f)}`);
    assert.equal(f.filter, 'none', 'Do not filter the entire list while opening');
  }
}

(async () => {
  const args = process.env.ALBUM_FUNCTIONS_SOFTWARE_GL === '1'
    ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']
    : ['--enable-gpu', '--ignore-gpu-blocklist'];
  const browser = await chromium.launch({ args });
  try {
    for (const options of [{ dark: true }, { dark: false }, { dark: true, reduced: true },
      { dark: true, fallback: true }, { dark: false, fallback: true, reduced: true }]) {
      const page = await openAlbum(browser, options);
      const trigger = page.getByRole('button', { name: '打开功能', exact: true });
      const dialog = page.getByRole('dialog', { name: '相册操作' });
      await checkOpening(page, trigger, options);
      assert.equal(await dialog.getByRole('radio').count(), 3);
      await page.keyboard.press('Shift+Tab');
      assert.ok(await dialog.evaluate(el => el.contains(document.activeElement)));
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.ok(await trigger.evaluate(el => el === document.activeElement));
      await page.getByRole('button', { name: '选择', exact: true }).tap();
      await trigger.tap();
      const sheet = await dialog.evaluate(el => {
        const style = getComputedStyle(el);
        return { opacity: style.opacity, duration: style.transitionDuration, glass: style.backdropFilter };
      });
      assert.equal(sheet.opacity, '1');
      assert.equal(sheet.duration === '0s', !!options.reduced);
      assert.match(sheet.glass, /blur/);
      await dialog.getByRole('radio', { name: /^只看视频/ }).tap();
      await dialog.waitFor({ state: 'hidden' });
      await trigger.tap();
      assert.equal(await dialog.getByRole('radio', { name: /^只看视频/ }).getAttribute('aria-checked'), 'true');
      await page.close();
    }
    console.log('Album actions: touch opening, glass, themes, reduced motion, fallback and selection passed.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
