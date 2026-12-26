const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const dist = path.resolve(process.env.MAMAGE_DETAIL_QA_DIST || path.join(__dirname, '../dist'));
const origin = 'http://project-gallery-visibility.fixture';
const actor = { id: 7, activeUnitId: 1, organization_id: 1, role: 'admin', name: '夹具用户',
  permissions: ['projects.view', 'photos.view', 'photos.zip'] };
const photo = (id, photographerId) => ({
  id, projectId: 1, unitId: 1, title: `照片 ${id}`, type: 'normal', aiStatus: 'done',
  url: '/fixture.svg', thumbUrl: '/fixture.svg', width: 320, height: 200, photographerId,
});
const album = { id: 1, name: '可见性夹具', unitId: 1 };
const openingCatalog = { albums: [{ ...album, count: 2, image: '/fixture.svg', previewImages: [] }],
  groups: [], sharedAlbums: [], sharedFolders: [], preferences: { pins: [], colors: {} },
  scope: { userId: actor.id, organizationId: actor.organization_id, unitId: actor.activeUnitId } };
const openingAlbumButton = page => page.getByRole('button', { name: '打开相册 可见性夹具', exact: true });
const isDetailChunk = endpoint => /^\/bundle\.project-detail\.[^.]+\.js$/.test(endpoint);
const card = (page, id) => page.locator(`.detail-photo-item[data-photo-id="${id}"]`);
const visible = (page, value) => page.evaluate(value => window.fixtureVisibility(value), value);

let browser;
before(async () => {
  browser = await chromium.launch({ args: ['--disable-background-networking',
    '--proxy-server=http://127.0.0.1:9', '--host-resolver-rules=MAP * ~NOTFOUND'] });
});
after(async () => { await browser?.close(); });

