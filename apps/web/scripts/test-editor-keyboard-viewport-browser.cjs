const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.resolve(root, '../server/package.json'))('playwright');
const origin = 'https://editor-keyboard.fixture';
const input = path.join(root, 'src/editor-keyboard-fixture.jsx');

async function bundle() {
  const { build } = await import('vite');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
    plugins: [{
      name: 'editor-keyboard-fixture',
      resolveId: id => id === input ? id : null,
      load: id => id === input ? `
        import React from 'react';
        import { createAppRoot } from './createAppRoot';
        import ActivityLookup from './ActivityLookup';
        import NewsArticleEditor from './NewsArticleEditor';
        import './ui/liquidGlassKit.css';
        import './global.css';
        import './newsWriter.css';
        function Fixture() {
          const [open, setOpen] = React.useState(false);
          const [markdown, setMarkdown] = React.useState('第一段校园采访。\\n\\n第二段宣讲安排。');
          return <main className="news-writer" style={{ paddingTop: 180, minHeight: '120vh' }}>
            <button type="button" onClick={() => setOpen(true)}>取用活动资料</button>
            <NewsArticleEditor markdown={markdown} onChange={setMarkdown} photos={[]} title="离线稿件" workspaceId={82} />
            {open && <ActivityLookup onClose={() => setOpen(false)} onAppend={() => true} />}
          </main>;
        }
        createAppRoot().render(<Fixture />);
      ` : null,
    }],
  });
  const entry = output.find(file => file.isEntry).fileName;
  const css = output.find(file => file.fileName.endsWith('.css')).fileName;
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<link rel="stylesheet" href="/${css}"><div id="root"></div><script type="module" src="/${entry}"></script>`;
  return { html, files: new Map(output.map(file => ['/' + file.fileName, file])) };
}

function setKeyboard(page, bounds, event = 'resize') {
  return page.evaluate(({ bounds, event }) => {
    const viewport = window.visualViewport;
    for (const key of ['height', 'offsetTop']) {
      if (bounds) Object.defineProperty(viewport, key, { configurable: true, value: bounds[key] });
      else delete viewport[key];
    }
    viewport.dispatchEvent(new Event(event));
  }, { bounds, event });
}

function fitsViewport(el) {
  const bounds = el.getBoundingClientRect();
  const { offsetTop, height } = window.visualViewport;
  return bounds.top >= offsetTop - 1 && bounds.bottom <= offsetTop + height + 1;
}

async function waitUntilItFits(page, locator) {
  await page.waitForFunction(fitsViewport, await locator.elementHandle());
}

const button = (scope, name) => scope.getByRole('button', { name, exact: true });

async function verifyBlockMenu(page) {
  const block = page.getByRole('textbox', { name: '正文段落 1', exact: true });
  await block.tap();
  const handle = button(page, '编辑第 1 个内容块');
  await handle.tap();
  const menu = page.getByRole('dialog', { name: '段落操作' });
  await menu.waitFor();
  assert.ok(await block.evaluate(el => el.closest('.ProseMirror') === document.activeElement));
  await setKeyboard(page, { height: 240, offsetTop: 0 });
  await waitUntilItFits(page, menu);
  await setKeyboard(page, { height: 240, offsetTop: 145 }, 'scroll');
  await waitUntilItFits(page, menu);
  const insert = button(menu, '在下方插入段落');
  await insert.scrollIntoViewIfNeeded();
  assert.ok(await insert.evaluate(fitsViewport));
  await insert.tap();
  await menu.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('textbox', { name: '正文段落 3', exact: true }).textContent(), '第二段宣讲安排。');
  await setKeyboard(page, null);
}

async function verifyLookup(page, mobile) {
  const open = button(page, '取用活动资料');
  const activate = locator => mobile ? locator.tap() : locator.click();
  await activate(open);
  const dialog = page.getByRole('dialog', { name: '取用活动资料' });
  const input = dialog.getByRole('textbox', { name: '活动名称', exact: true });
  const search = button(dialog, '搜索');
  const close = button(dialog, '关闭');
  await activate(input);
  await input.fill('宣讲');
  const initial = await dialog.boundingBox();
  await setKeyboard(page, { height: 300, offsetTop: 0 });
  if (mobile) {
    await waitUntilItFits(page, dialog);
    assert.ok(await input.evaluate(fitsViewport));
    assert.ok(await search.evaluate(fitsViewport));
    assert.ok(await close.evaluate(fitsViewport));
    await setKeyboard(page, { height: 270, offsetTop: 160 }, 'scroll');
    await waitUntilItFits(page, dialog);
    assert.equal(await input.evaluate(el => el === document.activeElement), true);
  } else {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await dialog.boundingBox(), initial, '桌面弹窗保持原布局');
  }
  await activate(search);
  await dialog.getByRole('article', { name: '宣讲活动' }).waitFor();
  if (mobile) assert.ok(await close.evaluate(fitsViewport));
  await activate(close);
  await dialog.waitFor({ state: 'detached' });
  await setKeyboard(page, null);
  assert.equal(await open.evaluate(el => el === document.activeElement), true);
}

test('段落菜单和活动检索跟随窄屏键盘的可视区域', { timeout: 25000 }, async t => {
  const app = await bundle();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const [width, height] of [[320, 568], [360, 640], [390, 844], [430, 932], [1280, 800]]) {
    await t.test(`${width}×${height}`, async t => {
      const mobile = width < 500;
      const page = await browser.newPage({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile,
        reducedMotion: 'reduce', serviceWorkers: 'block' });
      t.after(() => page.close());
      page.setDefaultTimeout(3500);
      const queries = [];
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: app.html });
        const asset = app.files.get(url.pathname);
        if (asset) return route.fulfill({ contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
          body: asset.code || asset.source });
        if (url.pathname === '/api/activity-assets/events') {
          const query = url.searchParams.get('q');
          queries.push(query);
          return route.fulfill({ json: { events: query ? [{ id: 1, name: '宣讲活动', albums: [], reports: [] }] : [] } });
        }
        return route.fulfill({ status: 404, json: {} });
      });
      await page.goto(origin);
      if (mobile) await verifyBlockMenu(page);
      await verifyLookup(page, mobile);
      assert.deepEqual(queries, ['', '宣讲']);
    });
  }
});
