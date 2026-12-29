const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://127.0.0.1:41732';
const projectId = 9001;
const legacyId = 9002;
const unitId = 7;
const total = 1200;
const pageStarts = [0, 96, 608, 1120, total];
const firstId = 10001;
const targetId = 11195;
const otherId = 22001;
const accessMessage = { 403: '夹具工作区已撤销相册权限', 404: '夹具相册已从工作区移除' };
const photo = (albumId, id, timelineSectionId = null) => ({
  id, projectId: albumId, unitId, timelineSectionId, title: `夹具照片 ${id}`, type: 'normal',
  url: '/fixture-photo.svg', thumbUrl: '/fixture-photo.svg', width: 640, height: 480,
  photographerId: 23, photographerName: '夹具摄影师', aiStatus: 'done',
});
const photos = Array.from({ length: total }, (_, offset) => photo(projectId, firstId + offset, offset < 600 ? 31 : 32));
const project = {
  id: projectId, projectName: '跨页验收相册', unitId, count: total, timelineEnabled: true,
  timelineSections: [{ id: 31, name: '签到', sortOrder: 0 }, { id: 32, name: '交流', sortOrder: 1 }],
};
const legacy = {
  id: legacyId, projectName: '旧服务相册', unitId, count: 3,
  photos: [otherId, otherId + 1, otherId + 2].map(id => photo(legacyId, id)),
};
const cursors = pageStarts.slice(1, -1).map(offset => String(photos[offset - 1].id));
const projectPage = index => ({
  ...(index ? { id: projectId } : project),
  photos: photos.slice(pageStarts[index], pageStarts[index + 1]),
  photoPage: { total, nextCursor: cursors[index] ?? null },
});

let browser, assets, html;
before(async () => {
  const { build } = await import('vite');
  const input = path.join(root, 'src/project-gallery-browser-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'project-gallery-browser-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import { createAppRoot } from './createAppRoot';
          import ProjectDetail from './ProjectDetail';
          import AlbumPhotoWindow from './AlbumPhotoWindow';
          import useAlbumSelection from './useAlbumSelection';
          import useProjectDetailGallery from './useProjectDetailGallery';
          import useNavigation from './useNavigation';
          import { navigate } from './utils/navigation';
          import { setPermissions } from './permissions/permissionStore';
          import { bindTabWorkspace, setToken } from './services/sessionToken';
          import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
          import './ui/liquidGlassKit.css';
          import './global.css';
          import './ui/navigation.css';
          import './ui/darkTheme.css';
          const user = { id: 23, role: 'editor', name: '夹具用户', activeUnitId: ${unitId},
            permissions: ['photos.view', 'photos.zip', 'projects.view'] };
          setToken('isolated-project-gallery-fixture');
          bindTabWorkspace(workspaceHeaders(${unitId}));
          const batchUser = {...user, photoDeleteScope: 'unit', permissions: [...user.permissions, 'photos.delete']};
          setPermissions(new URLSearchParams(location.search).has('batch') ? batchUser.permissions : user.permissions);
          const noop = () => {};
          function GalleryState({ id, query }) {
            const gallery = useProjectDetailGallery({ projectId: id, galleryUnitId: ${unitId}, searchKeywordTrimmed: query,
              rememberAlbumPhotos: noop, beforePublish: noop, beforeReadSettles: noop });
            const first = gallery.photoMetas.findIndex(photo => Number(photo.id) === ${firstId});
            return <>
              <output data-state>{JSON.stringify({ phase: gallery.galleryPhase, count: gallery.photoMetas.length,
                first: first < 0 ? null : [gallery.photoMetas[first].title, gallery.images[first]],
                hasRemoved: gallery.photoMetas.some(photo => Number(photo.id) === ${firstId + 1}) })}</output>
              <button onClick={() => gallery.reconcileGalleryRows([${firstId}], photo =>
                ({ ...photo, title: '本地已保存', thumbSrc: '/updated-thumb.svg' }))}>保存本地修改</button>
              <button onClick={() => gallery.reconcileGalleryRows([${firstId + 1}], () => null)}>删除本地照片</button>
              <button onClick={() => navigate('/?projectId=' + id + '&hook=1')}>查看整册</button>
            </>;
          }
          const recordId = row => row.id;
          function WindowProbe() {
            const [rows, setRows] = React.useState(() => Array.from({ length: 2000 }, (_, i) => ({ id: i + 1 })));
            const items = React.useMemo(() => rows.map((row, idx) => ({ src: 'shared', idx })), [rows]);
            const { selectedMap, toggleSelection } = useAlbumSelection(rows, recordId);
            const renderItem = React.useCallback((src, idx) => {
              window.cardCalls++;
              const { id, title } = rows[idx];
              return <div key={id} data-photo-id={id} className="detail-photo-item">
                <button draggable aria-pressed={!!selectedMap[idx]} onClick={() => toggleSelection([idx])}>
                  {title || id}
                </button>
              </div>;
            }, [rows, selectedMap, toggleSelection]);
            return <>
              <button onClick={() => setRows(old => [{ id: 2001 }, ...old.map(row =>
                row.id === 1 ? { ...row, title: '已刷新' } : row)])}>刷新列表</button>
              <div style={{ display: 'grid', width: '100%', maxWidth: 990, gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 10 }}>
                <AlbumPhotoWindow items={items} keyForIndex={idx => rows[idx].id}
                  renderItem={renderItem} className="album-photo-window--flat" />
              </div>
            </>;
          }
          function Fixture() {
            const route = useNavigation();
            const params = new URL(route.url, location.origin).searchParams;
            const id = Number(params.get('projectId'));
            if (params.has('windowProbe')) return <WindowProbe />;
            if (params.has('hook')) return <GalleryState key={id} id={id} query={params.get('q') || ''} />;
            return <>
              <button type="button" onClick={() => navigate('/?projectId=${legacyId}')}>切换到旧服务相册</button>
              <ProjectDetail key={id} projectId={id} shareUnitId={${unitId}}
                currentUser={params.has('batch') ? batchUser
                  : params.has('articles') ? {...user, permissions: [...user.permissions, 'ai.generate']} : user}
                galleryMode={params.get('layout') || undefined} />
            </>;
          }
          createAppRoot().render(<Fixture />);
        `;
      },
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const entry = output.find(asset => asset.isEntry);
  const css = output.filter(asset => asset.fileName.endsWith('.css'))
    .map(asset => `<link rel="stylesheet" href="/${asset.fileName}">`).join('');
  html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    ${css}<div id="root"></div><script type="module" src="/${entry.fileName}"></script>`;
  assets = new Map(output.map(asset => ['/' + asset.fileName, asset]));
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); });

