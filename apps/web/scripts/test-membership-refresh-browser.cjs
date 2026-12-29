const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://membership-refresh.test';
const summaryPath = '/api/users/workspace-join/summary';
const accountPath = '/api/users/me';
const summaryEvent = 'mamage:membership-changed';

async function run() {
  const { build } = await import('vite');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input: path.join(root, 'src/index.jsx') } },
  });
  const files = new Map(output.map(item => ['/' + item.fileName, item]));
  const entry = output.find(item => item.isEntry);
  const css = output.find(item => item.fileName.endsWith('.css'));
  const html = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/${css.fileName}">
    <div id="root"></div><script type="module" src="/${entry.fileName}"></script>`;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem('mamage_jwt_token', 'fixture'));
    await page.clock.install();

    let approved = false, stallNextSummary = false;
    let accountReads = 0, summaryReads = 0;
    const retry = Promise.withResolvers();
    const visitor = { id: 7, username: '申请人', needsAssignment: true, activeUnitId: null, permissions: [] };
    const member = { ...visitor, needsAssignment: false, activeUnitId: 11, permissions: ['projects.view', 'photos.view'] };
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin || request.method() !== 'GET') return route.abort();
      if (request.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: html });
      const file = files.get(url.pathname);
      if (file) return route.fulfill({
        contentType: url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript', body: file.code ?? file.source,
      });
      if (url.pathname === summaryPath) {
        summaryReads++;
        if (stallNextSummary) {
          stallNextSummary = false;
          return; // No response. Only the client's deadline can release this request.
        }
        return route.fulfill({
          json: { hasMembership: approved, total: approved ? 1 : 0, unreadCount: approved ? 1 : 0 },
        });
      }
      if (url.pathname === accountPath) {
        accountReads += 1;
        if (accountReads === 1) return route.fulfill({ json: visitor });
        if (accountReads === 2) return route.fulfill({ status: 503, json: { error: 'temporarily unavailable' } });
        if (accountReads === 3) await retry.promise;
        return route.fulfill({ json: member });
      }
      if (url.pathname === '/api/workspaces') return route.fulfill({
        json: { enabled: true, activeUnitId: 11, units: [{ id: 11, name: '测试组织' }] },
      });
      return route.fulfill({ status: 404, json: { error: 'fixture only' } });
    });
    const waitForResponse = (endpoint, status = 200) => page.waitForResponse(response =>
      new URL(response.url()).pathname === endpoint && response.status() === status);
    const refreshSummary = () => Promise.all([
      waitForResponse(summaryPath),
      page.evaluate(event => window.dispatchEvent(new Event(event)), summaryEvent),
    ]);
    const nextFrame = () => page.evaluate(() => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const accountMenu = page.locator('.mamage-user-chip');
    const switchWorkspace = page.getByRole('button', { name: '切换工作空间', exact: true });

    await Promise.all([waitForResponse(summaryPath), page.goto(origin + '/')]);
    await accountMenu.click();
    assert.equal(await switchWorkspace.count(), 0, '获批前仍为来访状态');
    assert.equal(accountReads, 1);

    const beforeFocus = summaryReads;
    await Promise.all([waitForResponse(summaryPath), page.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    })]);
    await nextFrame();
    assert.equal(summaryReads - beforeFocus, 1, '切回标签页的可见和聚焦通知只拉取一次摘要');

    approved = true;
    await Promise.all([waitForResponse(accountPath, 503), refreshSummary()]);
    await nextFrame();
    assert.equal(await switchWorkspace.count(), 0, '摘要获批但账号刷新失败时仍为来访状态');

    await Promise.all([
      waitForResponse(summaryPath),
      page.waitForRequest(request => new URL(request.url()).pathname === accountPath, { timeout: 5000 }),
      page.clock.fastForward(30000),
    ]).catch(error => { throw new Error('下次摘要仍为已获批时应重试账号资料', { cause: error }); });
    await refreshSummary();
    await nextFrame();
    assert.equal(accountReads, 3, '账号请求未完成时多次刷新摘要也只应发一次');
    assert.equal(await switchWorkspace.count(), 0);
    await Promise.all([waitForResponse(accountPath), Promise.resolve().then(() => retry.resolve())]);
    await switchWorkspace.waitFor();

    await refreshSummary();
    await nextFrame();
    assert.equal(accountReads, 3, '账号已确认组织权限后无需再请求账号资料');
    stallNextSummary = true;
    await Promise.all([
      page.waitForRequest(request => new URL(request.url()).pathname === summaryPath),
      page.evaluate(event => window.dispatchEvent(new Event(event)), summaryEvent),
    ]);
    await page.clock.fastForward(20001);
    await refreshSummary();
    assert.equal(accountReads, 3, '摘要读取超时后后续刷新仍能完成，且不重复读取账号');
    assert.deepEqual(errors, []);
    console.log('PASS membership approval retries account refresh after 503 without duplicate reads');
  } finally {
    await browser.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
