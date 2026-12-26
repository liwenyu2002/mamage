const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { createRequire } = require('node:module');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright'), sharp = runtime('sharp');
const { fixtureDist, fixtureArtifacts, openOfflineWeb } = require('./fixtures/offline-web.cjs');
const dist = fixtureDist('MAMAGE_WEBVIEW_QA_DIST');
const artifacts = fixtureArtifacts('embedded-webview');

async function main() {
  const engine = process.env.MAMAGE_WEBVIEW_EXECUTABLE;
  const launcher = engine ? { launch: options => chromium.launch({ ...options, executablePath: engine }) } : chromium;
  const { base, browser, close } = await openOfflineWeb(launcher, dist);
  const image = await sharp({ create: { width: 1600, height: 1000, channels: 3, background: '#a7b9c4' } }).jpeg().toBuffer();
  const cases = [], failures = [];
  try {
    for (const { width, view, canCreate, forceResizeFallback } of [
      { width: 390, view: 'home', canCreate: true },
      { width: 390, view: 'home', canCreate: false },
      { width: 320, view: 'nested', canCreate: true, forceResizeFallback: true },
    ]) {
      const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
      try {
        await context.addInitScript(forceResizeFallback => {
          localStorage.setItem('mamage_jwt_token', 'isolated-webview-test');
          localStorage.setItem('mamage-folder-style:v1:7', 'glass');
          if (!forceResizeFallback) return;
          const supports = CSS.supports.bind(CSS);
          CSS.supports = (...args) => args[0] === 'width' && args[1] === '1cqi' ? false : supports(...args);
        }, forceResizeFallback);
        const albums = [9001, 9002, 9003, 9004].map(id => ({ id, name: `AI青年说：人工智能与未来校园创新实践交流系列活动 ${id}`, count: 30, images: [{ id, url: `/api/image/${id}.jpg`, thumbUrl: `/api/image/${id}.jpg`, projectId: id, type: 'normal' }], image: `/api/image/${id}.jpg`, cover: `/api/image/${id}.jpg`, coverSrc: `/api/image/${id}.jpg`, thumbnails: [`/api/image/${id}.jpg`], unitId: 1, adminId: 7, canEdit: true }));
        const groups = [
          { id: 'root', name: '测试文件夹', projectIds: [9001, 9002, 9003], parentId: null },
          { id: 'parent', name: '层级文件夹', projectIds: [], parentId: null },
          { id: 'child', name: '子文件夹', projectIds: [], parentId: 'parent' },
          { id: 'grandchild', name: '孙文件夹', projectIds: [9004], parentId: 'child' },
        ].map(group => ({ ...group, kind: 'manual', canEdit: true, createdBy: 7 }));
        await context.route('**/api/**', route => {
          const p = new URL(route.request().url()).pathname;
          if (!['GET', 'HEAD', 'OPTIONS'].includes(route.request().method())) {
            failures.push(`Unexpected fixture write: ${route.request().method()} ${p}`);
            return route.abort();
          }
          if (p.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/jpeg', body: image });
          let data = {};
          if (p === '/api/users/me') data = { id: 7, name: '李文宇', role: canCreate ? 'admin' : 'viewer', activeUnitId: 1, permissions: ['projects.view', 'photos.view', ...(canCreate ? ['projects.create'] : [])] };
          else if (p === '/api/workspaces') data = { enabled: true, activeUnitId: 1, units: [{ id: 1, name: '学工与融媒体中心', role: canCreate ? 'manager' : 'viewer' }] };
          else if (p === '/api/album-desktop') data = { albums, groups, sharedAlbums: [], sharedFolders: [], preferences: { pins: [], colors: {} }, scope: { userId: 7, organizationId: 2, unitId: 1 }, workspaceRevision: 1, userRevision: 1, canOrganize: canCreate };
          else if (p === '/api/projects/list') data = { list: albums, total: albums.length, hasMore: false };
          else if (p === '/api/photos') data = { list: [], total: 0, hasMore: false };
          return route.fulfill({ json: data });
        });
        const page = await context.newPage(), errors = [];
        page.on('pageerror', e => errors.push(e.message));
        const suffix = view === 'nested' ? '?folder=parent' : '';
        await page.goto(base + '/' + suffix);
        const folder = page.locator('.acp-collection').first();
        await folder.waitFor();
        await page.locator('.acp-collection img').evaluateAll(imgs => Promise.all(imgs.map(img => img.decode().catch(() => {}))));
        await folder.evaluate(async node => {
          await Promise.allSettled(node.getAnimations({ subtree: true }).map(animation => animation.finished));
        });
        const metrics = await page.evaluate(() => {
          const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
          const card = document.querySelector('.acp-collection[aria-label="测试文件夹"]') || document.querySelector('.acp-collection');
          return {
            has: CSS.supports('selector(:has(*))'), cqi: CSS.supports('width: 1cqi'), dvh: CSS.supports('height: 100dvh'),
            topbar: rect(document.querySelector('.mamage-topbar')),
            controls: [...document.querySelectorAll('.mamage-nav-brand-slot, .mamage-nav-search-group, .mamage-create-album, .mamage-account-group > .glass-settings-slot, .mamage-user-menu')].map(rect),
            card: card && rect(card), previews: [...(card?.querySelectorAll('.acp-fan-cover') || [])].map(rect),
            imageCount: card?.querySelectorAll('img').length || 0,
            loadedImages: [...(card?.querySelectorAll('img') || [])].filter(img => img.complete && img.naturalWidth).length,
            scrollWidth: document.documentElement.scrollWidth,
          };
        });
        const label = `${view}-${width}-${canCreate ? 'admin' : 'viewer'}`;
        if (artifacts) await page.screenshot({ path: path.join(artifacts, `${label}.png`) });
        cases.push({ width, view, canCreate, forceResizeFallback: Boolean(forceResizeFallback), ...metrics });
        const check = (condition, message) => { if (!condition) failures.push(`${label}: ${message}`); };
        check(metrics.controls.length === 4, 'The workspace dock does not duplicate a create action in the header');
        check(metrics.topbar.height <= 48 && metrics.controls.every(r => Math.abs(r.y - metrics.controls[0].y) < 2), 'Account circle wraps onto a second row');
        check(metrics.controls.every(r => r.x >= -1 && r.x + r.width <= width + 1), 'Header exceeds the viewport');
        const create = page.getByRole('button', { name: '新建相册或文件夹', exact: true });
        check(await create.isEnabled() === canCreate, 'The create action in the bottom dock follows workspace permissions');
        if (canCreate) {
          await create.click();
          const dialog = page.getByRole('dialog', { name: '新建', exact: true });
          await dialog.getByRole('textbox', { name: /相册名称/ }).waitFor();
          await dialog.getByRole('button', { name: '取消', exact: true }).click();
          await dialog.waitFor({ state: 'detached' });
        }
        check(metrics.previews.length > 0 && metrics.previews.every(r => r.width > metrics.card.width * .4 && r.width <= metrics.card.width * 1.4 && r.height <= 400), 'Folder previews escape their card');
        check(metrics.loadedImages === metrics.imageCount, 'Preview images must render');
        if (view === 'home') check(metrics.imageCount > 0, 'Photo fixture must render');
        if (view === 'nested') {
          check(await page.locator('.acp-fan-folder').count() > 0, 'Nested folder fixture must render');
          check(await page.locator('.acp-fan-folder-shell').first().evaluate(el =>
            getComputedStyle(el, '::after').backgroundColor !== 'rgba(0, 0, 0, 0)'), 'Folder shell must not lose its background');
        }
        await page.locator('.acp-collection').first().evaluate(card => { card.style.width = '200px'; card.style.maxWidth = '200px'; });
        if (forceResizeFallback || !metrics.cqi) {
          await page.waitForFunction(() => {
            const card = document.querySelector('.acp-collection');
            return Math.abs(card.clientWidth - parseFloat(card.style.getPropertyValue('--acp-card-inline-size'))) < 1;
          });
        }
        const sizes = await page.locator('.acp-collection').first().evaluate(card => ({
          width: card.clientWidth, fallback: parseFloat(card.style.getPropertyValue('--acp-card-inline-size')),
          previews: [...card.querySelectorAll('.acp-fan-cover')].map(el => el.getBoundingClientRect().width),
        }));
        check((metrics.cqi && !forceResizeFallback) || Math.abs(sizes.width - sizes.fallback) < 1, 'Legacy container sizing updates on resize');
        check(sizes.previews.every(w => w < 260), 'Resized previews remain bounded');
        const input = page.locator('.mamage-nav-search-input'); await input.fill('拿话筒的人');
        await input.evaluate(el => Promise.all(el.closest('.mamage-topbar').getAnimations().map(animation => animation.finished)));
        check(await input.evaluate(el => {
          const field = el.getBoundingClientRect();
          const textEnd = field.right - parseFloat(getComputedStyle(el).paddingRight);
          const clear = el.parentElement.querySelector('.mamage-search-clear').getBoundingClientRect();
          const submit = el.parentElement.querySelector('.mamage-search-submit').getBoundingClientRect();
          return clear.width > 0 && submit.width > 0 && textEnd <= clear.left + 1 &&
            clear.right <= submit.left + 1 && submit.right <= field.right + 1;
        }), 'Text leaves room for search and clear buttons');
        check(metrics.scrollWidth <= width + 1, 'Page has horizontal overflow');
        check(errors.length === 0, `Page errors: ${errors.join('; ')}`);
      } finally { await context.close(); }
    }
    const result = { browser: browser.version(), cases, failures };
    if (artifacts) fs.writeFileSync(path.join(artifacts, 'results.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
    assert.deepEqual(failures, []);
  } finally { await close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