async function within(promise, message, timeout = 4000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

async function fixture(t, denial = null, { size = total, timeline = true, thumbnailNetwork = false, timelineJump = false, mobile = false, batchSearchSize = 0 } = {}) {
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 820 },
    isMobile: mobile, hasTouch: mobile, reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  const gate = Promise.withResolvers();
  const continuation = Promise.withResolvers();
  const abort = Promise.withResolvers();
  const lateReply = Promise.withResolvers();
  const releaseThumbnails = Promise.withResolvers();
  const continuationSearch = Promise.withResolvers();
  const releaseSearch = Promise.withResolvers();
  const batchRequests = { searchPages: [], summary: [], archive: [], delete: [] };
  const requests = [], errors = [], writes = [];
  const networkOrder = [];
  let link = Promise.resolve();
  const transfer = async (label, ms) => {
    networkOrder.push(label);
    link = link.then(() => new Promise(resolve => setTimeout(resolve, ms)));
    await link;
  };
  t.after(async () => {
    gate.resolve();
    releaseSearch.resolve();
    releaseThumbnails.resolve();
    await context.close();
    assert.deepEqual(errors, [], '浏览器无未捕获异常');
    assert.deepEqual(writes, [], '图库操作不应写入 API');
  });
  await context.routeWebSocket('**/*', socket => socket.close());
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (batchSearchSize && req.method() === 'POST') {
      if (url.pathname === '/api/photos/video-downloads/summary') {
        const ids = req.postDataJSON().photoIds.map(Number);
        batchRequests.summary.push(ids);
        return route.fulfill({ json: { items: ids.map(id => ({ id, name: `${id}.jpg`, size: 10 })),
          zipName: 'fixture.zip', mediaCounts: { photos: ids.length, videos: 0 } } });
      }
      if (url.pathname === '/api/photos/zip-ticket') {
        batchRequests.archive.push(req.postDataJSON().photoIds.map(Number));
        return route.fulfill({ json: { ticket: 'album-selection-fixture' } });
      }
      if (url.pathname === '/api/photos/delete') {
        const { photoIds } = req.postDataJSON();
        batchRequests.delete.push(photoIds.map(Number));
        return route.fulfill({ json: { deletedIds: photoIds } });
      }
    }
    if (req.method() !== 'GET') {
      writes.push(req.method() + ' ' + url.pathname);
      return route.abort();
    }
    const pathname = url.pathname;
    if (pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    const asset = assets.get(pathname);
    if (asset) return route.fulfill({
      contentType: pathname.endsWith('.css') ? 'text/css' : 'application/javascript',
      body: asset.code || asset.source,
    });
    if (pathname === '/fixture-photo.svg') return route.fulfill({
      contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"/>',
    });
    const thumb = pathname.match(/^\/priority-(\d+)\.svg$/);
    if (thumb) {
      const offset = Number(thumb[1]) - firstId;
      if (offset >= 0 && offset < 6) {
        if (thumbnailNetwork === 'stall') await releaseThumbnails.promise;
        else await transfer(`thumb-${offset}`, 15);
      }
      if (offset === 0) return route.fulfill({ status: 404 });
      return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"/>' });
    }
    const match = pathname.match(/^\/api\/projects\/(9001|9002)$/);
    if (match) {
      const id = Number(match[1]);
      const cursor = url.searchParams.get('photoCursor');
      const read = { id, cursor, size: url.searchParams.get('photoPageSize'),
        includeFaces: url.searchParams.get('includeFaces'), workspace: req.headers()['x-mamage-unit-id'] };
      requests.push(read);
      if (id === legacyId) return route.fulfill({ json: legacy });
      if (size !== total) {
        const start = cursor ? Number(cursor) - firstId + 1 : 0;
        const end = Math.min(size, start + (cursor ? 512 : 96));
        if (timelineJump && start === 96) {
          continuation.resolve(read);
          await gate.promise;
        }
        const timelineSections = !timeline ? [] : timelineJump ? [
          ...Array.from({ length: 8 }, (_, index) => ({ id: 31 + index, name: `环节 ${index + 1}`, sortOrder: index })),
          { id: 40, name: '空环节', sortOrder: 8 },
        ] : project.timelineSections;
        return route.fulfill({ json: {
          ...(cursor ? { id } : { ...project, count: size, timelineEnabled: timeline, timelineSections }),
          photos: Array.from({ length: end - start }, (_, offset) => {
            const index = start + offset;
            const section = timelineJump ? (index === size - 1 ? null : 31 + Math.floor(index / 500))
              : timeline ? (index < size / 2 ? 31 : 32) : null;
            const row = photo(id, firstId + index, section);
            return timelineJump && index >= 500 && index < 1000 ? { ...row, type: 'video' } : row;
          }),
          photoPage: { total: size, nextCursor: end < size ? String(firstId + end - 1) : null },
        } });
      }
      if (!cursor) {
        const first = projectPage(0);
        if (thumbnailNetwork) {
          first.timelineEnabled = false;
          first.timelineSections = [];
          first.photos = first.photos.map(item => ({ ...item, thumbUrl: `/priority-${item.id}.svg` }));
        }
        return route.fulfill({ json: first });
      }
      const index = cursors.indexOf(cursor) + 1;
      if (!index) return route.fulfill({ status: 400, json: { error: 'INVALID_PHOTO_CURSOR' } });
      if (index !== 1) return route.fulfill({ json: projectPage(index) });
      if (thumbnailNetwork === true) await transfer('continuation', 240);
      continuation.resolve(read);
      await gate.promise;
      try {
        await route.fulfill(denial
          ? { status: denial, json: { message: accessMessage[denial] } }
          : { json: projectPage(index) });
      } catch (error) {
        // Chromium may dispose the intercepted request as soon as the page aborts it.
        if (!/aborted|cancel|handled|closed|invalid interception|not found|no resource/i.test(error.message)) throw error;
      } finally { lateReply.resolve(); }
      return;
    }
    if (pathname === '/api/photos/search') {
      let data = { list: photos.slice(0, 2), total: 2, hasMore: false };
      if (batchSearchSize) {
        const number = Number(url.searchParams.get('page') || 1);
        batchRequests.searchPages.push(number);
        assert.equal(url.searchParams.get('projectId'), String(projectId));
        assert.equal(req.headers()['x-mamage-unit-id'], String(unitId));
        if (number === 2) {
          continuationSearch.resolve();
          await releaseSearch.promise;
          data = { list: [photos[batchSearchSize]], total: batchSearchSize + 1, hasMore: false };
        } else {
          const video = { ...photos[1], type: 'video', mediaType: 'video', url: '/fixture-video.mp4' };
          data = { list: [photos[0], video, ...photos.slice(2, batchSearchSize)], total: batchSearchSize + 1, hasMore: true };
        }
      }
      return route.fulfill({ contentType: 'application/x-ndjson', body:
        JSON.stringify({ type: 'results', data }) + '\n' + JSON.stringify({ type: 'complete', data }) + '\n' });
    }
    if (pathname === '/api/photos') return route.fulfill({ json: { list: [], total: 0 } });
    if (pathname === '/api/activity-assets/albums/9001/articles') return route.fulfill({ json: {
      articles: [{ id: 51, title: '夹具报道', url: 'https://report.fixture/51', state: 'linked' }],
    } });
    if (pathname === '/api/activity-assets/albums/9001/article-photos') return route.fulfill({ json: {
      matches: [{ id: 51, state: 'ready', photoIds: [firstId + 2500] }],
    } });
    if (pathname.startsWith('/api/')) return route.fulfill({ json: {} });
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7500);
  page.on('pageerror', error => errors.push(error.message));
  page.on('requestfailed', req => {
    const url = new URL(req.url());
    if (url.pathname === '/api/projects/' + projectId && url.searchParams.get('photoCursor') === cursors[0]) {
      abort.resolve(req.failure()?.errorText);
    }
  });

  const cards = page.locator('.detail-gallery .detail-photo-item[data-photo-id]');
  return {
    page, cards, requests, networkOrder, batchRequests,
    nextSearchPage: () => within(continuationSearch.promise, '未发出检索续页请求'),
    releaseSearch: () => releaseSearch.resolve(),
    card: id => cards.and(page.locator(`[data-photo-id="${id}"]`)),
    open: (id, params = {}) => page.goto(origin + '/?' + new URLSearchParams({ projectId: id, ...params }), { waitUntil: 'domcontentloaded' }),
    nextPage: () => within(continuation.promise, '首批到达后没有发出携带 photoCursor 的续页请求'),
    aborted: () => within(abort.promise, '切换相册后旧相册的续页请求没有 abort'),
    release: () => gate.resolve(),
    releaseThumbnails: () => releaseThumbnails.resolve(),
    lateReply: () => within(lateReply.promise, '夹具没有完成延迟续页的回送'),
  };
}

