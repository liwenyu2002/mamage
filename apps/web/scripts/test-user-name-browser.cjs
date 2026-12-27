const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { createRequire } = require('node:module');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');
const dist = path.resolve(process.env.MAMAGE_USER_NAME_DIST || process.env.MAMAGE_WEB_DIST || path.join(__dirname, '../dist'));
const artifacts = process.env.MAMAGE_USER_NAME_QA_DIR;

async function main() {
  if (artifacts) fs.mkdirSync(artifacts, { recursive: true });
  const server = http.createServer((req, res) => {
    const requested = path.join(dist, new URL(req.url, 'http://fixture').pathname);
    const file = requested.startsWith(dist + '/') && fs.existsSync(requested) && fs.statSync(requested).isFile()
      ? requested : path.join(dist, 'index.html');
    res.setHeader('Content-Type', file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
    fs.createReadStream(file).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch(), base = `http://127.0.0.1:${server.address().port}`, cases = [];
  try {
    for (const width of [320, 390, 1024, 1100, 1440, 1920, 2560]) for (const name of ['李文宇', '欧阳思远', 'Alexandria Montgomery']) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      const errors = [], writes = [];
      try {
        await context.addInitScript(() => localStorage.setItem('mamage_jwt_token', 'isolated-user-name-fixture'));
        await context.route('**/*', route => {
          const req = route.request(), url = new URL(req.url());
          if (['blob:', 'data:'].includes(url.protocol)) return route.continue();
          if (url.origin !== base) return route.abort();
          const p = url.pathname, send = json => route.fulfill({ json });
          if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method())) { writes.push(p); return route.abort(); }
          if (!p.startsWith('/api/')) return route.continue();
          if (p === '/api/users/me') return send({ id: 7, name, displayName: 'Nickname', email: 'student@example.invalid', role: 'admin',
            permissions: ['projects.view', 'projects.create', 'photos.view', 'ai.generate'], workspaceEnabled: true, activeUnitId: 1 });
          if (p === '/api/workspaces') return send({ enabled: true, activeUnitId: 1, units: [{ id: 1, name: '学工与融媒体中心', role: 'manager' }] });
          if (p === '/api/album-desktop') return send({ albums: [], groups: [], sharedAlbums: [], sharedFolders: [], preferences: { pins: [], colors: {} },
            scope: { userId: 7, organizationId: 2, unitId: 1 }, workspaceRevision: 1, userRevision: 1 });
          if (p === '/api/projects/list') return send({ list: [], total: 0, hasMore: false });
          if (p === '/api/projects/import-status') return send({ statuses: {} });
          if (p === '/api/projects/84') return send({ id: 84, name: '测试相册', photos: [], timelineSections: [], permissions: {} });
          return send([]);
        });
        const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
        for (const route of ['/', '/?projectId=84']) {
          await page.goto(base + route);
          const mobile = width <= 1024;
          const chip = page.locator('.mamage-user-chip'); await chip.waitFor();
          // The glass canvas extends beyond the button for its shadow. Measure the text wrapper only.
          const label = mobile ? chip.locator(':scope > span') : chip.locator('.mamage-user-name');
          await page.waitForTimeout(100);
          assert.equal(await (mobile ? chip : label).innerText(), mobile ? Array.from(name)[0] : name);
          assert.equal(await page.locator('.mamage-avatar').count(), 0);
          const geometry = await label.evaluate(el => {
            const rect = el.getBoundingClientRect(), chip = el.closest('.mamage-user-chip').getBoundingClientRect();
            const input = document.querySelector('.mamage-nav-search-input').getBoundingClientRect();
            const textStyle = getComputedStyle(el);
            const canEllipsize = textStyle.textOverflow === 'ellipsis' && textStyle.overflowX === 'hidden';
            return { textFits: (el.scrollWidth <= el.clientWidth + 1 || canEllipsize) && el.scrollHeight <= el.clientHeight + 1,
              withinChip: rect.left >= chip.left && rect.right <= chip.right + 1 &&
                rect.top >= chip.top && rect.bottom <= chip.bottom + 1,
              separated: input.right <= chip.left + 1 || input.bottom <= chip.top + 1 || chip.bottom <= input.top + 1,
              viewportFits: document.documentElement.scrollWidth <= innerWidth + 1 };
          });
          assert.deepEqual(geometry, { textFits: true, withinChip: true, separated: true, viewportFits: true }, `${width} ${name} ${route}`);
          if (width > 1024) assert.ok(await page.locator('.mamage-user-chip').evaluate(el => {
            const right = el.getBoundingClientRect().right;
            return innerWidth - right < 40;
          }), 'Account capsule stays at the right edge');
          assert.ok((await page.locator('.mamage-nav-search-group').boundingBox()).width <= 361, 'Search must not fill unused desktop space');
          const closed = await chip.boundingBox();
          const pageTop = await page.locator('.mamage-content').evaluate(el => el.getBoundingClientRect().top);
          await chip.press('Enter');
          const popup = page.locator('.mamage-account-popover[data-glass-css]');
          await popup.getByRole('button', { name: '账户信息', exact: true }).waitFor();
          assert.equal(await popup.locator('.mamage-account-summary .mamage-user-name').innerText(), name);
          const opened = await popup.boundingBox();
          assert.ok(opened.height > closed.height + 100, 'The account panel has room for the menu rows');
          assert.ok(opened.x >= 0 && opened.x + opened.width <= width + 1, 'The menu fits the viewport');
          const openedPageTop = await page.locator('.mamage-content').evaluate(el => el.getBoundingClientRect().top);
          assert.ok(Math.abs(openedPageTop - pageTop) < 1, 'Opening the menu does not push content down');
          if (artifacts) await page.screenshot({ path: path.join(artifacts, `account-open-${width}-${name.length}-${route === '/' ? 'home' : 'album'}.png`) });
          await page.keyboard.press('Escape');
          await popup.waitFor({ state: 'hidden' });
          assert.equal(await chip.getAttribute('aria-expanded'), 'false');
          assert.ok(await chip.evaluate(el => document.activeElement === el));
          await page.locator('.mamage-user-chip').evaluate(el => el.blur());
          if (artifacts) await page.screenshot({ path: path.join(artifacts, `header-${width}-${name.length}-${route === '/' ? 'home' : 'album'}.png`) });
          cases.push({ width, name, route });
        }
        assert.deepEqual(errors, []); assert.deepEqual(writes, []);
      } finally { await context.close(); }
    }
    console.log(JSON.stringify({ passed: true, cases: cases.length }));
  } finally { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