async function fixture(t, { project, author, media, beforeAsset, operator = actor,
  viewport = { width: 1440, height: 960 } } = {}) {
  const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
  const page = await context.newPage();
  const reads = [], authors = [], errors = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  await page.addInitScript(() => {
    localStorage.setItem('mamage_jwt_token', 'project-gallery-visibility-fixture');
    let state = 'hidden';
    Object.defineProperty(document, 'visibilityState', { get: () => state });
    window.fixtureVisibility = value => {
      state = value;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET') return route.abort();
    const endpoint = url.pathname;
    const response = await media?.(url, route.request());
    if (response) return route.fulfill(response);
    if (endpoint === '/api/users/me') return route.fulfill({ json: operator });
    if (endpoint === '/api/workspaces') return route.fulfill({ json: {
      enabled: true, activeUnitId: 1, units: [{ id: 1, name: '夹具小组', role: 'manager' }],
    } });
    if (endpoint === '/api/projects/1') {
      const cursor = url.searchParams.get('photoCursor');
      reads.push(cursor);
      return route.fulfill(await project(cursor));
    }
    const user = endpoint.match(/^\/api\/users\/(\d+)$/);
    if (user) {
      const id = Number(user[1]);
      authors.push(id);
      await author?.(id);
      return route.fulfill({ json: { name: `摄影者 ${id}` } }).catch(() => {});
    }
    if (endpoint === '/fixture.svg') return route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"/>' });
    if (endpoint.startsWith('/api/')) return route.fulfill({ json: {} });
    const asset = path.join(dist, endpoint === '/' || endpoint === '/demo' ? 'index.html' : endpoint);
    if (!asset.startsWith(dist + path.sep) || !fs.existsSync(asset) || !fs.statSync(asset).isFile()) return route.abort();
    await beforeAsset?.(endpoint);
    return route.fulfill({ path: asset });
  });
  return { page, reads, authors, open: suffix => page.goto(origin + '/?projectId=1' + (suffix || '')) };
}

test('an album click starts one first page while its detail chunk is still loading', async t => {
  const loadingChunk = Promise.withResolvers();
  const allowChunk = Promise.withResolvers();
  t.after(() => allowChunk.resolve());
  const f = await fixture(t, {
    beforeAsset(endpoint) {
      if (!isDetailChunk(endpoint)) return;
      loadingChunk.resolve();
      return allowChunk.promise;
    },
    media(url) {
      if (url.pathname === '/api/album-desktop') return { json: openingCatalog };
    },
    project(cursor) {
      if (!cursor) {
        return { json: { ...album, photos: [{ ...photo(11, 7), photographerName: '夹具' }],
          photoPage: { total: 2, nextCursor: 'next' } } };
      }
      return { json: { id: album.id, photos: [{ ...photo(12, 7), photographerName: '夹具' }],
        photoPage: { total: 2, nextCursor: null } } };
    },
  });
  await f.page.goto(origin);
  const open = openingAlbumButton(f.page);
  await open.hover();
  assert.deepEqual(f.reads, []);
  const received = f.page.waitForResponse(res => new URL(res.url()).pathname === '/api/projects/1', { timeout: 4000 });
  await open.click();
  await loadingChunk.promise;
  // The first response may arrive while the chunk is held, but continuation belongs to the mounted gallery.
  await received;
  assert.deepEqual(f.reads, [null]);
  assert.equal(await card(f.page, 11).count(), 0);
  allowChunk.resolve();
  await card(f.page, 11).waitFor();
  await visible(f.page, 'visible');
  await card(f.page, 12).waitFor();
  assert.deepEqual(f.reads, [null, 'next']);
});

test('leaving an album before the detail chunk mounts cancels the opening request', async t => {
  const allowChunk = Promise.withResolvers();
  const allowPage = Promise.withResolvers();
  t.after(() => { allowChunk.resolve(); allowPage.resolve(); });
  const f = await fixture(t, {
    beforeAsset: endpoint => isDetailChunk(endpoint) ? allowChunk.promise : undefined,
    media: url => url.pathname === '/api/album-desktop' ? { json: openingCatalog } : undefined,
    async project(cursor) {
      assert.equal(cursor, null);
      await allowPage.promise;
      // The browser already cancelled this request after Back.
      return { json: { ...album, photos: [photo(11, 7)], photoPage: { total: 1, nextCursor: null } } };
    },
  });
  await f.page.goto(origin);
  const started = f.page.waitForRequest(req => new URL(req.url()).pathname === '/api/projects/1');
  const failed = f.page.waitForEvent('requestfailed', req => new URL(req.url()).pathname === '/api/projects/1');
  await openingAlbumButton(f.page).click();
  await started;
  await f.page.goBack();
  assert.match((await failed).failure()?.errorText || '', /abort|cancel/i);
  assert.deepEqual(f.reads, [null]);
  await openingAlbumButton(f.page).waitFor();
});

for (const { name, url, demo } of [
  { name: 'search', url: '/?projectId=1&q=fixture-search', demo: false },
  { name: 'read-only demo', url: '/demo?projectId=1', demo: true },
]) {
  test(`a direct ${name} link preserves its original gallery read`, async t => {
    const loadingChunk = Promise.withResolvers();
    const allowChunk = Promise.withResolvers();
    t.after(() => allowChunk.resolve());
    const row = { ...photo(11, 7), photographerName: '夹具' };
    const f = await fixture(t, {
      beforeAsset(endpoint) {
        if (!isDetailChunk(endpoint)) return;
        loadingChunk.resolve();
        return allowChunk.promise;
      },
      project: () => ({ json: { ...album, photos: [row] } }),
      media(url) {
        if (url.pathname === '/api/photos/search') return { json: { list: [row], total: 1 } };
      },
    });
    const firstRead = f.page.waitForRequest(req => new URL(req.url()).pathname === '/api/projects/1');
    const albumSearch = !demo && f.page.waitForRequest(req => {
      const requestUrl = new URL(req.url());
      return requestUrl.pathname === '/api/photos/search' && requestUrl.searchParams.get('projectId') === '1';
    });
    await f.page.goto(origin + url, { waitUntil: 'domcontentloaded' });
    await loadingChunk.promise;
    await f.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(f.reads, []);
    allowChunk.resolve();
    const params = new URL((await firstRead).url()).searchParams;
    assert.equal(params.get('demo'), demo ? '1' : null);
    assert.equal(params.get('photoPageSize'), demo ? null : '96');
    if (albumSearch) assert.equal(new URL((await albumSearch).url()).searchParams.get('q'), 'fixture-search');
    await card(f.page, 11).waitFor();
    assert.deepEqual(f.reads, [null]);
  });
}

test('viewer publishes the current details, discards late responses, and clears denied media', async t => {
  const firstRead = Promise.withResolvers(), lateRead = Promise.withResolvers();
  t.after(() => { firstRead.resolve(); lateRead.resolve(); });
  const rows = [11, 12].map(id => ({ ...photo(id, 7), photographerName: '相册旧署名', description: '相册旧图注' }));
  const requests = [];
  const f = await fixture(t, {
    project: () => ({ json: { ...album, photos: rows } }),
    async media(url, req) {
      const match = /^\/api\/photos\/(11|12)$/.exec(url.pathname);
      if (!match) return;
      assert.equal(req.headers()['x-mamage-unit-id'], '1');
      const id = Number(match[1]);
      const attempt = requests.filter(i => i === id).length + 1;
      requests.push(id);
      if (id === 11 && attempt === 1) await firstRead.promise;
      if (id === 12 && attempt === 1) await lateRead.promise;
      if (attempt >= 2) return { status: id === 11 ? 403 : 404, json: { error: '不可访问' } };
      return { json: { id, title: `复核图题 ${id}`, photographerName: `复核署名 ${id}`,
        description: `复核图注 ${id}`, detailedDescription: null, ocrText: null } };
    },
  });
  const { page } = f;
  await f.open('&photoId=11');
  const viewer = page.getByRole('dialog', { name: '媒体查看器' });
  const image = viewer.locator('.viewer-slide.is-active img');
  const move = name => viewer.getByRole('button', { name, exact: true }).click();
  await image.evaluate(node => node.decode());
  firstRead.resolve();
  await viewer.locator('.viewer-topbar-title').filter({ hasText: '复核图题 11' }).waitFor();
  for (const value of ['复核署名 11', '复核图注 11']) await viewer.getByText(value, { exact: true }).waitFor();
  assert.equal(await viewer.getByText('相册旧图注').count(), 0);
  const pending = page.waitForRequest(req => new URL(req.url()).pathname === '/api/photos/12');
  const canceled = page.waitForEvent('requestfailed', req => new URL(req.url()).pathname === '/api/photos/12');
  await move('下一张');
  await pending;
  await move('上一张');
  assert.match((await canceled).failure()?.errorText || '', /abort|cancel/i);
  const unavailable = viewer.getByRole('status').filter({ hasText: '当前媒体已无法访问' });
  await unavailable.waitFor();
  lateRead.resolve();
  assert.equal(await image.count(), 0);
  assert.equal(await viewer.getByText(/复核图题|旧署名|旧图注/).count(), 0);
  const notFound = page.waitForResponse(res => new URL(res.url()).pathname === '/api/photos/12' && res.status() === 404);
  await move('下一张');
  await notFound;
  await unavailable.waitFor();
  assert.equal(await image.count(), 0);
  assert.deepEqual(requests, [11, 12, 11, 12]);
});

test('an open image renews its expired signature without reusing it or renewing other slides', async t => {
  const signs = [];
  const f = await fixture(t, {
    project: () => ({ json: { ...album, photos: [photo(11, 7), photo(12, 7)] } }),
    media(url) {
      if (url.pathname === '/api/photos/direct-status') return { json: { eligible: true } };
      const id = /^\/api\/photos\/(\d+)\/direct-url$/.exec(url.pathname)?.[1];
      if (id) {
        signs.push(id);
        return { json: { url: `${origin}/signed/${signs.length}.svg`, expiresIn: signs.length === 1 ? 2 : 60 } };
      }
      if (url.pathname.startsWith('/signed/')) return { contentType: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${url.pathname.includes('1.svg') ? 311 : 312}" height="200"/>` };
    },
  });
  const { page } = f;
  await page.clock.setFixedTime(new Date());
  await f.open('&photoId=11');
  const source = number => page.waitForFunction(n => {
    const image = document.querySelector('.viewer-slide.is-active img');
    return image?.currentSrc.endsWith(`/signed/${n}.svg`) && image.naturalWidth === 310 + n;
  }, number);
  await source(1);
  await page.clock.setFixedTime(new Date(Date.now() + 3000));
  await visible(page, 'visible');
  await source(2);
  assert.deepEqual(signs, ['11', '11']);
});

for (const mobile of [false, true]) {
  test(`publication checks follow the visible ${mobile ? 'mobile' : 'desktop'} inspector and drop removed matches`, async t => {
    const requests = { detail: 0, matches: 0 };
    let linked = true;
    const actorWithArticles = { ...actor, permissions: [...actor.permissions, 'ai.generate'] };
    const f = await fixture(t, {
      operator: actorWithArticles, ...(mobile && { viewport: { width: 390, height: 844 } }),
      project: () => ({ json: { ...album, photos: [photo(11, 7)] } }),
      media(url) {
        const endpoint = url.pathname;
        if (endpoint === '/api/photos/11') {
          requests.detail++;
          return { json: photo(11, 7) };
        }
        if (endpoint.endsWith('/albums/1/articles')) return { json: {
          articles: [{ id: 5, title: '离线刊用报道', url: 'https://report.fixture/story', state: 'linked' }],
        } };
        if (endpoint.endsWith('/albums/1/article-photos')) {
          requests.matches++;
          return { json: { matches: [{ id: 5, state: 'ready', photoIds: linked ? [11] : [] }] } };
        }
      },
    });
    const { page } = f;
    await f.open('&photoId=11');
    await visible(page, 'visible');
    const viewer = page.getByRole('dialog', { name: '媒体查看器' });
    const publications = viewer.getByRole('region', { name: '这张照片的刊用线索' });
    const move = name => viewer.getByRole('button', { name, exact: true }).click();
    const image = viewer.locator('.viewer-slide.is-active img');
    await image.waitFor();
    if (mobile) {
      assert.deepEqual(requests, { detail: 0, matches: 0 });
      await move('显示信息');
      await move('查找刊用报道');
    }
    await publications.getByRole('button', { name: /离线刊用报道/ }).waitFor();
    const previous = { ...requests };
    linked = false;
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/albums/1/article-photos'));
    if (mobile) {
      await move('隐藏信息');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.deepEqual(requests, previous);
      await move('显示信息');
    } else {
      await move('关闭');
      await card(page, 11).locator('.detail-photo-open').click();
    }
    await publications.waitFor({ state: 'hidden' });
    await refreshed;
    assert.equal(await publications.count(), 0);
    assert.equal(requests.matches, previous.matches + 1);
  });
}

test('viewer reuses a live signature, renews after expiry and drops the source on revocation', async t => {
  const signed = [], hits = [], proxyHits = [];
  let expired = false;
  let revoked = false;
  const svg = width => ({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="200"/>` });
  const rows = [11, 12].map(id => ({ ...photo(id, 7), photographerName: '原有署名',
    url: `/api/image/${id}.svg`, thumbUrl: `/api/image/${id}.svg` }));
  const f = await fixture(t, {
    project: () => ({ json: { ...album, photos: rows } }),
    media(url, request) {
      if (url.pathname === '/api/photos/direct-status') return { json: { eligible: true } };
      const signer = /^\/api\/photos\/(\d+)\/direct-url$/.exec(url.pathname);
      if (signer) {
        assert.equal(request.headers()['x-mamage-unit-id'], '1');
        const id = Number(signer[1]);
        signed.push(id);
        if (revoked && id === 11) return { status: 403, json: { error: 'revoked' } };
        return { json: { url: `${origin}/signed/${id}-${signed.length}.svg`, expiresIn: 60 } };
      }
      if (url.pathname.startsWith('/signed/')) {
        hits.push(url.pathname);
        const rejected = expired && ['/signed/11-1.svg', '/signed/11-3.svg'].includes(url.pathname);
        return rejected ? { status: 403 } : svg(url.pathname.includes('11-') ? 311 : 312);
      }
      if (url.pathname.startsWith('/api/image/')) {
        proxyHits.push(url.pathname);
        return revoked && url.pathname.includes('11') ? { status: 403 } : svg(url.pathname.includes('11') ? 211 : 212);
      }
    },
  });
  const { page } = f;
  const now = new Date();
  await page.clock.setFixedTime(now);
  await f.open('&photoId=11');
  await visible(page, 'visible');
  const viewer = page.getByRole('dialog', { name: '媒体查看器' });
  const move = name => viewer.getByRole('button', { name, exact: true }).click();
  const image = (suffix, width) => page.waitForFunction(({ suffix, width }) => {
    const node = document.querySelector('.viewer-slide.is-active img.viewer-carousel-img');
    return node?.currentSrc.endsWith(suffix) && node.complete && node.naturalWidth === width;
  }, { suffix, width }, { timeout: 3500 });
  await image('/signed/11-1.svg', 311);
  await move('下一张');
  await image('/signed/12-2.svg', 312);
  const beforeReuse = proxyHits.filter(url => url === '/api/image/11.svg').length;
  await move('上一张');
  await image('/signed/11-1.svg', 311);
  assert.deepEqual(signed, [11, 12]);
  assert.equal(proxyHits.filter(url => url === '/api/image/11.svg').length, beforeReuse);
  await move('下一张');
  await image('/signed/12-2.svg', 312);
  const oldHits = hits.filter(url => url === '/signed/11-1.svg').length;
  expired = true;
  await page.clock.setFixedTime(new Date(now.getTime() + 61_000));
  const rejected = page.waitForResponse(response => response.url().endsWith('/signed/11-3.svg') && response.status() === 403);
  await move('上一张');
  await rejected;
  await image('/api/image/11.svg', 211);
  assert.deepEqual(signed, [11, 12, 11]);
  assert.equal(hits.filter(url => url === '/signed/11-1.svg').length, oldHits);
  await move('下一张');
  await image('/signed/12-4.svg', 312);
  await move('上一张');
  await image('/signed/11-5.svg', 311);
  assert.equal(hits.filter(url => url === '/signed/11-3.svg').length, 1);
  await move('下一张');
  await image('/signed/12-4.svg', 312);
  const renewedHits = hits.filter(url => url === '/signed/11-5.svg').length;
  revoked = true;
  await page.clock.setFixedTime(new Date(now.getTime() + 122_000));
  await move('上一张');
  await viewer.getByRole('status').filter({ hasText: '当前媒体已无法访问' }).waitFor();
  assert.equal(await viewer.locator('.viewer-slide img, .viewer-slide video').count(), 0);
  assert.equal(hits.filter(url => url === '/signed/11-5.svg').length, renewedHits);
});

for (const variant of ['playback', 'original']) {
  test(`a failed signed ${variant} video falls back to the matching video proxy`, async t => {
    const video = fs.readFileSync(path.join(__dirname, 'fixtures/video-1s.webm'));
    const variants = [], hits = [];
    const signedPath = `/signed/${variant}.webm`;
    const row = { ...photo(11, 7), type: 'video', photographerName: '原有署名',
      url: '/api/image/original.webm', playbackUrl: variant === 'playback' ? '/api/image/playback.webm' : '/fixture.svg' };
    const f = await fixture(t, {
      project: () => ({ json: { ...album, photos: [row] } }),
      media(url) {
        if (url.pathname === '/api/photos/direct-status') return { json: { eligible: true } };
        if (url.pathname === '/api/photos/11/direct-url') {
          variants.push(url.searchParams.get('variant'));
          return { json: { url: origin + signedPath, expiresIn: 60 } };
        }
        if (url.pathname === signedPath) {
          hits.push(url.pathname);
          return { status: 403 };
        }
        if (url.pathname === `/api/image/${variant}.webm`) return { contentType: 'video/webm', body: video };
        if (url.pathname === '/api/image/original.webm') return { status: 404 };
      },
    });
    await f.open('&photoId=11');
    await visible(f.page, 'visible');
    await f.page.waitForFunction(variant => {
      const node = document.querySelector('.viewer-slide video');
      return node?.currentSrc.endsWith(`/api/image/${variant}.webm`) && node.readyState >= 1 &&
        performance.getEntriesByName(location.origin + `/signed/${variant}.webm`).length === 1;
    }, variant, { timeout: 3500 });
    assert.deepEqual(variants, [variant]);
    assert.deepEqual(hits, [signedPath]);
  });
}

test('hidden tabs stop before each continuation and resume the same cursor and deep link', { timeout: 15000 }, async t => {
  const middleRequested = Promise.withResolvers();
  const middle = Promise.withResolvers();
  t.after(() => middle.resolve());
  const rows = [11, 12, 13].map(id => ({ ...photo(id, 7), photographerName: '原有署名' }));
  const f = await fixture(t, { async project(cursor) {
    if (!cursor) return { json: { ...album, photos: [rows[0]], photoPage: { total: 3, nextCursor: 'middle' } } };
    if (cursor === 'middle') {
      middleRequested.resolve();
      await middle.promise;
      return { json: { id: 1, photos: [rows[1]], photoPage: { total: 3, nextCursor: 'last' } } };
    }
    assert.equal(cursor, 'last');
    return { json: { id: 1, photos: [rows[2]], photoPage: { total: 3, nextCursor: null, orderedIds: [11, 12, 13] } } };
  } });
  await f.open('&focusPhotoId=13');
  await card(f.page, 11).waitFor();
  assert.deepEqual(f.reads, [null]);
  assert.equal(await f.page.getByRole('button', { name: '选择', exact: true }).count(), 0);
  await visible(f.page, 'visible');
  await middleRequested.promise;
  await visible(f.page, 'hidden');
  const delivered = f.page.waitForResponse(response => new URL(response.url()).searchParams.get('photoCursor') === 'middle');
  middle.resolve();
  await delivered;
  assert.equal(await card(f.page, 13).count(), 0);
  assert.deepEqual(f.reads, [null, 'middle']);
  await visible(f.page, 'visible');
  await card(f.page, 13).and(f.page.locator('.is-photo-focused')).waitFor();
  assert.deepEqual(f.reads, [null, 'middle', 'last']);
  await f.page.getByRole('button', { name: '选择', exact: true }).waitFor();
});

test('a denied continuation clears the authorized preview even if the tab is hidden again', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  t.after(() => reply.resolve());
  const f = await fixture(t, { async project(cursor) {
    if (!cursor) return { json: { ...album, photos: [photo(11, 7)], photoPage: { total: 2, nextCursor: 'next' } } };
    started.resolve();
    await reply.promise;
    return { status: 403, json: { message: '夹具已撤权' } };
  } });
  await f.open();
  await card(f.page, 11).waitFor();
  assert.deepEqual(f.reads, [null]);
  await visible(f.page, 'visible');
  await started.promise;
  await visible(f.page, 'hidden');
  reply.resolve();
  await f.page.getByRole('alert').filter({ hasText: '相册已移除或你已无权查看' }).first().waitFor();
  await card(f.page, 11).waitFor({ state: 'detached' });
  assert.deepEqual(f.reads, [null, 'next']);
  assert.deepEqual(f.authors, []);
});

test('leaving a paused album discards its pending continuation', async t => {
  const f = await fixture(t, { project: cursor => {
    assert.equal(cursor, null);
    return { json: { ...album, photos: [photo(11, 7)], photoPage: { total: 2, nextCursor: 'next' } } };
  } });
  await f.open();
  await card(f.page, 11).waitFor();
  await f.page.getByRole('button', { name: '返回上一页', exact: true }).first().click();
  await f.page.waitForURL(url => !url.searchParams.has('projectId'));
  await card(f.page, 11).waitFor({ state: 'detached' });
  await visible(f.page, 'visible');
  assert.deepEqual(f.reads, [null]);
  assert.deepEqual(f.authors, []);
});

test('name lookup starts when visible, pauses between batches and preserves uploader filtering', { timeout: 15000 }, async t => {
  const firstBatch = Promise.withResolvers();
  const releaseAuthors = Promise.withResolvers();
  t.after(() => releaseAuthors.resolve());
  const rows = [7, 8, 9, 10, 11].map((owner, i) => photo(i + 11, owner));
  const f = await fixture(t, { project: () => ({ json: { ...album, photos: rows, photoPage: { total: 5, nextCursor: null } } }),
    async author(id) {
      if (id === 10) firstBatch.resolve();
      if (id < 11) await releaseAuthors.promise;
    } });
  await f.open();
  await card(f.page, 11).waitFor();
  await f.page.getByRole('button', { name: '打开功能', exact: true }).click();
  await f.page.getByRole('checkbox', { name: '只看我上传的' }).press('Space');
  await card(f.page, 12).waitFor({ state: 'detached' });
  assert.deepEqual(f.authors, []);
  await visible(f.page, 'visible');
  await firstBatch.promise;
  await visible(f.page, 'hidden');
  releaseAuthors.resolve();
  await f.page.waitForTimeout(350);
  assert.deepEqual(f.authors.slice().sort((a, b) => a - b), [7, 8, 9, 10]);
  await visible(f.page, 'visible');
  await card(f.page, 11).getByText('摄影者 7', { exact: true }).waitFor();
  assert.equal(await card(f.page, 12).count(), 0);
  await f.page.getByRole('button', { name: '打开功能', exact: true }).click();
  await f.page.getByRole('checkbox', { name: '只看我上传的' }).press('Space');
  await card(f.page, 15).getByText('摄影者 11', { exact: true }).waitFor();
  assert.deepEqual(f.authors.slice().sort((a, b) => a - b), [7, 8, 9, 10, 11]);
});