async function selectionBar(page) {
  await page.getByRole('button', { name: '选择', exact: true }).click();
  return page.getByRole('navigation', { name: '相册底部操作' });
}

async function expectSelected(bar, count) {
  await bar.getByRole('status').filter({ hasText: new RegExp(`已选\\s*${count}\\s*项`) }).waitFor();
}

async function selectAll(bar, count) {
  await bar.getByRole('button', { name: '全选', exact: true }).click();
  await expectSelected(bar, count);
}

for (const mobile of [false, true]) {
  test(`册内检索继续加载保留前页选择，筛选后仅下载和删除可见照片（${mobile ? '触屏' : '桌面'}）`, async t => {
    const f = await fixture(t, null, { mobile, batchSearchSize: 2 });
    const { page } = f;
    await f.open(projectId, { batch: 1, q: '夹具' });
    await f.nextPage();
    f.release();
    const press = button => mobile ? button.tap() : button.click();
    const item = offset => f.card(firstId + offset).locator('.detail-photo-open, .detail-video-thumb');
    await press(page.getByRole('button', { name: '选择', exact: true }));
    const bar = page.getByRole('navigation', { name: '相册底部操作' });
    const allLoaded = bar.getByRole('button', { name: '全选已加载', exact: true });
    const all = bar.getByRole('button', { name: '全选', exact: true });
    await press(allLoaded);
    await expectSelected(bar, 2);
    await press(bar.getByRole('button', { name: '取消全选', exact: true }));
    await expectSelected(bar, 0);
    await press(item(0));
    const more = page.getByRole('button', { name: '加载更多检索结果', exact: true });
    assert.match(await more.innerText(), /已检索 2 \/ 3/);
    await press(more);
    await f.nextSearchPage();
    await expectSelected(bar, 1);
    await allLoaded.waitFor();
    f.releaseSearch();

    await all.waitFor();
    assert.equal(await allLoaded.count(), 0);
    assert.equal(await item(0).getAttribute('aria-pressed'), 'true');
    assert.equal(await item(2).getAttribute('aria-pressed'), 'false');
    await press(item(2));
    await expectSelected(bar, 2);
    await press(item(2));
    await expectSelected(bar, 1);
    await press(all);
    await expectSelected(bar, 3);

    await press(bar.getByRole('button', { name: '打开功能' }));
    await press(page.getByRole('dialog', { name: '相册操作' }).locator('[aria-label^="只看照片"]'));
    await f.card(firstId + 1).waitFor({ state: 'hidden' });
    await expectSelected(bar, 2);
    const downloaded = page.waitForEvent('download');
    await press(bar.getByRole('button', { name: '直接下载' }));
    assert.equal((await downloaded).url(), origin + '/api/photos/zip?ticket=album-selection-fixture');
    const ids = [firstId, firstId + 2];
    assert.deepEqual(f.batchRequests.summary, [ids]);
    assert.deepEqual(f.batchRequests.archive, [ids]);

    await press(bar.getByRole('button', { name: '删除所选内容' }));
    const confirm = page.getByRole('dialog').filter({ hasText: '确认删除所选照片' });
    await confirm.getByText('删除后不可恢复，确定要删除所选的 2 项照片或视频吗？').waitFor();
    const deleted = page.waitForResponse(response => new URL(response.url()).pathname === '/api/photos/delete');
    await press(confirm.getByRole('button', { name: '删除所选内容' }));
    await deleted;
    assert.deepEqual(f.batchRequests.delete, [ids]);
  });
}

