const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createRequire } = require('node:module');
const { before, after, test } = require('node:test');
const runtime = createRequire(path.resolve(__dirname, '../../server/package.json'));
const { chromium } = runtime('playwright');
const sharp = runtime('sharp');

const dist = path.resolve(process.env.MAMAGE_SIMILARITY_QA_DIST || path.join(__dirname, '../dist'));
const width = Number(process.env.MAMAGE_SIMILARITY_QA_WIDTH || 1440);
const sourceId = 9001, crossId = 9002, keyword = '现场筛选';
const makeAlbum = (projectId, firstId, name) => {
  const images = Array.from({ length: 130 }, (_, index) => {
    const id = firstId + index;
    return { id, projectId, title: `${name} ${index + 1}`, type: 'normal', aiStatus: 'skipped',
      unitId: 1, photographerId: 7, width: 320, height: 240, url: `/api/image/${id}.jpg`, thumbUrl: `/api/image/${id}.jpg` };
  });
  return { id: projectId, adminId: 7, unitId: 1, name, count: images.length, images };
};
const source = makeAlbum(sourceId, 1000, '当前相册');
const cross = makeAlbum(crossId, 2000, '另一相册');
const [matching] = source.images;
const late = source.images[120], other = cross.images[120];
const members = [matching, late, other];
const missingId = 9999;
const expectedHref = (projectId, photoId) => `/?projectId=${projectId}&focusPhotoId=${photoId}`;
let browser, server, base, picture;

