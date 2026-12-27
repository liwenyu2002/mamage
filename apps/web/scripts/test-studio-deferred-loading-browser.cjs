const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const { chromium } = createRequire(path.join(root, '../server/package.json'))('playwright');
const origin = 'http://studio-loading.fixture';
const keys = {
  flow: 'mamage.wechat.workflow.v1:901:902',
  content: 'mamage.aiNewsWriter.draft.v2:901:902',
  layout: 'wechat-composer-draft.v2:901:902:ai',
};
const content = {
  localDraftRevision: 'first', selectedChannels: ['wechat_article'], activeChannelKey: 'wechat_article',
  channelContent: { wechat_article: { title: '内容原稿', markdownText: '已保存的正文。' } },
};
const layout = { v: 5, title: '排版稿', doc: [{ uid: 'p1', kind: 'para', html: '已保存的排版。' }],
  sourceDocument: { title: '内容原稿', markdown: '已保存的正文。', contentOrder: ['p1'] } };

async function bundle() {
  const { build } = await import('vite');
  const input = path.join(root, 'src/studio-loading-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, cssCodeSplit: false, rolldownOptions: { input } },
    plugins: [{
      name: 'studio-loading-fixture',
      resolveId(id) { if (id === input) return id; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import './global.css';
          import './ui/liquidGlassKit.css';
          import { createAppRoot } from './createAppRoot';
          import WechatWorkspace from './WechatWorkspace';
          import MediaStudioNav from './MediaStudioNav';
          import { MEDIA_STUDIO_PLATFORMS } from './utils/mediaPlatforms';
          import { getNavigation, navigate } from './utils/navigation';
          window.routeChecks = 0;
          getNavigation().block(() => { window.routeChecks++; return !window.blockSwitch; });
          const preload = platform => {
            if (platform.editor === 'writer') return import('./AiNewsWriter');
          };
          // Match the shell's selection callback, including its unconditional preload.
          const select = platform => { navigate(platform.path); preload(platform); };
          createAppRoot().render(<>
            <MediaStudioNav platforms={MEDIA_STUDIO_PLATFORMS} active={MEDIA_STUDIO_PLATFORMS[0]}
              onSelect={select} onPreload={preload} />
            <WechatWorkspace currentUser={{ id: 901 }} workspaceId={902} />
          </>);
        `;
      },
    }],
  });
  const styles = output.filter(file => file.fileName.endsWith('.css'))
    .map(file => `<link rel="stylesheet" href="/${file.fileName}">`).join('');
  const entry = output.find(file => file.isEntry);
  const writer = output.find(file => file.type === 'chunk' && file.moduleIds.some(id => id.endsWith('/AiNewsWriter.jsx')));
  assert.ok(writer && entry, 'the fixture must include the real writer and entry');
  return {
    html: `<!doctype html><meta charset="utf-8">${styles}<div id="root"></div>
      <script type="module" src="/${entry.fileName}"></script>`,
    files: new Map(output.map(file => ['/' + file.fileName, file])),
    writerPath: '/' + writer.fileName,
  };
}

async function fixture(browser, app, verify, flow = {}) {
  const context = await browser.newContext({ reducedMotion: 'reduce', serviceWorkers: 'block' });
  try {
    const errors = [], requests = [];
    await context.addInitScript(({ keys, content, layout, flow }) => {
      if (localStorage.getItem(keys.flow)) return;
      localStorage.setItem(keys.content, JSON.stringify(content));
      localStorage.setItem(keys.layout, JSON.stringify(layout));
      localStorage.setItem(keys.flow, JSON.stringify({ mode: 'ai', stage: 'styled', ...flow }));
    }, { keys, content, layout, flow });
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === origin) {
        requests.push(url.pathname);
        if (url.pathname === '/other-tab') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
        if (route.request().isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: app.html });
        const file = app.files.get(url.pathname);
        if (file) return route.fulfill({ contentType: file.type === 'chunk' ? 'application/javascript' : 'text/css',
          body: file.code || file.source });
        if (url.pathname.startsWith('/api/')) return route.fulfill({ json: { items: [], list: [], blocks: [] } });
        if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204 });
      }
      errors.push('Unexpected request ' + url.pathname);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/function/wechat-composer');
    if (flow.stage === 'styles') await step(page, /选择样式/).waitFor();
    else await page.locator('.cve-para').first().waitFor();
    const writerReads = () => requests.filter(url => url === app.writerPath).length;
    await verify(page, writerReads, app.writerPath);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

const step = (page, name) => page.getByRole('navigation', { name: '公众号制作进度' }).getByRole('button', { name });
const read = (page, key) => page.evaluate(k => JSON.parse(localStorage.getItem(k)), key);

async function verifyRestoredLayout(page, writerReads) {
  await page.getByRole('button', { name: '左右对照' }).click();
  assert.equal(writerReads(), 0, 'restoring or comparing the layout must not fetch the hidden writer');
  assert.deepEqual(await read(page, keys.content), content);
  await step(page, /内容草稿/).click();
  await page.locator('details.news-source-editor summary').click();
  const source = page.getByRole('textbox', { name: '稿件正文', exact: true });
  assert.equal(await source.inputValue(), '已保存的正文。');
  assert.equal(writerReads(), 1);
  await source.fill('切换前的最后修改。');
  const original = await source.elementHandle();
  await step(page, /排版稿/).click();
  await step(page, /内容草稿/).click();
  assert.ok(await original.evaluate(node => node.isConnected), 'retain the mounted editor on subsequent switches');
  assert.equal(await source.inputValue(), '切换前的最后修改。');
  assert.equal(writerReads(), 1);
  await page.waitForFunction(key => JSON.parse(localStorage.getItem(key)).channelContent.wechat_article.markdownText
    === '切换前的最后修改。', keys.content);
}

async function verifyPreview(page, writerReads) {
  assert.equal(await step(page, /选择样式/).getAttribute('aria-current'), 'step');
  await step(page, /排版稿/).click();
  await page.locator('.cve-para').first().waitFor();
  assert.equal(writerReads(), 0, 'style preview and layout share no writer requirement');
  assert.deepEqual(await read(page, keys.content), content);
}

const pending = baseRevision => ({
  pendingContent: { baseRevision, restoreId: 'sync',
    article: { title: '回写内容', markdown: '上次待回写正文。', photos: [], extra: { workspaceRestoreId: 'sync' } } },
});

async function verifyPending(page, writerReads) {
  await page.waitForFunction(key => !JSON.parse(localStorage.getItem(key)).pendingContent, keys.flow);
  assert.equal((await read(page, keys.content)).channelContent.wechat_article.markdownText, '上次待回写正文。');
  assert.equal(writerReads(), 1, 'an unfinished write must be acknowledged');
}

async function verifyConflict(page, writerReads) {
  await page.getByRole('button', { name: '将旧稿恢复为副本' }).waitFor();
  assert.equal(writerReads(), 0);
  await step(page, /内容草稿/).click();
  await page.locator('details.news-source-editor summary').click();
  assert.equal(await page.getByRole('textbox', { name: '稿件正文', exact: true }).inputValue(), '已保存的正文。');
  assert.equal((await read(page, keys.flow)).pendingContent.article.markdown, '上次待回写正文。');
}

async function verifyConcurrentWrite(page, writerReads) {
  const other = await page.context().newPage();
  await other.goto(origin + '/other-tab');
  await other.evaluate(key => {
    const next = JSON.parse(localStorage.getItem(key));
    next.localDraftRevision = 'newer';
    next.channelContent.wechat_article.markdownText = '另一页刚保存的正文。';
    localStorage.setItem(key, JSON.stringify(next));
  }, keys.content);
  await other.close();
  assert.equal(writerReads(), 0);
  await page.getByRole('button', { name: '文字回写内容稿' }).click();
  await page.getByRole('button', { name: '将旧稿恢复为副本' }).waitFor();
  await page.locator('details.news-source-editor summary').click();
  assert.equal(await page.getByRole('textbox', { name: '稿件正文', exact: true }).inputValue(), '另一页刚保存的正文。');
  assert.equal((await read(page, keys.content)).localDraftRevision, 'newer');
  assert.match((await read(page, keys.flow)).pendingContent.article.markdown, /已保存的排版/);
}

async function verifyRecoveryDownload(page, writerReads) {
  await page.evaluate(flow => {
    const store = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === flow) throw new DOMException('Storage full', 'QuotaExceededError');
      return store.call(this, key, value);
    };
  }, keys.flow);
  const paragraph = page.locator('.cve-para').first();
  await paragraph.fill('未能保存的排版改动。');
  await paragraph.press('Tab');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '下载草稿副本' }).click(),
  ]);
  const backup = JSON.parse(await fs.promises.readFile(await download.path(), 'utf8'));
  assert.deepEqual(backup.content, content);
  assert.match(backup.layout.doc[0].html, /未能保存的排版改动/);
  assert.equal(writerReads(), 0);
}

async function verifyDwell(page, writerReads) {
  await page.getByRole('button', { name: /切换编辑类型/ }).click();
  const weibo = page.locator('.media-studio-menu a[href="/function/weibo"]');
  await page.clock.install();
  await weibo.hover();
  await page.clock.runFor(700);
  await weibo.focus();
  await page.clock.runFor(700);
  assert.equal(writerReads(), 0, 'hover and keyboard focus must not fetch the writer');
  assert.equal(new URL(page.url()).pathname, '/function/wechat-composer');
}

async function verifyNavigation(page, writerReads, appWriterPath) {
  const menu = page.getByRole('button', { name: /切换编辑类型/ });
  const weibo = page.locator('.media-studio-menu a[href="/function/weibo"]');
  await menu.click();
  await weibo.waitFor();
  await page.clock.install();
  await weibo.hover();
  await page.mouse.move(1, 1);
  await page.clock.runFor(500);
  assert.equal(writerReads(), 0, 'brief hover must be cancelled');
  await weibo.focus();
  await page.keyboard.press('Escape');
  await page.clock.runFor(500);
  assert.equal(writerReads(), 0, 'closing the menu must cancel keyboard intent');
  await menu.click();
  await page.evaluate(() => { window.blockSwitch = true; });
  await weibo.click();
  await page.clock.runFor(500);
  assert.equal(new URL(page.url()).pathname, '/function/wechat-composer');
  assert.equal(await page.evaluate(() => window.routeChecks), 1);
  assert.equal(writerReads(), 0, 'a rejected navigation must not invoke the shell preload');
  await menu.click();
  await page.evaluate(() => { window.blockSwitch = false; });
  await Promise.all([page.waitForResponse(origin + appWriterPath), weibo.click()]);
  assert.equal(new URL(page.url()).pathname, '/function/weibo');
  assert.equal(await page.evaluate(() => window.routeChecks), 2, 'one guard check per click');
  assert.equal(writerReads(), 1);
}

async function main() {
  const app = await bundle();
  // The headless shell can be installed without the full Chromium executable.
  const args = ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'];
  const browser = await chromium.launch({ args }).catch(error => {
    if (process.platform !== 'darwin' || !/Executable doesn't exist/.test(error.message)) throw error;
    return chromium.launch({ channel: 'msedge', args });
  });
  try {
    await fixture(browser, app, verifyRestoredLayout);
    await fixture(browser, app, verifyPreview, { stage: 'styles', confirmed: {
      source: { title: '内容原稿', doc: layout.doc }, article: { title: '内容原稿', markdown: '已保存的正文。' },
      signature: JSON.stringify(['内容原稿', '已保存的正文。']),
    } });
    await fixture(browser, app, verifyPending, pending('first'));
    await fixture(browser, app, verifyConflict, pending('older'));
    await fixture(browser, app, verifyConcurrentWrite, { layoutDirty: true });
    await fixture(browser, app, verifyRecoveryDownload);
    await fixture(browser, app, verifyNavigation);
    await fixture(browser, app, verifyDwell);
    console.log('Studio loading and draft recovery passed');
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