test('册内检索从 200 到 201 张只加载一次续页，新增结果可直接选中', async t => {
  const f = await fixture(t, null, { batchSearchSize: 200 });
  const { page } = f;
  await f.open(projectId, { batch: 1, q: '夹具' });
  await f.nextPage();
  f.release();
  const bar = await selectionBar(page);
  await bar.getByRole('button', { name: '全选已加载', exact: true }).click();
  await expectSelected(bar, 200);
  const more = page.getByRole('button', { name: '加载更多检索结果', exact: true });
  assert.match(await more.innerText(), /已检索 200 \/ 201/);
  await more.click();
  await f.nextSearchPage();
  f.releaseSearch();
  const last = f.card(firstId + 200).locator('.detail-photo-open');
  await last.waitFor();
  assert.equal(await last.getAttribute('aria-pressed'), 'false');
  await last.click();
  await expectSelected(bar, 201);
  assert.deepEqual(f.batchRequests.searchPages, [1, 2]);
  assert.ok(await f.cards.count() < 100, '检索续页只挂载可视窗口附近卡片');
  assert.equal(await page.getByRole('button', { name: /^加载更多照片（已显示/ }).count(), 0);
});

test('整册读取合并途中已保存的记录和缩略图，迟到页不恢复已删照片', async t => {
  const f = await fixture(t);
  await f.open(projectId, { hook: 1 });
  await f.nextPage();
  await f.page.getByRole('button', { name: '保存本地修改' }).click();
  await f.page.getByRole('button', { name: '删除本地照片' }).click();
  const edited = f.page.locator('[data-state]');
  const state = async () => JSON.parse(await edited.innerText());
  const expected = { first: ['本地已保存', '/updated-thumb.svg'], hasRemoved: false };
  assert.deepEqual(await state(), { phase: 'partial', count: 95, ...expected });
  f.release();
  await edited.filter({ hasText: '"phase":"ready"' }).waitFor();
  assert.deepEqual(await state(), { phase: 'ready', count: total - 1, ...expected });
});

test('搜索中的本地修改同时更新整册，清除搜索时恢复对应缩略图', async t => {
  const f = await fixture(t);
  await f.open(projectId, { hook: 1, q: '夹具' });
  await f.nextPage();
  f.release();
  const output = f.page.locator('[data-state]');
  await output.filter({ hasText: /"phase":"ready","count":2,/ }).waitFor();
  await f.page.getByRole('button', { name: '保存本地修改' }).click();
  await f.page.getByRole('button', { name: '删除本地照片' }).click();
  await f.page.getByRole('button', { name: '查看整册' }).click();
  await output.filter({ hasText: /"count":1199,/ }).waitFor();
  assert.deepEqual(JSON.parse(await output.innerText()), { phase: 'ready', count: total - 1,
    first: ['本地已保存', '/updated-thumb.svg'], hasRemoved: false });
});

test('首屏可见前六张缩略图优先于限速续页，回退及滚动后优先级正常', async t => {
  const f = await fixture(t, null, { thumbnailNetwork: true });
  const cdp = await f.page.context().newCDPSession(f.page);
  await cdp.send('Network.enable');
  const initialPriorities = new Map();
  cdp.on('Network.requestWillBeSent', ({ request }) => {
    const id = /\/priority-(\d+)\.svg$/.exec(request.url)?.[1];
    if (id) initialPriorities.set(Number(id), request.initialPriority);
  });
  await f.page.addInitScript(() => {
    const promoted = new Set();
    window.fixturePromoted = promoted;
    new MutationObserver(records => {
      for (const { target } of records) {
        if (target.fetchPriority === 'high') promoted.add(Number(target.closest('[data-photo-id]')?.dataset.photoId));
      }
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['fetchpriority'] });
  });
  const start = performance.now();
  await f.open(projectId, { layout: 'grid' });
  for (let offset = 0; offset < 6; offset++) {
    await f.card(firstId + offset).locator('img.is-ready').waitFor();
  }
  const elapsed = Math.round(performance.now() - start);
  await f.nextPage();
  t.diagnostic(`首六张 ${elapsed} ms，链路顺序 ${f.networkOrder.join(' ')}`);
  assert.ok(f.networkOrder.slice(0, 6).every(label => label.startsWith('thumb-')), '缩略图先占用受限链路');
  assert.deepEqual(await f.page.evaluate(() => [...window.fixturePromoted].sort((a, b) => a - b)),
    Array.from({ length: 6 }, (_, index) => firstId + index));
  assert.deepEqual([...initialPriorities].filter(([, priority]) => priority === 'High').map(([id]) => id).sort((a, b) => a - b),
    Array.from({ length: 6 }, (_, index) => firstId + index), 'Chromium 实际请求使用高优先级');
  assert.match(await f.card(firstId).locator('img').getAttribute('src'), /fixture-photo\.svg$/, '缩略图失败仍读取原始候选');
  f.release();
  await f.page.getByRole('button', { name: '选择', exact: true }).waitFor();
  await f.page.evaluate(() => scrollTo(0, 3500));
  await f.page.waitForFunction(() => [...document.querySelectorAll('.detail-gallery [data-window-photo]')]
    .some(card => Number(card.dataset.windowPhoto) > 48));
  assert.equal(await f.page.locator('.detail-gallery img[fetchpriority="high"]').count(), 0);
  assert.equal(await f.page.locator('.detail-gallery [data-window-photo] img').last().getAttribute('loading'), 'lazy');
});