before(async () => {
  const index = path.join(dist, 'index.html');
  assert.ok(fs.existsSync(index), `Missing browser build: ${index}`);
  picture = await sharp({ create: { width: 320, height: 240, channels: 3, background: '#638d83' } }).jpeg().toBuffer();
  browser = await chromium.launch();
  server = http.createServer((req, res) => {
    const file = path.join(dist, new URL(req.url, 'http://fixture').pathname);
    const target = file.startsWith(dist + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : index;
    const mime = { '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
    res.setHeader('Content-Type', mime[path.extname(target)] || 'text/html');
    fs.createReadStream(target).pipe(res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function withSimilarity(run) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  const writes = [], errors = [];
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  try {
    await context.addInitScript(origin => {
      if (location.origin === origin) localStorage.setItem('mamage_jwt_token', 'isolated-similarity-fixture');
    }, base);
    await context.route('**/*', route => {
      const req = route.request(), url = new URL(req.url()), endpoint = url.pathname;
      if (url.origin !== base) return route.abort();
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method())) { writes.push(endpoint); return route.abort(); }
      if (!endpoint.startsWith('/api/')) return route.continue();
      const send = json => route.fulfill({ json });
      if (endpoint.startsWith('/api/image/')) return route.fulfill({ contentType: 'image/jpeg', body: picture });
      if (endpoint === '/api/users/me') return send({ id: 7, role: 'admin', name: '验收', activeUnitId: 1,
        photoDeleteScope: 'unit', permissions: ['projects.view', 'photos.view', 'photos.delete'] });
      if (endpoint === '/api/workspaces') return send({ enabled: true, activeUnitId: 1, units: [{ id: 1, name: '测试', role: 'manager' }] });
      if (endpoint === `/api/projects/${sourceId}`) return send(source);
      if (endpoint === `/api/projects/${crossId}`) return send(cross);
      if (endpoint === '/api/photos/search') {
        const { projectId, ...legacyMeta } = matching;
        return send({ list: [legacyMeta], total: 1, hasMore: false, search: { scope: { type: 'album', id: String(projectId) } } });
      }
      if (endpoint === '/api/similarity/groups/simple') return send({ groups: [[...members.map(photo => photo.id), missingId]] });
      if (endpoint === `/api/photos/${late.id}`) return send(late);
      if (endpoint === `/api/photos/${other.id}`) {
        const { projectId, ...meta } = other;
        return send({ ...meta, project_id: projectId });
      }
      if (endpoint === `/api/photos/${missingId}`) return route.fulfill({ status: 404, json: { error: 'photo not found' } });
      return send([]);
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const sourceUrl = new URL(`/?projectId=${sourceId}`, base);
    sourceUrl.searchParams.set('q', keyword);
    await page.goto(sourceUrl.href);
    const gallery = page.locator('.detail-gallery--search [data-photo-id]');
    const filteredIds = () => gallery.evaluateAll(cards => cards.map(card => card.dataset.photoId));
    await gallery.first().waitFor();
    assert.deepEqual(await filteredIds(), [String(matching.id)]);
    const dock = page.getByRole('navigation', { name: '相册底部操作', exact: true });
    await dock.getByRole('button', { name: '打开功能', exact: true }).click();
    await page.getByRole('button', { name: '查看相似照片', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '相似照片分组', exact: true });
    await dialog.getByText(other.title, { exact: true }).waitFor();

    const card = photo => dialog.locator('.similarity-thumb').filter({ has: page.getByText(photo.title, { exact: true }) });
    const previewLink = photo => card(photo).getByRole('link', { name: `打开照片 ${photo.title}`, exact: true });
    const locateLink = photo => card(photo).getByRole('link', { name: `打开原册并定位 ${photo.title}`, exact: true });
    const assertSource = async () => {
      assert.equal(page.url(), sourceUrl.href);
      assert.deepEqual(await filteredIds(), [String(matching.id)]);
      assert.ok(await dialog.isVisible());
      assert.equal(await page.locator('.viewer-overlay.is-open').count(), 0);
    };
    const assertOpensAndLocates = async (activate, photo) => {
      const [target] = await Promise.all([context.waitForEvent('page', { timeout: 5000 }), activate()]);
      try {
        await target.waitForURL(base + expectedHref(photo.projectId, photo.id), { timeout: 5000 });
        const focused = target.locator(`.detail-photo-item.is-photo-focused[data-photo-id="${photo.id}"]`);
        await focused.waitFor({ timeout: 6000 });
        await target.waitForFunction(id => {
          const card = document.querySelector(`[data-photo-id="${id}"].is-photo-focused`);
          const rect = card?.getBoundingClientRect();
          return document.activeElement === card && rect.top >= 0 && rect.bottom <= innerHeight;
        }, photo.id, { timeout: 5000 });
        if (photo !== matching) assert.ok(await target.evaluate(() => scrollY > 500), 'Photos beyond the first batch must scroll into view');
        assert.equal(await target.locator('.viewer-overlay.is-open').count(), 0);
      } finally { await target.close(); }
      await assertSource();
    };
    await run({ page, context, dialog, card, previewLink, locateLink, assertSource, assertOpensAndLocates });
    assert.deepEqual(errors, []);
    assert.deepEqual(writes, []);
  } finally { await context.close(); }
}

test('native thumbnail links retain same-album previews and target the owning album in a new tab', async () => {
  await withSimilarity(async ({ page, previewLink, assertOpensAndLocates }) => {
    const viewer = page.getByRole('dialog', { name: '媒体查看器' });
    assert.equal(await previewLink(other).getAttribute('href'), expectedHref(crossId, other.id));
    await assertOpensAndLocates(() => previewLink(matching).click({ modifiers: ['ControlOrMeta'] }), matching);
    await assertOpensAndLocates(() => previewLink(other).click({ button: 'middle' }), other);
    await previewLink(matching).click();
    await viewer.waitFor();
    await viewer.getByRole('button', { name: '关闭', exact: true }).click();
    assert.equal(new URL(page.url()).searchParams.get('q'), keyword);
  });
});

test('explicit locate links work by click, Tab and Enter and preserve batch selection', async () => {
  await withSimilarity(async ({ page, context, dialog, card, previewLink, locateLink, assertSource, assertOpensAndLocates }) => {
    const link = locateLink(matching);
    assert.ok(await link.isVisible(), 'A filtered, already-loaded photo must expose a dedicated locate link');
    assert.equal(await link.getAttribute('target'), '_blank');
    assert.equal(await card({ title: `#${missingId}` }).getByRole('link').count(), 0);
    await assertOpensAndLocates(() => link.click(), matching);
    await previewLink(late).focus();
    await page.keyboard.press('Tab');
    assert.ok(await locateLink(late).evaluate(anchor => document.activeElement === anchor));
    await assertOpensAndLocates(() => page.keyboard.press('Enter'), late);

    await dialog.getByRole('button', { name: '批量选择', exact: true }).click();
    const thumb = card(matching).getByRole('button', { name: `选择照片 ${matching.title}`, exact: true });
    const checkbox = card(matching).getByRole('checkbox');
    await thumb.press('Space');
    assert.equal(await thumb.getAttribute('aria-pressed'), 'true');
    assert.ok(await checkbox.isChecked());
    assert.equal(context.pages().length, 1);
    await assertSource();
    await assertOpensAndLocates(() => locateLink(other).click(), other);
    assert.ok(await checkbox.isChecked());
    assert.ok(await dialog.getByRole('button', { name: '取消选择', exact: true }).isVisible());
    await checkbox.press('Space');
    assert.equal(await thumb.getAttribute('aria-pressed'), 'false');
    assert.equal(context.pages().length, 1);
  });
});
