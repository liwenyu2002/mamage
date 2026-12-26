const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const serverRequire = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = serverRequire('playwright'), sharp = serverRequire('sharp');
const dist = process.env.MAMAGE_SHARE_QA_DIST || path.resolve(__dirname, '../dist');
const artifactDir = process.env.MAMAGE_SHARE_QA_DIR;
(async () => {
  if (artifactDir) fs.mkdirSync(artifactDir, { recursive: true });
  const image = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#789b8e' } }).jpeg().toBuffer();
  const server = http.createServer((req, res) => {
    const file = path.join(dist, new URL(req.url, 'http://fixture.test').pathname);
    const target = file.startsWith(dist + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(dist, 'index.html');
    res.setHeader('Content-Type', target.endsWith('.js') ? 'application/javascript' : target.endsWith('.css') ? 'text/css' : 'text/html');
    fs.createReadStream(target).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`, browser = await chromium.launch();
  const results = [];
  try {
    for (const style of ['glass', 'classic']) for (const width of [1440, 390]) for (const mode of ['read', 'collaborate']) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' });
      try {
        await context.addInitScript(style => {
          localStorage.setItem('mamage_jwt_token', 'isolated-fixture');
          localStorage.setItem('mamage-folder-style:v1:67', style);
        }, style);
        const actor = { id: 67, role: 'admin', name: '共享验收', activeUnitId: 2, metadataEditScope: 'own',
          permissions: ['photos.view', 'projects.view', 'projects.update', 'photos.edit', 'upload.photo'] };
        let count = 2, revoked = false;
        const source = () => ({ id: 76, name: '共享原相册', projectName: '共享原相册', count,
          canEdit: mode === 'collaborate', isShared: true, unitId: 1, adminId: 44, shareMode: mode,
          originLabel: '学院 / 来源部门', image: '/api/image/fixture.jpg', createdAt: '2026-10-01',
          photos: Array.from({ length: count }, (_, index) => ({ id: index + 1, projectId: 76, title: `原片${index + 1}`,
            type: 'normal', url: '/api/image/fixture.jpg', thumbUrl: '/api/image/fixture.jpg',
            photographerId: 44, canEdit: mode === 'collaborate', tags: [], aiStatus: 'done' })) });
        const copy = { id: 81, name: '共享原相册（副本）', count: 1, groups: [], createdAt: '2026-09-01' };
        const errors = [], requests = [], writes = [];
        await context.route('**/*', async route => {
          const request = route.request(), url = new URL(request.url()), p = url.pathname;
          if (url.origin !== base) return route.abort();
          if (!p.startsWith('/api/')) return route.continue();
          if (p.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/jpeg', body: image });
          if (request.method() !== 'GET') writes.push(p);
          requests.push(p);
          let data = {};
          if (p === '/api/users/me') data = actor;
          else if (p === '/api/workspaces') data = { enabled: true, activeUnitId: 2, units: [{ id: 2, name: '接收部门', role: 'editor' }] };
          else if (p === '/api/album-desktop') data = { albums: [copy], sharedAlbums: revoked ? [] : [source()], groups: [],
            scope: { userId: 67, organizationId: 2, unitId: 2 }, preferences: { pins: [], recentItems: [], colors: {}, dismissed: [] },
            canOrganize: false, canDeleteFolders: false, workspaceRevision: 1, userRevision: 1 };
          else if (p === '/api/projects/list') data = { list: [copy], total: 1, hasMore: false };
          else if (p === '/api/projects') data = [copy];
          else if (p === '/api/projects/import-status') data = { statuses: {} };
          else if (p === '/api/projects/76') data = source();
          else if (/^\/api\/photos\/\d+$/.test(p)) data = source().photos.find(photo => photo.id === Number(p.split('/').at(-1))) || {};
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify(data) });
        });
        const page = await context.newPage(); page.on('pageerror', e => errors.push(e.message));
        page.setDefaultTimeout(10000);
        const home = () => page.goto(base, { waitUntil: 'domcontentloaded' });
        const shortcut = page.getByRole('region', { name: style === 'classic' ? '与我共享' : '新与我共享', exact: true });
        const received = page.getByRole('tabpanel', { name: /^分享给我的/ });
        const card = received.getByRole('article', { name: '共享原相册', exact: true });
        const openCard = card.getByRole('button', { name: '打开相册 共享原相册', exact: true });
        const status = mode === 'read' ? '只读' : '共同编辑';
        const openReceived = async () => {
          await page.getByRole('button', { name: '查看共享', exact: true }).click();
          await received.waitFor();
        };
        const checkCard = async expectedCount => {
          await card.getByText(`${expectedCount} 作品`, { exact: true }).waitFor();
          await card.getByText(mode === 'read' ? '只读共享' : '协作共享', { exact: true }).waitFor();
          await card.getByText('来自 学院 / 来源部门', { exact: true }).waitFor();
          await card.getByLabel(`相册共享状态：来自 学院 / 来源部门 · ${status} · 实时共享`, { exact: true }).waitFor();
          assert.equal(await received.getByRole('article').count(), 1);
          assert.equal(await received.getByText(copy.name, { exact: true }).count(), 0);
        };
        const openSource = async expectedCount => {
          await openCard.click();
          await page.waitForFunction(count => document.querySelectorAll('.detail-photo-item').length === count, expectedCount);
          assert.equal(new URL(page.url()).searchParams.get('projectId'), '76');
          assert.ok(!requests.includes('/api/projects/81'));
        };

        await home();
        await shortcut.getByRole('button', { name: style === 'classic'
          ? '打开共享相册 共享原相册' : '共享原相册 2 张', exact: true }).waitFor();
        await openReceived();
        const sharedUrl = page.url();
        assert.equal(new URL(sharedUrl).searchParams.get('view'), 'shared');
        await checkCard(2);
        await openCard.locator('img').evaluate(img => img.decode());
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
        if (artifactDir) await page.screenshot({ path: path.join(artifactDir, `${style}-${width}-${mode}.png`) });
        await openSource(2);
        count = 3;
        await page.goto(sharedUrl, { waitUntil: 'domcontentloaded' });
        await checkCard(3);
        await openSource(3);
        revoked = true;
        await page.goto(sharedUrl, { waitUntil: 'domcontentloaded' });
        await received.getByText('还没有人分享给你', { exact: true }).waitFor();
        assert.equal(await received.getByRole('article').count(), 0);
        await home();
        if (style === 'classic') {
          const unfiled = page.getByRole('button', { name: /^未归类/ });
          await unfiled.waitFor();
          assert.equal(await shortcut.count(), 0);
          await unfiled.click();
          await page.getByRole('button', { name: `预览相册 ${copy.name}`, exact: true }).click();
          await page.getByRole('complementary', { name: '选中相册预览' }).getByText('1 张', { exact: true }).waitFor();
        } else {
          await page.getByRole('article', { name: copy.name, exact: true }).getByText('1 作品', { exact: true }).waitFor();
          assert.equal(await shortcut.count(), 0);
        }
        assert.deepEqual(writes, []); assert.deepEqual(errors, []);
        results.push({ style, width, mode, sourceOpens: true, newPhotosVisible: true, copyUnchanged: true, revokedHidden: true, noWrites: true });
      } catch (error) {
        throw new Error(`共享相册用例失败 (${style}, ${width}, ${mode}): ${error.message}`, { cause: error });
      } finally { await context.close(); }
    }
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
  console.log(JSON.stringify({ passed: true, cases: results }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