for (const scroll of [false, true]) {
  test(`首屏缩略图挂起时，${scroll ? '滚动接管' : '等待上限'}释放优先级及续页`, async t => {
    const f = await fixture(t, null, { thumbnailNetwork: 'stall' });
    await f.page.addInitScript(scroll => {
      new MutationObserver(records => {
        if (window.fixtureBoostAt || !records.some(({ target }) => target.fetchPriority === 'high')) return;
        window.fixtureBoostAt = performance.now();
        if (scroll) window.scrollTo(0, 1000);
      }).observe(document, { subtree: true, attributes: true, attributeFilter: ['fetchpriority'] });
    }, scroll);
    await f.open(projectId, { layout: 'grid' });
    await f.nextPage();
    assert.ok(await f.page.evaluate(() => window.fixtureBoostAt > 0));
    assert.equal(await f.page.locator('.detail-gallery img[fetchpriority="high"]').count(), 0);
    assert.equal(await f.card(firstId).locator('img.is-ready').count(), 0, '续页无需等待卡住的缩略图');
    f.releaseThumbnails();
    f.release();
    await f.page.getByRole('button', { name: '选择', exact: true }).waitFor();
  });
}

test('首批按 96 张读取，第二页挂起时已有照片可见，补齐后可定位和选择整册 1200 张', async t => {
  const f = await fixture(t);
  await f.open(projectId, { focusPhotoId: targetId });
  await f.card(firstId).waitFor();
  assert.deepEqual(f.requests.find(request => !request.cursor),
    { id: projectId, cursor: null, size: '96', includeFaces: '0', workspace: String(unitId) });
  const next = await f.nextPage();
  assert.equal(next.size, '512');
  assert.equal(next.cursor, cursors[0]);
  assert.ok(await f.cards.count() <= 96);
  assert.equal(await f.card(targetId).count(), 0);
  assert.equal(new URL(f.page.url()).searchParams.get('focusPhotoId'), String(targetId));
  f.release();

  await f.card(targetId).waitFor({ timeout: 15000 });
  const section = f.page.locator('.detail-timeline-section').filter({ has: f.page.locator(`[data-photo-id="${targetId}"]`) });
  await section.getByText('交流', { exact: true }).waitFor();
  assert.deepEqual(f.requests.map(({ cursor, size }) => [cursor, size]),
    [[null, '96'], ...cursors.map(cursor => [cursor, '512'])]);
  assert.ok(f.requests.every(request => request.workspace === String(unitId)));
  const bar = await selectionBar(f.page);
  await section.getByRole('checkbox', { name: '全选交流', exact: true }).check();
  await expectSelected(bar, 600);
  await selectAll(bar, total);
  assert.equal(await f.card(targetId).getByRole('button', { name: `选择照片 夹具照片 ${targetId}`, exact: true })
    .getAttribute('aria-pressed'), 'true');
});

for (const status of [403, 404]) {
  test(`续页返回 ${status} 后清空已展示的首批照片`, async t => {
    const f = await fixture(t, status);
    await f.open(projectId);
    await f.card(firstId).waitFor();
    assert.equal((await f.nextPage()).workspace, String(unitId));
    const response = f.page.waitForResponse(reply => reply.status() === status
      && new URL(reply.url()).searchParams.get('photoCursor') === cursors[0]);
    f.release();
    await response;
    await f.card(firstId).waitFor({ state: 'detached' });
    assert.equal(await f.cards.count(), 0);
    await f.page.locator('.detail-page').getByText(/撤销|权限|无权|移除|不存在|不可访问|失败/).first().waitFor();
    assert.equal(f.requests.length, 2, '权限错误后停止续页');
  });
}

test('切换相册会取消正在进行的续页，迟到数据不会污染新相册', async t => {
  const f = await fixture(t);
  await f.open(projectId);
  await f.card(firstId).waitFor();
  await f.nextPage();
  await f.page.getByRole('button', { name: '切换到旧服务相册' }).click();
  await f.card(otherId).waitFor();
  const aborted = f.aborted();
  try { assert.match(await aborted, /abort|cancel/i); }
  finally { f.release(); }
  await f.lateReply();
  await f.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(await f.cards.evaluateAll(cards => cards.map(card => Number(card.dataset.photoId))),
    [otherId, otherId + 1, otherId + 2]);
  assert.deepEqual(f.requests.map(({ id, cursor }) => [id, cursor]),
    [[projectId, null], [projectId, cursors[0]], [legacyId, null]]);
});

test('旧相册响应没有 photoPage 时直接使用整册数据', async t => {
  const f = await fixture(t);
  await f.open(legacyId);
  await f.card(otherId + 2).waitFor();
  await selectAll(await selectionBar(f.page), 3);
  assert.deepEqual(f.requests.map(({ id, cursor, includeFaces }) => [id, cursor, includeFaces]), [[legacyId, null, '0']]);
});

for (const [size, timeline] of [[4000, false], [10000, true]]) {
  test(`网格定位 ${size} 张相册末张时保持卡片数量有界`, async t => {
    const f = await fixture(t, null, { size, timeline });
    const last = firstId + size - 1;
    await f.open(projectId, { layout: 'grid', focusPhotoId: last });
    await f.card(last).waitFor({ timeout: 20000 });
    await f.page.waitForFunction(id => document.activeElement?.dataset.photoId === String(id), last);
    const mounted = await f.cards.count();
    t.diagnostic(`${size} 张相册，末张定位后挂载 ${mounted} 张卡片`);
    assert.ok(mounted < 350, `末张定位挂载了 ${mounted} 张图库卡片`);
    const bar = await selectionBar(f.page);
    await selectAll(bar, size);
    assert.equal(await f.card(last).getByRole('button', { name: `选择照片 夹具照片 ${last}`, exact: true })
      .getAttribute('aria-pressed'), 'true');
  });
}

test('相册窗口缩放时刷新列表，继续滚动后调整列宽仍保留阅读位置', async t => {
  const { page, open } = await fixture(t);
  await open(projectId, { windowProbe: 1 });
  const first = page.locator('[data-photo-id="1"]');
  await first.waitFor();
  await page.getByText('刷新列表').evaluate(button => {
    document.documentElement.style.zoom = '1.2';
    window.dispatchEvent(new Event('resize'));
    button.click();
  });
  await first.filter({ hasText: '已刷新' }).waitFor();
  await page.evaluate(() => window.scrollTo(0, 18000));
  const anchor = await page.waitForFunction(() => {
    const card = document.elementFromPoint(80, 130)?.closest('[data-window-photo]');
    return card && { id: card.dataset.photoId, top: card.getBoundingClientRect().top };
  });
  const { id, top } = await anchor.jsonValue();
  await page.locator('.album-photo-window').evaluate(node => { node.parentElement.style.maxWidth = '680px'; });
  await page.waitForFunction(() => document.querySelector('[data-window-photo]')?.offsetWidth < 180);
  const after = await page.locator('[data-photo-id="' + id + '"]').evaluateAll(cards => cards[0]?.getBoundingClientRect().top);
  assert.ok(Math.abs(after - top) < 2, `照片 ${id} 从 ${top} 移至 ${after}`);
});

test('相册窗口滚动只构建新卡片，选择和刷新后保留正确的焦点与拖动源', async t => {
  const { page, open } = await fixture(t);
  await page.addInitScript(() => { window.cardCalls = 0; });
  await open(projectId, { windowProbe: 1 });
  const cards = page.locator('[data-window-photo]');
  const button = id => page.locator('[data-photo-id="' + id + '"] button');
  await button(1).waitFor();
  const last = () => cards.last().evaluate(node => Number(node.dataset.windowPhoto));
  const start = await last();
  const calls = await page.evaluate(() => window.cardCalls);
  for (let step = 0; step < 12; step++) {
    const previous = await last();
    await page.evaluate(() => window.scrollBy(0, 256));
    await page.waitForFunction(index => Number(document.querySelector('[data-window-photo]:last-child')?.dataset.windowPhoto) > index, previous);
  }
  const added = (await last()) - start;
  const rendered = (await page.evaluate(() => window.cardCalls)) - calls;
  t.diagnostic(`新增 ${added} 张，renderItem 调用 ${rendered} 次`);
  assert.ok(await cards.count() < 60);
  assert.equal(rendered, added);
  await page.evaluate(() => window.scrollTo(0, 0));
  await button(1).click();
  await page.locator('[data-photo-id="1"] [aria-pressed="true"]').waitFor();
  await page.getByText('刷新列表').evaluate(node => node.click());
  await button(1).filter({ hasText: '已刷新' }).waitFor();
  assert.equal(await button(1).getAttribute('aria-pressed'), 'true');
  assert.equal(await button(2001).getAttribute('aria-pressed'), 'false');
  assert.ok(await button(1).evaluate(node => node === document.activeElement));
  const width = await cards.first().evaluate(node => node.offsetWidth);
  await page.setViewportSize({ width: 820, height: 820 });
  await page.waitForFunction(oldWidth => document.querySelector('[data-window-photo]').offsetWidth < oldWidth, width);
  // User input cancels the delayed rotation correction. A synthetic scrollTo
  // alone can be treated as part of the browser's ongoing resize restoration.
  await page.mouse.wheel(0, await page.evaluate(() => document.documentElement.scrollHeight));
  await button(2000).waitFor();
  await button(2).waitFor({ state: 'detached' });
  await page.keyboard.press('Tab');
  await page.locator('[data-photo-id="2"] button:focus').waitFor();
  await button(1).waitFor();
  await button(2).dispatchEvent('dragstart');
  await button(2).blur();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await button(2000).waitFor();
  await button(1).waitFor({ state: 'detached' });
  await button(2).dispatchEvent('dragend');
  await button(2).waitFor({ state: 'detached' });
});

test('滚出窗口后的键盘导航、拖动源和查看器返回保留原卡片', async t => {
  const size = 4000;
  const f = await fixture(t, null, { size, timeline: false });
  const last = firstId + size - 1;
  const button = id => f.card(id).getByRole('button', { name: `打开照片 夹具照片 ${id}`, exact: true });
  await f.open(projectId, { layout: 'grid', focusPhotoId: last });
  await f.page.waitForFunction(id => document.activeElement?.dataset.photoId === String(id), last);
  await f.page.keyboard.press('Shift');
  await button(last).focus();
  await f.page.evaluate(() => scrollTo(0, 0));
  await f.card(firstId).waitFor();
  await f.card(last - 1).waitFor({ state: 'detached' });
  await f.page.keyboard.press('Shift+Tab');
  await f.page.waitForFunction(id => document.activeElement?.closest('[data-photo-id]')?.dataset.photoId === String(id), last - 1);
  assert.ok(await button(last - 1).isVisible());

  await button(last - 1).press('Enter');
  const dialog = f.page.getByRole('dialog', { name: '媒体查看器' });
  await dialog.waitFor();
  await f.page.evaluate(() => scrollTo(0, 0));
  await f.card(firstId).waitFor();
  assert.equal(await button(last - 1).count(), 1, '查看器打开期间保留触发按钮');
  await f.page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await f.page.waitForFunction(id => {
    const active = document.activeElement;
    const rect = active.getBoundingClientRect();
    return active.closest('[data-photo-id]')?.dataset.photoId === String(id) && rect.top < innerHeight && rect.bottom > 0;
  }, last - 1);

  await f.page.goForward();
  await dialog.waitFor();
  await f.page.evaluate(() => scrollTo(0, 0));
  await f.card(firstId).waitFor();
  await f.page.goBack();
  await dialog.waitFor({ state: 'detached' });
  await f.page.waitForFunction(id => document.activeElement?.closest('[data-photo-id]')?.dataset.photoId === String(id), last - 1);

  const source = button(last);
  await f.page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await source.waitFor();
  const transfer = await f.page.evaluateHandle(() => new DataTransfer());
  await source.dispatchEvent('dragstart', { dataTransfer: transfer });
  await f.page.locator('.detail-photo-drag-preview').waitFor({ state: 'attached' });
  assert.equal(await transfer.evaluate(data => JSON.parse(data.getData('application/x-mamage-photo')).id), String(last));
  await f.page.evaluate(() => {
    document.activeElement.blur();
    scrollTo(0, 0);
  });
  await f.card(firstId).waitFor();
  assert.equal(await source.count(), 1, '拖动过程保留离开视口的源卡片');
  await source.dispatchEvent('dragend', { dataTransfer: transfer });
  await source.waitFor({ state: 'detached' });
  await f.page.locator('.detail-photo-drag-preview').waitFor({ state: 'detached' });
});

test('瀑布流末张在窄屏缩放后仍可定位，跨相册返回恢复滚动位置', async t => {
  const size = 4000;
  const f = await fixture(t, null, { size, timeline: false });
  const last = firstId + size - 1;
  await f.open(projectId, { layout: 'masonry', focusPhotoId: last });
  await f.page.waitForFunction(id => document.activeElement?.dataset.photoId === String(id), last);
  await f.page.setViewportSize({ width: 430, height: 750 });
  await f.page.evaluate(() => { document.documentElement.style.zoom = '1.2'; });
  await f.page.waitForFunction(id => {
    const card = document.querySelector(`[data-photo-id="${id}"]`);
    const rect = card?.getBoundingClientRect();
    return rect && rect.top < innerHeight && rect.bottom > 0 && rect.width < 200;
  }, last);
  assert.ok(await f.cards.count() < 150);
  await f.page.waitForFunction(() => !new URLSearchParams(location.search).has('focusPhotoId'));
  const scroll = await f.page.evaluate(() => window.scrollY);
  assert.ok(scroll > 5000);
  await f.page.getByRole('button', { name: '切换到旧服务相册' }).evaluate(node => node.click());
  await f.card(otherId).waitFor();
  await f.page.goBack();
  await f.page.waitForFunction(y => Math.abs(scrollY - y) < 16, scroll);
  await f.card(last).waitFor();
  assert.ok(await f.cards.count() < 150);
});

test('分页等待期间用户滚动接管后不再抢焦点', async t => {
  const f = await fixture(t);
  await f.open(projectId, { focusPhotoId: targetId });
  await f.card(firstId).waitFor();
  await f.nextPage();
  await f.page.mouse.wheel(0, 240);
  await f.page.waitForFunction(() => !new URLSearchParams(location.search).has('focusPhotoId'));
  f.release();
  await selectionBar(f.page);
  assert.equal(await f.card(targetId).count(), 0);
});

async function expectTimelineJump(page, link, id, emptyText) {
  const sectionId = (await link.getAttribute('href')).slice(1);
  await page.waitForFunction(({ sectionId, id, emptyText }) => {
    const section = document.getElementById(sectionId);
    if (document.activeElement !== section) return false;
    const item = id ? section.querySelector(`[data-photo-id="${id}"]`) : section.querySelector('.detail-timeline-empty');
    const rect = item?.getBoundingClientRect();
    return rect && rect.top < innerHeight && rect.bottom > 0 && (!emptyText || item.textContent.includes(emptyText));
  }, { sectionId, id, emptyText });
  assert.equal(await link.getAttribute('aria-current'), 'location');
}

test('时间轴冷开跳到末环节，中间及返回保持有界，空环节和筛选反馈准确', async t => {
  const f = await fixture(t, null, { size: 4000, timelineJump: true });
  await f.open(projectId, { layout: 'grid' });
  await f.nextPage();
  const rail = f.page.getByRole('navigation', { name: '时间轴快速导航' });
  const link = name => rail.getByRole('link', { name: new RegExp(`^${name}\\s*\\d`) });
  const last = link('环节 8');
  await last.click();
  await rail.getByRole('status').filter({ hasText: /正在加载.*环节 8/ }).waitFor();
  await f.card(firstId).waitFor();
  f.release();
  await expectTimelineJump(f.page, last, firstId + 3500);
  assert.ok(await f.cards.count() < 150);

  for (const [name, offset, emptyText] of [
    ['环节 4', 1500], ['环节 1', 0], ['未归类', 3999], ['空环节', null, '暂无照片'],
  ]) {
    const target = link(name);
    await target.click();
    await expectTimelineJump(f.page, target, offset === null ? null : firstId + offset, emptyText);
    assert.ok(await f.cards.count() < 150);
  }

  const middleId = (await link('环节 4').getAttribute('href')).slice(1);
  await f.page.evaluate(id => document.getElementById(id).scrollIntoView(), middleId);
  await f.page.waitForFunction(id => document.querySelector(`a[href="#${id}"]`)?.getAttribute('aria-current') === 'location', middleId);
  const scroll = await f.page.evaluate(() => scrollY);
  await f.page.getByRole('button', { name: '切换到旧服务相册' }).evaluate(button => button.click());
  await f.card(otherId).waitFor();
  await f.page.goBack();
  await f.page.waitForFunction(y => Math.abs(scrollY - y) < 16, scroll);
  await f.card(firstId + 1500).waitFor();

  await f.page.getByRole('button', { name: '打开功能', exact: true }).click();
  await f.page.getByRole('radio', { name: /只看视频/ }).click();
  const filtered = link('环节 8');
  await filtered.click();
  await expectTimelineJump(f.page, filtered, null, '当前筛选');
  const videos = link('环节 2');
  await videos.click();
  await expectTimelineJump(f.page, videos, firstId + 500);
});

test('手机快速改选加载中的环节只定位最后一次，收起展开导航', async t => {
  const f = await fixture(t, null, { size: 4000, timelineJump: true, mobile: true });
  await f.open(projectId, { layout: 'grid' });
  await f.nextPage();
  const rail = f.page.getByRole('navigation', { name: '时间轴快速导航' });
  const expand = rail.getByRole('button', { name: '展开完整时间轴', exact: true });
  await expand.tap();
  await rail.getByRole('link', { name: /^环节 8\s*\d/ }).tap();
  await rail.getByRole('status').filter({ hasText: /正在加载.*环节 8/ }).waitFor();
  await expand.tap();
  const middle = rail.getByRole('link', { name: /^环节 4\s*\d/ });
  await middle.tap();
  await rail.getByRole('status').filter({ hasText: /正在加载.*环节 4/ }).waitFor();
  assert.equal(await expand.getAttribute('aria-expanded'), 'false');
  f.release();
  await expectTimelineJump(f.page, middle, firstId + 1500);
  assert.ok(await f.cards.count() < 100);
});

test('续页期间用户滚动取消待定位，加载完成不抢焦点', async t => {
  const f = await fixture(t, null, { size: 4000, timelineJump: true });
  await f.open(projectId, { layout: 'grid' });
  await f.nextPage();
  const rail = f.page.getByRole('navigation', { name: '时间轴快速导航' });
  const target = rail.getByRole('link', { name: /^环节 8\s*\d/ });
  const targetId = (await target.getAttribute('href')).slice(1);
  await target.click();
  const status = rail.getByRole('status').filter({ hasText: /正在加载.*环节 8/ });
  await status.waitFor();
  await f.page.mouse.move(700, 500);
  await f.page.mouse.wheel(0, 480);
  await status.waitFor({ state: 'detached' });
  await f.page.waitForFunction(() => scrollY > 300);
  f.release();
  await f.page.getByRole('button', { name: '选择', exact: true }).waitFor();
  assert.ok(await f.page.evaluate(() => scrollY > 300 && scrollY < 2000));
  assert.notEqual(await f.page.evaluate(() => document.activeElement?.id), targetId);
});

test('时间线在新闻栏开合、缩放和旋转后保留阅读位置及卡片热区', async t => {
  const f = await fixture(t, null, { size: 4000, timelineJump: true });
  const page = f.page;
  await page.addInitScript(() => {
    const observers = new WeakMap();
    window.IntersectionObserver = class extends IntersectionObserver {
      constructor(callback, options) {
        super(callback, options);
        this.notify = callback;
      }
      observe(node) {
        if (node.classList.contains('album-photo-window')) observers.set(node, this);
        super.observe(node);
      }
    };
    window.deliverPreviousExit = id => {
      const node = document.querySelector(`[data-photo-id="${id}"]`).closest('.album-photo-window');
      const observer = observers.get(node);
      observer.notify([{ target: node, isIntersecting: false }], observer);
    };
  });
  await f.open(projectId, { layout: 'grid', articles: 1 });
  await f.nextPage();
  f.release();
  const articleRail = page.getByRole('button', { name: '相关文章', exact: true });
  await page.getByText('夹具报道', { exact: true }).waitFor();
  const section = page.getByRole('navigation', { name: '时间轴快速导航' }).getByRole('link', { name: /^环节 6\s*\d/ });
  const setZoom = zoom => page.evaluate(value => {
    document.documentElement.style.zoom = value;
    document.documentElement.style.setProperty('--mamage-ui-zoom', value);
  }, zoom);
  const visible = () => page.evaluate(() => {
    const cards = [];
    for (const card of document.querySelectorAll('.detail-gallery [data-photo-id]')) {
      const open = card.querySelector('.detail-photo-open');
      const box = open?.getBoundingClientRect();
      if (!box || box.width < 40) continue;
      const top = Math.max(box.top, 145);
      const bottom = Math.min(box.bottom, innerHeight - 55);
      if (bottom - top < 35) continue;
      const x = box.left + box.width / 2, y = (top + bottom) / 2;
      if (open.contains(document.elementFromPoint(x, y))) cards.push({ id: Number(card.dataset.photoId), x, y });
    }
    return cards;
  });
  let before;
  const preserve = async change => {
    await change();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))))));
    const after = await visible();
    assert.ok(after.length > 0, '视口内应有可点照片');
    assert.ok(after.some(card => before.some(old => Math.abs(old.id - card.id) <= 8)),
      `视口从 ${before.map(card => card.id)} 跳到了 ${after.map(card => card.id)}`);
    assert.ok(await f.cards.count() < 150);
    before = after;
  };
  await setZoom(1.25);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await section.click();
  await expectTimelineJump(page, section, firstId + 2500);
  await page.mouse.move(650, 520);
  await page.mouse.wheel(0, 1300);
  await page.waitForFunction(id => !document.querySelector(`.detail-gallery [data-photo-id="${id}"]`), firstId + 2500);
  before = await visible();
  assert.ok(before.length > 0);
  await preserve(() => articleRail.click());
  await preserve(() => articleRail.click());
  await preserve(() => setZoom(0.8));
  // The browser may deliver the exit measured before the scroll anchor was restored.
  await preserve(() => page.evaluate(id => window.deliverPreviousExit(id), before[0].id));
  await preserve(() => articleRail.click());
  await preserve(() => page.setViewportSize({ width: 430, height: 820 }));
  await articleRail.click();
  await preserve(() => articleRail.click());
  await preserve(() => page.setViewportSize({ width: 820, height: 430 }));
  await page.mouse.click(before[0].x, before[0].y);
  await page.getByRole('dialog', { name: '媒体查看器' }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('photoId'), String(before[0].id));
});
