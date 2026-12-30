const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { after, before, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://127.0.0.1:41731';
const picture = (id, projectId, section, thumb = id !== 89) => ({
  id, projectId, timelineSectionId: section, timelineSectionName: { 7: '开场', 8: '颁奖', 9: '复盘' }[section],
  title: '照片 ' + id, url: '/original/' + id + '.svg', thumbUrl: thumb ? '/thumb/' + id + '.svg' : null,
});
let assets, html, browser;

before(async () => {
  const { build } = await import('vite');
  const input = path.join(root, 'src/news-photo-picker-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'news-photo-picker-fixture',
      resolveId(id) { if (id === input) return input; },
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import NewsPhotoPicker from './NewsPhotoPicker';
          import NewsSourcePhoto from './NewsSourcePhoto';
          import useNewsStationDrop from './useNewsStationDrop';
          import { writeStationPhotoDrag } from './utils/photoDrag';
          import { addMany, getAll, setStationUser } from './services/transferStore';
          import { readableStationPhotos } from './services/newsStationPhotos';
          import './newsWriter.css';
          setStationUser(7);
          window.addStationPhotos = addMany;
          window.readStationPhotos = getAll;
          window.readableStationPhotos = readableStationPhotos;
          const root = createRoot(document.getElementById('root'));
          window.renderPicker = (workspaceId = 8, materialPhotos, single = false, maxPhotos, photos = []) => root.render(
            <NewsPhotoPicker workspaceId={workspaceId} photos={photos} materialPhotos={materialPhotos} single={single} maxPhotos={maxPhotos}
              onClose={() => { window.closedPicker = true; }}
              onConfirm={photos => { window.confirmed = photos; }} />
          );
          function StationTarget({ photos, maxPhotos, accept }) {
            const { dropProps } = useNewsStationDrop({ workspaceId: 8, selectedPhotos: photos, maxPhotos,
              onAccept(next) {
                window.proposed = next.map(photo => photo.id);
                if (!accept) return false;
              },
            });
            return <>
              <div id="target" {...dropProps} onDrop={event => { window.finished = dropProps.onDrop(event); }}>拖入配图</div>
              <div className="mamage-toast-root"><div role="status" /></div>
            </>;
          }
          window.renderTarget = props => root.render(<StationTarget {...props} />);
          window.dropAll = async () => {
            const dataTransfer = new DataTransfer();
            writeStationPhotoDrag(dataTransfer, 'all');
            document.querySelector('#target').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
            await window.finished;
            return window.proposed;
          };
          window.renderSource = (id, workspaceId = 8) => root.render(
            <NewsSourcePhoto id={id} workspaceId={workspaceId} label="核对配图原图" caption="稿件手写图题" onEditCaption={() => {}} />
          );
          window.renderPicker();
        `;
      },
    }],
    build: { write: false, minify: false, rolldownOptions: { input } },
  });
  const entry = output.find(asset => asset.isEntry);
  const sheets = output.filter(asset => asset.fileName.endsWith('.css'))
    .map(asset => '<link rel="stylesheet" href="/' + asset.fileName + '">').join('');
  // Exercise selection with the app's CSS fallback so headless WebGL cannot stall clicks.
  html = '<!doctype html><html data-glass-fallback="true"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' + sheets +
    '<div id="root"></div><script type="module" src="/' + entry.fileName + '"></script>';
  assets = new Map(output.map(asset => ['/' + asset.fileName, asset]));
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); });

async function fixture(t, options = {}, readStation = ids => ids.map(id => picture(id, 2)), legacyStatus, serverTimeline = false) {
  const page = await browser.newPage({ reducedMotion: 'reduce', serviceWorkers: 'block', ...options });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const photoPages = [], originals = [], otherRequests = [], stationReads = [], sectionPages = [];
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    const asset = assets.get(url.pathname);
    if (asset) return route.fulfill({
      contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css', body: asset.code || asset.source,
    });
    if (url.pathname === '/api/projects/list') return route.fulfill({ json: { list: [
      { id: 1, projectName: '会议一', coverUrl: '/original/cover.svg',
        timelineSections: [{ id: 7, name: '开场' }, { id: 8, name: '颁奖' }] },
      { id: 2, projectName: '会议二' },
      { id: 3, projectName: '长相册', meta: { timelineEnabled: true } },
    ] } });
    if (url.pathname === '/api/photos/station-items' && request.method() === 'POST') {
      const { photoIds, ...options } = request.postDataJSON();
      const workspace = request.headers()['x-mamage-unit-id'];
      stationReads.push({ method: 'POST', ids: photoIds, workspace, ...options });
      if (legacyStatus) return route.fulfill({ status: legacyStatus, json: {} });
      const items = await readStation(photoIds, workspace);
      return route.fulfill(items ? { json: { items } } : { status: 503, json: { error: '暂时无法核对照片' } });
    }
    if (url.pathname === '/api/photos') {
      if (url.searchParams.has('ids')) {
        if (!legacyStatus || request.method() !== 'GET') return route.abort();
        const ids = url.searchParams.get('ids').split(',').map(Number);
        const workspace = request.headers()['x-mamage-unit-id'];
        stationReads.push({ method: 'GET', ids, workspace });
        assert.equal(url.searchParams.get('projection'), 'station');
        return route.fulfill({ json: { projection: 'station', list: await readStation(ids, workspace) } });
      }
      const album = url.searchParams.get('projectId'), cursor = url.searchParams.get('cursor');
      photoPages.push([album, cursor, url.searchParams.get('limit'), request.headers()['x-mamage-unit-id']]);
      if (serverTimeline && album === '3') {
        const section = url.searchParams.get('timelineSectionId');
        const include = url.searchParams.get('includeTimelineSections') === '1';
        sectionPages.push([section, cursor, include]);
        const sections = [{ id: 7, name: '开场' }, { id: 8, name: '颁奖' }];
        const photos = [
          ...Array.from({ length: 200 }, (_, index) => picture(400 - index, 3, 7)),
          ...Array.from({ length: 42 }, (_, index) => picture(150 - index, 3, 8)),
          picture(10, 3, null),
        ];
        const requestedSection = serverTimeline === 'mixed' && !cursor ? null : section;
        const matching = photos.filter(photo => (!cursor || photo.id < Number(cursor)) &&
          (requestedSection === null || (requestedSection === 'unassigned' ? photo.timelineSectionId == null : String(photo.timelineSectionId) === requestedSection)));
        const list = matching.slice(0, 40), hasMore = matching.length > list.length;
        return route.fulfill({ json: { list, hasMore, nextCursor: hasMore ? String(list.at(-1).id) : null,
          ...(include && { timelineSections: sections }) } });
      }
      const list = album === '3' ? (cursor ? [picture(160, 3)] : Array.from({ length: 40 }, (_, index) => picture(200 - index, 3)))
        : album === '2' ? [picture(60, 2)] : cursor ? [picture(88, 1, 8), picture(87, 1, 9)]
          : [picture(90, 1, 7), picture(89, 1, 7, false)];
      const hasMore = album !== '2' && !cursor;
      return route.fulfill({ json: { list, hasMore, nextCursor: hasMore ? String(list.at(-1).id) : null } });
    }
    if (/^\/(thumb|original)\//.test(url.pathname)) {
      if (url.pathname.startsWith('/original/')) originals.push(url.pathname);
      return route.fulfill({
        contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90"/>',
      });
    }
    if (url.pathname.startsWith('/api/')) otherRequests.push(url.pathname);
    return route.abort();
  });
  await page.goto(origin);
  const dialog = page.getByRole('dialog', { name: '选择活动照片' });
  const pick = id => dialog.getByRole('button', { name: '选择照片 ' + id, exact: true });
  const selected = dialog.getByRole('list', { name: '已选照片' });
  const order = () => selected.getByRole('listitem').evaluateAll(items => items.map(item => Number(item.dataset.photoId)));
  return { page, dialog, pick, selected, order, photoPages, originals, otherRequests, stationReads, sectionPages };
}

test('timeline filters loaded pages, selections survive changing albums, and originals load only on demand', async t => {
  const { page, dialog, pick, order, photoPages, originals, otherRequests, stationReads } = await fixture(t);
  await dialog.getByRole('button', { name: /会议一/ }).click();
  await pick(90).click();
  await pick(89).click();
  await dialog.getByRole('combobox', { name: '时间线环节' }).selectOption({ label: '颁奖' });
  await dialog.getByText('已加载的照片中暂无此环节，可继续加载。', { exact: true }).waitFor();
  assert.equal(await dialog.locator('option', { hasText: '复盘' }).count(), 0);
  assert.deepEqual(photoPages, [['1', '', '40', '8']]);
  await dialog.getByRole('button', { name: '加载更多', exact: true }).click();
  await pick(88).waitFor();
  assert.equal(await dialog.locator('option', { hasText: '复盘' }).count(), 1);
  assert.equal(await pick(87).count(), 0);
  await dialog.getByRole('button', { name: '选择本页', exact: true }).click();
  assert.deepEqual(await order(), [90, 89, 88]);

  await dialog.getByRole('button', { name: '相册', exact: true }).last().click();
  await dialog.getByRole('button', { name: /会议二/ }).click();
  await pick(60).click();
  assert.deepEqual(await order(), [90, 89, 88, 60]);
  await page.evaluate(photo => window.addStationPhotos([photo]), picture(59, 2));
  await dialog.getByRole('button', { name: '中转站', exact: true }).click();
  await pick(59).click();
  assert.deepEqual(await order(), [90, 89, 88, 60, 59]);
  assert.deepEqual(photoPages, [['1', '', '40', '8'], ['1', '89', '40', '8'], ['2', '', '40', '8']]);
  assert.deepEqual(stationReads, [{ method: 'POST', ids: [59], workspace: '8' }]);
  assert.deepEqual(otherRequests, []);
  assert.deepEqual(originals, []);

  await dialog.getByRole('button', { name: '查看原图 89', exact: true }).click();
  const preview = page.getByRole('dialog', { name: '查看原图' });
  await preview.locator('img').waitFor();
  await preview.getByRole('button', { name: '关闭', exact: true }).click();
  assert.deepEqual(originals, ['/original/89.svg']);
  await dialog.getByRole('button', { name: '使用所选照片' }).click();
  await page.waitForFunction(() => Array.isArray(window.confirmed));
  assert.deepEqual(await page.evaluate(() => window.confirmed.map(({ id, url }) => [id, url])),
    [90, 89, 88, 60, 59].map(id => [id, '/original/' + id + '.svg']));
});

test('station only offers scoped readable photos in batches and leaves persisted photos intact', async t => {
  const { page, dialog, pick, order, stationReads, originals } = await fixture(t, {}, (ids, workspace) => {
    const allowed = workspace === '8' ? [502, 503, 531] : [501, 502];
    return ids.filter(id => allowed.includes(id)).reverse().map(id => ({
      ...picture(id, id === 503 ? 8 : 9), url: '/original/current-' + id + '.svg',
    }));
  });
  const ids = Array.from({ length: 31 }, (_, index) => 501 + index);
  // Old entries only have an ID and media URLs. Do not rely on origin metadata.
  await page.evaluate(rows => window.addStationPhotos(rows), ids.map(id => ({
    id, url: '/original/stale-' + id + '.svg', thumbUrl: '/thumb/stale-' + id + '.svg',
  })));
  await page.reload();
  const station = dialog.getByRole('button', { name: '中转站', exact: true });
  await station.click();
  await pick(502).waitFor();
  assert.deepEqual(stationReads, [{ method: 'POST', ids: ids.slice(0, 30), workspace: '8' }]);
  assert.deepEqual(await dialog.locator('.news-picker-photo').evaluateAll(nodes => nodes.map(node => node.ariaLabel)),
    ['选择照片 502', '选择照片 503']);
  await pick(502).click();
  await pick(503).click();
  await dialog.getByRole('button', { name: '加载更多', exact: true }).click();
  await pick(531).click();
  assert.deepEqual(stationReads.at(-1), { method: 'POST', ids: [531], workspace: '8' });
  await dialog.getByRole('status').filter({ hasText: '3 / 30' }).waitFor();
  assert.deepEqual(await order(), [502, 503, 531]);
  await dialog.getByRole('button', { name: '使用所选照片' }).click();
  await page.waitForFunction(() => Array.isArray(window.confirmed));
  assert.deepEqual(await page.evaluate(() => window.confirmed.map(photo => photo.url)),
    [502, 503, 531].map(id => '/original/current-' + id + '.svg'));
  assert.deepEqual(stationReads.slice(2), [
    { method: 'POST', ids: [502, 503, 531], workspace: '8', projection: 'editor' },
  ]);
  assert.deepEqual(originals, []);
  assert.deepEqual(await page.evaluate(() => window.readStationPhotos().map(photo => photo.id)), ids);

  // A bulk caller can submit the same station snapshot in one call.
  const readsBeforeBulk = stationReads.length;
  const bulkSelection = await page.evaluate(async () => {
    const photos = await window.readableStationPhotos(window.readStationPhotos(), { workspaceId: 8 });
    return photos.map(({ id, url }) => [id, url]);
  });
  assert.deepEqual(bulkSelection, [502, 503, 531].map(id => [id, '/original/current-' + id + '.svg']));
  assert.deepEqual(stationReads.slice(readsBeforeBulk), [
    { method: 'POST', ids, workspace: '8' },
  ]);

  await page.evaluate(() => window.renderPicker(9));
  await dialog.getByRole('button', { name: /会议一/ }).waitFor();
  await station.click();
  await pick(501).click();
  assert.deepEqual(stationReads.at(-1), { method: 'POST', ids: ids.slice(0, 30), workspace: '9' });
  assert.deepEqual(await order(), [501]);
});

test('station album selection reuses checked pages and fills only free places in station order', async t => {
  const { page, dialog, pick, order, stationReads, photoPages, originals, otherRequests } = await fixture(t, {}, ids =>
    [...ids].reverse().filter(id => id !== 2).map(id => ({
      ...picture(id, id === 4 ? null : id === 3 ? 17 : [5, 12, 7, 33, 41, 62].includes(id) ? '9' : 8),
      projectTitle: id === 3 ? null : '运动会', mediaType: id === 1 ? 'video' : 'image',
    })));
  const ids = Array.from({ length: 64 }, (_, i) => i + 1);
  [ids[6], ids[11]] = [12, 7];
  await page.evaluate(async rows => {
    await window.addStationPhotos(rows);
    window.renderPicker(9, undefined, false, 5, [{ id: 99, url: '/thumb/99.svg' }, rows[4]]);
  }, ids.map(id => ({ ...picture(id, 9), projectTitle: '旧记录中的相册' })));
  await dialog.getByText('已选 2 / 5 张').waitFor();
  await dialog.getByRole('button', { name: '中转站', exact: true }).click();
  await pick(12).waitFor();
  const album = dialog.getByRole('combobox', { name: '来源相册' });
  assert.equal(await album.count(), 1, '中转站应能从已核验的照片中按来源相册筛选');
  const names = await album.locator('option').allTextContents();
  assert.equal(names.filter(name => name.includes('运动会')).length, 2, '同名相册不能混选');
  assert.ok(names.every(name => !name.includes('旧记录')));
  assert.ok(names.some(name => name.includes('#9') && name.includes('3 张')));
  await album.selectOption('9');
  assert.deepEqual(await dialog.locator('.news-picker-photo').evaluateAll(nodes => nodes.map(node => node.ariaLabel)),
    ['选择照片 5', '选择照片 12', '选择照片 7']);
  assert.deepEqual(stationReads, [{ method: 'POST', ids: ids.slice(0, 30), workspace: '9' }]);
  const select = dialog.getByRole('button', { name: '选择本相册', exact: true });
  await select.click();
  await dialog.getByText('已选 5 / 5 张，已达上限').waitFor();
  assert.ok(await select.isDisabled());
  const expected = [99, 5, 12, 7, 33];
  assert.deepEqual(await order(), expected);
  assert.deepEqual(stationReads.slice(1), [{ method: 'POST', ids: ids.slice(30, 60), workspace: '9' }]);
  await dialog.getByRole('button', { name: '使用所选照片' }).click();
  await page.waitForFunction(() => Array.isArray(window.confirmed));
  assert.deepEqual(await page.evaluate(() => window.confirmed.map(photo => photo.id)), expected);
  assert.deepEqual(stationReads.slice(2), [{ method: 'POST', ids: expected, workspace: '9', projection: 'editor' }]);
  assert.deepEqual(await page.evaluate(() => window.readStationPhotos().map(photo => photo.id)), ids);
  assert.deepEqual([photoPages, originals, otherRequests], [[], [], []]);
});

test('station album selection survives a failed page without partial additions and drops revoked results', async t => {
  let fail = true, recheck = false;
  const { page, dialog, pick, order, stationReads, photoPages } = await fixture(t, {}, ids => {
    if (fail && ids.includes(31)) return null;
    return ids.filter(id => [1, 2, 31].includes(id) && !(recheck && id === 1)).map(id => ({
      ...picture(id, id === 2 ? null : recheck ? 18 : 7),
      projectTitle: recheck ? '转入相册' : '颁奖礼',
    }));
  });
  const rows = Array.from({ length: 31 }, (_, i) => picture(i + 1, 7));
  await page.evaluate(rows => window.addStationPhotos(rows), rows);
  const button = name => dialog.getByRole('button', { name, exact: true });
  await button('中转站').click();
  await pick(2).click();
  const album = dialog.getByRole('combobox', { name: '来源相册' });
  await album.selectOption('7');
  assert.equal(await pick(2).count(), 0, '缺少相册 ID 的照片只能单选，不能由同名相册带入');
  await button('选择本相册').click();
  await dialog.getByRole('alert').getByText('暂时无法核对照片').waitFor();
  assert.deepEqual(await order(), [2]);
  fail = false;
  await button('重试').click();
  await pick(31).waitFor();
  assert.equal(await album.inputValue(), '7');
  assert.deepEqual(await order(), [2]);
  await button('选择本相册').click();
  assert.deepEqual(await order(), [2, 1, 31]);
  assert.ok(await button('选择本相册').isDisabled());
  assert.deepEqual(stationReads.map(read => read.ids), [rows.map(row => row.id).slice(0, 30), [31], [31]]);

  recheck = true;
  await button('使用所选照片').click();
  await dialog.getByRole('alert').getByText(/原第 2 张照片在当前小组已不可用/).waitFor();
  assert.deepEqual(await order(), [2, 31]);
  assert.equal(await page.evaluate(() => window.confirmed), undefined);
  assert.equal(await pick(1).count(), 0);
  assert.doesNotMatch(await album.textContent(), /颁奖礼/);
  await album.selectOption('18');
  assert.ok(await button('选择本相册').isDisabled());
  assert.deepEqual(photoPages, []);
});

test('station album selection clears album labels on a forbidden page and never uses cached URLs', async t => {
  const { page, dialog, pick, order, stationReads } = await fixture(t, {}, ids =>
    ids.map(id => ({ ...picture(id, id === 1 ? 7 : 8), projectTitle: '仅组内可见' })));
  const rows = Array.from({ length: 31 }, (_, i) => picture(i + 1, 7));
  rows[0] = { id: 1 }; // A historical station item can be missing its media URLs.
  await page.evaluate(rows => window.addStationPhotos(rows), rows);
  await dialog.getByRole('button', { name: '中转站' }).click();
  await pick(2).waitFor();
  assert.deepEqual(stationReads[0].ids, rows.slice(0, 30).map(row => row.id));
  assert.equal(await pick(1).count(), 1);
  await dialog.getByRole('combobox', { name: '来源相册' }).selectOption('7');
  await page.route('**/api/photos/station-items', route =>
    route.fulfill({ status: 403, json: { error: '无权访问该小组' } }), { times: 1 });
  await dialog.getByRole('button', { name: '选择本相册' }).click();
  await dialog.getByRole('alert').getByText('无权访问该小组').waitFor();
  assert.doesNotMatch(await dialog.textContent(), /仅组内可见/);
  assert.equal(await dialog.locator('.news-picker-photo').count(), 0);
  assert.deepEqual(await order(), []);
  await dialog.getByRole('button', { name: '重试' }).click();
  await pick(2).waitFor();
  assert.deepEqual(await order(), []);
});

test('changing a late station album during a bulk read cancels selection and reuses loaded pages', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers(), settle = Promise.withResolvers();
  t.after(settle.resolve);
  const { page, dialog, pick, order, stationReads } = await fixture(t, {}, async ids => {
    if (ids.includes(31)) { started.resolve(); await settle.promise; }
    return ids.filter(id => [100, 1, 2, 31].includes(id)).map(id => picture(id, id === 100 ? 6 : id === 1 ? 7 : 8));
  });
  const rows = [...Array.from({ length: 30 }, (_, i) => picture(i + 100, 6)),
    ...Array.from({ length: 31 }, (_, i) => picture(i + 1, 7))];
  await page.evaluate(rows => window.addStationPhotos(rows), rows);
  await dialog.getByRole('button', { name: '中转站' }).click();
  const album = dialog.getByRole('combobox', { name: '来源相册' });
  const select = dialog.getByRole('button', { name: '选择本相册' });
  await pick(100).waitFor();
  assert.equal(await select.count(), 0, '全部来源下不能跨相册批量选图');
  await dialog.getByRole('button', { name: '加载更多' }).click();
  await album.selectOption('7');
  await select.click();
  await started.promise;
  assert.ok(await dialog.getByRole('button', { name: '使用所选照片' }).isDisabled());
  await album.selectOption('8');
  settle.resolve();
  await pick(31).waitFor();
  assert.deepEqual(await order(), []);
  await select.click();
  assert.deepEqual(await order(), [2, 31]);
  assert.deepEqual(stationReads.flatMap(read => read.ids), rows.map(row => row.id));
});

async function pendingStationAlbum(t) {
  const settle = Promise.withResolvers();
  t.after(settle.resolve);
  const result = await fixture(t, {}, async ids => {
    if (ids.includes(31)) await settle.promise;
    return ids.map(id => picture(id, [1, 31].includes(id) ? 7 : 8));
  });
  const { page, dialog, pick } = result;
  await page.evaluate(rows => window.addStationPhotos(rows), Array.from({ length: 31 }, (_, i) => picture(i + 1, 7)));
  const button = name => dialog.getByRole('button', { name, exact: true });
  const album = dialog.getByRole('combobox', { name: '来源相册' });
  await button('中转站').click();
  await pick(2).click();
  await pick(3).click();
  await album.selectOption('7');
  await Promise.all([page.waitForRequest('**/api/photos/station-items'), button('选择本相册').click()]);
  return { ...result, album, button, finish: settle.resolve };
}

test('reselecting the active station keeps the checked pages, filter and pending album selection', async t => {
  const { page, dialog, album, button, finish, order, stationReads, pick } = await pendingStationAlbum(t);
  await button('中转站').click();
  finish();
  await dialog.locator('.news-picker-grid[aria-busy="false"]').waitFor();
  assert.deepEqual(stationReads.map(read => read.ids[0]), [1, 31]);
  assert.equal(await album.inputValue(), '7');
  await dialog.getByText('已选 4 / 30 张').waitFor();
  assert.deepEqual(await order(), [2, 3, 1, 31]);
  // New station data must still be picked up on the next click.
  await page.evaluate(row => window.addStationPhotos([row]), picture(32, 7));
  await button('中转站').click();
  await button('加载更多').click();
  await pick(32).waitFor();
  assert.deepEqual(stationReads.at(-1).ids, [31, 32]);
  assert.deepEqual(await order(), [2, 3, 1, 31]);
});

test('reordering the tray during station paging keeps both the new order and the album additions', async t => {
  const { dialog, button, finish, order, stationReads, pick } = await pendingStationAlbum(t);
  await button('将照片 3 前移').click();
  assert.deepEqual(await order(), [3, 2]);
  finish();
  await pick(31).waitFor();
  await dialog.getByRole('button', { name: '使用所选照片', disabled: false }).waitFor();
  assert.deepEqual(await order(), [3, 2, 1, 31]);
  assert.deepEqual(stationReads.map(read => read.ids[0]), [1, 31]);
});

test('reducing capacity to the current selection unblocks confirmation during a slow station page', async t => {
  const { page, dialog, button, finish, order, pick } = await pendingStationAlbum(t);
  await page.evaluate(() => window.renderPicker(8, undefined, false, 2));
  await dialog.getByText('已选 2 / 2 张').waitFor();
  assert.ok(await button('使用所选照片').isEnabled());
  finish();
  await pick(31).waitFor();
  assert.deepEqual(await order(), [2, 3]);
});

test('a revoked station filter stays on all sources when its album reappears on the next page', async t => {
  const { page, dialog, pick, order } = await fixture(t, {}, ids =>
    ids.length === 1 && ids[0] === 1 ? [] : ids.map(id => picture(id, [1, 31].includes(id) ? 7 : 8)));
  await page.evaluate(rows => window.addStationPhotos(rows), Array.from({ length: 31 }, (_, i) => picture(i + 1, 7)));
  const button = name => dialog.getByRole('button', { name, exact: true });
  const album = dialog.getByRole('combobox', { name: '来源相册' });
  await button('中转站').click();
  await album.selectOption('7');
  await pick(1).click();
  await button('使用所选照片').click();
  await dialog.getByRole('alert').getByText(/已不可用/).waitFor();
  assert.equal(await album.inputValue(), 'all');
  await pick(2).click();
  await button('加载更多').click();
  await pick(31).waitFor();
  assert.equal(await album.inputValue(), 'all');
  assert.equal(await pick(2).count(), 1);
  assert.deepEqual(await order(), [2]);
});

test('station page counts distinguish checked photos from a complete album', async t => {
  const { page, dialog, stationReads, order } = await fixture(t, {}, ids =>
    ids.filter(id => id === 1 || id === 61).map(id => picture(id, 7)));
  await page.evaluate(rows => window.addStationPhotos(rows), Array.from({ length: 61 }, (_, i) => picture(i + 1, 7)));
  await dialog.getByRole('button', { name: '中转站' }).click();
  const album = dialog.getByRole('combobox', { name: '来源相册' });
  await album.selectOption('7');
  const label = album.locator('option:checked');
  assert.match(await label.textContent(), /已核对 1 张/);
  await dialog.getByRole('button', { name: '选择本相册' }).click();
  await dialog.getByText('已选 2 / 30 张').waitFor();
  assert.match(await label.textContent(), /（2 张）/);
  assert.deepEqual(await order(), [1, 61]);
  assert.deepEqual(stationReads.map(read => read.ids[0]), [1, 31, 61]);
});

test('station pagination skips records without a usable ID before splitting pages', async t => {
  const { page, dialog, pick, stationReads } = await fixture(t);
  const old = Array.from({ length: 29 }, (_, i) => ({ url: '/original/old-' + i + '.svg' }));
  await page.evaluate(rows => window.addStationPhotos(rows), [...old, picture(1, 7), picture(2, 7)]);
  await dialog.getByRole('button', { name: '中转站' }).click();
  await pick(1).waitFor();
  assert.deepEqual(stationReads.map(read => read.ids), [[1, 2]]);
  assert.equal(await pick(2).count(), 1);
  assert.equal(await dialog.getByRole('button', { name: '加载更多' }).count(), 0);
});

test('revoking the final station photo shows the empty state instead of a blank grid', async t => {
  let revoked = false;
  const { page, dialog, pick, order } = await fixture(t, {}, ids => revoked ? [] : ids.map(id => picture(id, 7)));
  await page.evaluate(rows => window.addStationPhotos(rows), [picture(1, 7)]);
  await dialog.getByRole('button', { name: '中转站' }).click();
  await pick(1).click();
  revoked = true;
  await dialog.getByRole('button', { name: '使用所选照片' }).click();
  await dialog.getByRole('alert').getByText(/已不可用/).waitFor();
  assert.deepEqual(await order(), []);
  assert.equal(await dialog.getByText('中转站暂无当前小组可用的照片').count(), 1);
});

test('sparse 1000-photo station spans every page exactly once and stays usable', { timeout: 30000 }, async t => {
  const { page, dialog, pick, order, stationReads, originals } = await fixture(t, {}, ids =>
    ids.map(id => picture(id, id === 1 || id === 1000 ? 7 : 8)));
  const ids = Array.from({ length: 1000 }, (_, i) => i + 1);
  await page.evaluate(rows => window.addStationPhotos(rows), ids.map(id => picture(id, 7)));
  const button = name => dialog.getByRole('button', { name, exact: true });
  await button('中转站').click();
  await pick(1).waitFor();
  await dialog.getByRole('combobox', { name: '来源相册' }).selectOption('7');
  await button('选择本相册').click();
  await dialog.getByText('已选 2 / 30 张').waitFor({ timeout: 15000 });
  assert.deepEqual(await order(), [1, 1000]);
  assert.equal(stationReads.length, 34);
  assert.deepEqual(stationReads.flatMap(x => x.ids), ids);
  assert.deepEqual(originals, []);
  assert.ok(await button('使用所选照片').isEnabled());
});

test('clearing the tray during a station fill cancels the batch and leaves checked pages reusable', async t => {
  const { button, finish, order, stationReads, pick, dialog } = await pendingStationAlbum(t);
  await button('清空选择').click();
  finish();
  await pick(31).waitFor();
  assert.deepEqual(await order(), []);
  await button('选择本相册').click();
  await dialog.getByText('已选 2 / 30 张').waitFor();
  assert.deepEqual(await order(), [1, 31]);
  assert.equal(stationReads.length, 2);
});

test('a later station read can show newly granted photos without restoring a revoked selection', async t => {
  let revoked = false;
  const { page, dialog, pick, order, stationReads } = await fixture(t, {}, ids => revoked ? [] : ids.map(id => picture(id, 7)));
  await page.evaluate(rows => window.addStationPhotos(rows), [picture(1, 7)]);
  const button = name => dialog.getByRole('button', { name, exact: true });
  await button('中转站').click();
  await pick(1).click();
  revoked = true;
  await button('使用所选照片').click();
  await dialog.getByRole('alert').getByText(/已不可用/).waitFor();
  await button('相册').click();
  await dialog.getByRole('button', { name: /会议一/ }).waitFor();
  revoked = false;
  await button('中转站').click();
  await dialog.locator('.news-picker-grid[aria-busy="false"]').waitFor({ state: 'attached' });
  assert.deepEqual(stationReads.map(r => r.ids), [[1], [1], [1]]);
  assert.equal(await pick(1).count(), 1);
  assert.deepEqual(await order(), []);
});

test('fresh album pages show every reauthorized photo explicitly selected in the station', async t => {
  let readable = false;
  const { page, dialog, pick, order, stationReads, photoPages } = await fixture(t, {}, ids =>
    readable ? ids.map(id => picture(id, 3)) : []);
  const button = name => dialog.getByRole('button', { name, exact: true });
  const first = Array.from({ length: 30 }, (_, i) => 200 - i);
  const station = [...first.slice(0, 29), 160];
  await page.evaluate(rows => window.addStationPhotos(rows), station.map(id => picture(id, 3)));
  await dialog.getByRole('button', { name: /长相册/ }).click();
  await button('选择本页').click();
  assert.deepEqual(await order(), first);
  await button('使用所选照片').click();
  await dialog.getByRole('alert').getByText(/已不可用/).waitFor();
  assert.deepEqual(await order(), []);

  readable = true;
  await button('中转站').click();
  await dialog.getByRole('combobox', { name: '来源相册' }).selectOption('3');
  assert.deepEqual(await order(), [], '重新授权不能自动恢复选择');
  await button('选择本相册').click();
  assert.equal(await pick(160).getAttribute('aria-pressed'), 'true');
  assert.deepEqual(stationReads.map(read => read.ids), [first, station]);
  const chosen = await order();

  await button('相册').click();
  await dialog.getByRole('button', { name: /长相册/ }).click();
  await button('加载更多').click();
  await pick(160).waitFor();
  assert.deepEqual(photoPages.map(([id, cursor]) => [id, cursor]), [['3', ''], ['3', ''], ['3', '161']]);
  assert.deepEqual(await order(), chosen);
  const pressed = await dialog.locator('.news-picker-photo[aria-pressed="true"]')
    .evaluateAll(nodes => nodes.map(node => Number(node.ariaLabel.split(' ').pop())));
  assert.deepEqual(pressed, chosen, '同一相册两页均已重新返回，所有手动选中的照片都应可在相册取消');
  await pick(200).click();
  assert.equal(await pick(200).getAttribute('aria-pressed'), 'false');
  assert.deepEqual(await order(), chosen.slice(1));
  assert.equal(await pick(171).count(), 0, '未重新授权的原选择不可恢复');
});

test('a late station confirmation cannot close the picker after switching sources', async t => {
  const settle = Promise.withResolvers();
  t.after(settle.resolve);
  const { page, dialog, pick, order } = await fixture(t, {}, async ids => {
    if (ids.length === 1) await settle.promise;
    return ids.map(id => picture(id, 7));
  });
  const button = name => dialog.getByRole('button', { name, exact: true });
  await page.evaluate(rows => window.addStationPhotos(rows), [picture(1, 7), picture(2, 7)]);
  await button('中转站').click();
  await pick(1).click();
  await Promise.all([page.waitForRequest('**/api/photos/station-items'), button('使用所选照片').click()]);
  await button('相册').click();
  await dialog.getByRole('button', { name: /会议一/ }).waitFor();
  settle.resolve();
  await dialog.getByRole('button', { name: '使用所选照片', disabled: false }).waitFor();
  assert.equal(await page.evaluate(() => window.confirmed?.map(row => row.id)), undefined);
  assert.deepEqual(await order(), [1]);
});

test('station album filtering on a narrow replacement picker exposes no bulk action or cached title', async t => {
  const { page, stationReads } = await fixture(t, {
    viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true,
  }, ids => ids.map(id => ({ ...picture(id, id), projectTitle: id === 2 ? null : '春季运动会'.repeat(12) })));
  await page.evaluate(async rows => {
    await window.addStationPhotos(rows);
    window.renderPicker(9, undefined, true);
  }, [1, 2].map(id => ({ ...picture(id, 1), projectTitle: '旧相册名' })));
  const dialog = page.getByRole('dialog', { name: '选择替换照片' });
  await dialog.getByRole('button', { name: '中转站' }).tap();
  const album = dialog.getByRole('combobox', { name: '来源相册' });
  await album.selectOption('1');
  assert.ok(await album.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth));
  await album.selectOption('2');
  assert.doesNotMatch(await album.textContent(), /旧相册名/);
  assert.equal(await dialog.getByRole('button', { name: '选择本相册' }).count(), 0);
  assert.equal(await dialog.getByRole('button', { name: '选择照片 1' }).count(), 0);
  await dialog.getByRole('button', { name: '选择照片 2' }).tap();
  await dialog.getByRole('button', { name: '确认更换' }).tap();
  await page.waitForFunction(() => Array.isArray(window.confirmed));
  assert.deepEqual(await page.evaluate(() => window.confirmed.map(photo => [photo.id, photo.projectTitle])), [[2, '']]);
  assert.deepEqual(stationReads.map(read => read.ids), [[1, 2], [2]]);
});

test('station lookup errors are retryable and manuscript illustrations stay available', async t => {
  let attempts = 0;
  const { page, dialog, pick, order, stationReads } = await fixture(t, {}, () => {
    attempts += 1;
    return attempts === 1 ? null : [];
  });
  await page.evaluate(({ material, station }) => {
    window.renderPicker(9, [material]);
    return window.addStationPhotos([station]);
  }, { material: picture(70, 2), station: picture(71, 3) });
  await pick(70).click();
  await dialog.getByRole('button', { name: '中转站', exact: true }).click();
  await dialog.getByRole('alert').getByText('暂时无法核对照片').waitFor();
  assert.equal(await pick(71).count(), 0);
  assert.deepEqual(await order(), [70]);
  await dialog.getByRole('button', { name: '重试', exact: true }).click();
  await dialog.getByText('中转站暂无当前小组可用的照片').waitFor();
  assert.deepEqual(stationReads, Array(2).fill({ method: 'POST', ids: [71], workspace: '9' }));
  await dialog.getByRole('button', { name: '本稿配图', exact: true }).click();
  await pick(70).waitFor();
  assert.equal(await pick(70).getAttribute('aria-pressed'), 'true');
});

for (const status of [404, 405]) {
  test(`station picker falls back to the scoped legacy GET after HTTP ${status}`, async t => {
    const { page, dialog, pick, stationReads } = await fixture(t, {}, undefined, status);
    await page.evaluate(() => window.addStationPhotos([{ id: 59, url: '/original/stale-59.svg' }]));
    await dialog.getByRole('button', { name: '中转站', exact: true }).click();
    await pick(59).click();
    await dialog.getByRole('button', { name: '使用所选照片' }).click();
    await page.waitForFunction(() => Array.isArray(window.confirmed));
    assert.deepEqual(await page.evaluate(() => window.confirmed.map(photo => photo.url)), ['/original/59.svg']);
    assert.deepEqual(stationReads, [
      { method: 'POST', ids: [59], workspace: '8' },
      { method: 'GET', ids: [59], workspace: '8' },
      { method: 'POST', ids: [59], workspace: '8', projection: 'editor' },
      { method: 'GET', ids: [59], workspace: '8' },
    ]);
  });
}

async function coordinates(locator) {
  const box = await locator.boundingBox();
  assert.ok(box);
  return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
}

test('mouse, keyboard and removal update the same selection order', async t => {
  const { page, dialog, pick, selected, order } = await fixture(t);
  await dialog.getByRole('button', { name: /会议一/ }).click();
  await pick(90).click();
  await pick(89).click();
  const handle = id => selected.getByRole('button', { name: '调整照片 ' + id + ' 的顺序', exact: true });
  const from = await coordinates(handle(90)), to = await coordinates(handle(89));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
  assert.deepEqual(await order(), [89, 90]);
  await handle(90).press('Home');
  assert.deepEqual(await order(), [90, 89]);
  await selected.getByRole('button', { name: '移除照片 90', exact: true }).click();
  assert.deepEqual(await order(), [89]);
  assert.ok(await handle(89).evaluate(button => document.activeElement === button));
  assert.equal(await pick(90).getAttribute('aria-pressed'), 'false');
  await dialog.getByRole('button', { name: '使用所选照片' }).click();
  await page.waitForFunction(() => Array.isArray(window.confirmed));
  assert.deepEqual(await page.evaluate(() => window.confirmed.map(photo => photo.id)), [89]);
});

test('touch drag and tap controls reorder without losing selected photos', async t => {
  const { page, dialog, pick, selected, order } = await fixture(t, {
    viewport: { width: 390, height: 760 }, hasTouch: true, isMobile: true,
  });
  await dialog.getByRole('button', { name: /会议一/ }).tap();
  await pick(90).tap();
  await pick(89).tap();
  const handle = id => selected.getByRole('button', { name: '调整照片 ' + id + ' 的顺序', exact: true });
  // Wait for the second card to settle before measuring either touch point.
  await handle(89).scrollIntoViewIfNeeded();
  // Releasing over the other card's remove button must only reorder.
  const from = await coordinates(handle(90));
  const to = await coordinates(selected.getByRole('button', { name: '移除照片 89', exact: true }));
  const session = await page.context().newCDPSession(page);
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
  await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [to] });
  await selected.locator('[data-photo-id="89"][data-drop-target]').waitFor();
  // Hold still past Chromium's 80 ms velocity cutoff before lifting. A fling
  // consumes the next tap as a stop gesture on Linux.
  await page.waitForTimeout(100);
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await selected.locator('[data-photo-id="89"]:first-child').waitFor();
  assert.deepEqual(await order(), [89, 90]);
  await selected.getByRole('button', { name: '将照片 90 前移', exact: true }).tap();
  await selected.locator('[data-photo-id="90"]:first-child').waitFor();
  assert.deepEqual(await order(), [90, 89]);
  await selected.getByRole('button', { name: '将照片 89 移至首位', exact: true }).tap();
  await selected.locator('[data-photo-id="89"]:first-child').waitFor();
  await dialog.getByRole('button', { name: '使用所选照片' }).tap();
  await page.waitForFunction(() => Array.isArray(window.confirmed));
  assert.deepEqual(await page.evaluate(() => window.confirmed.map(photo => photo.id)), [89, 90]);
});

test('320px tray fits two sets of controls and cancels edge scrolling without losing focus', async t => {
  const { page, pick, selected, order } = await fixture(t, {
    viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true,
  });
  const ids = [70, 71, 72];
  await page.evaluate(rows => window.renderPicker(9, rows), ids.map(id => picture(id, 2)));
  for (const id of ids) await pick(id).tap();
  const first = selected.getByRole('button', { name: '调整照片 70 的顺序' });
  await first.scrollIntoViewIfNeeded();
  const controls = await selected.evaluate(strip => {
    const tray = strip.getBoundingClientRect();
    const buttons = [...strip.querySelectorAll('li:nth-child(-n+2) .news-picker-selection-controls button')];
    const boxes = buttons.map(button => button.getBoundingClientRect());
    return boxes.map((box, i) => {
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return box.left >= tray.left && box.right <= tray.right && box.top >= tray.top && box.bottom <= tray.bottom &&
        buttons[i].contains(hit) && boxes.every((other, j) => i === j || box.right <= other.left ||
          box.left >= other.right || box.bottom <= other.top || box.top >= other.bottom);
    });
  });
  assert.deepEqual(controls, Array(10).fill(true));

  const from = await coordinates(first);
  const tray = await selected.boundingBox();
  const edge = { x: Math.floor(tray.x + tray.width - 5), y: from.y };
  const session = await page.context().newCDPSession(page);
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
  await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [edge] });
  await selected.locator('[data-drop-target]').waitFor();
  assert.ok(await selected.evaluate(strip => strip.scrollLeft > 0));
  await session.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  await selected.locator('[data-drop-target]').waitFor({ state: 'detached' });
  assert.equal(await selected.evaluate(strip => strip.scrollLeft), 0);

  assert.ok(await first.evaluate(button => button === document.activeElement));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(edge.x, edge.y);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.equal(await page.evaluate(() => window.closedPicker), undefined);
  assert.equal(await selected.evaluate(strip => strip.scrollLeft), 0);
  assert.deepEqual(await order(), ids);
  await page.keyboard.press('End');
  assert.deepEqual(await order(), [71, 72, 70]);
  assert.ok(await first.evaluate(button => button === document.activeElement));
});

test('existing bulk selection, paging and clearing keep the 30-photo limit and a visible tray', async t => {
  const { dialog, pick, selected, order, photoPages } = await fixture(t, { viewport: { width: 460, height: 680 } });
  await dialog.getByRole('button', { name: /长相册/ }).click();
  await pick(200).waitFor();
  await dialog.getByRole('combobox', { name: '时间线环节' }).selectOption({ label: '未归类' });
  await dialog.getByRole('button', { name: '选择本页', exact: true }).click();
  await dialog.getByRole('status').filter({ hasText: '30 / 30' }).waitFor();
  await dialog.getByRole('button', { name: '加载更多', exact: true }).click();
  await pick(160).click();
  assert.equal(await pick(160).getAttribute('aria-pressed'), 'false');
  assert.equal((await order()).length, 30);
  assert.deepEqual(photoPages, [['3', '', '40', '8'], ['3', '161', '40', '8']]);
  const tray = await selected.boundingBox();
  assert.ok(tray.y >= 0 && tray.y + tray.height <= 680);
  const beforeMove = await order();
  const eleventh = beforeMove[10];
  const promote = selected.getByRole('button', { name: `将照片 ${eleventh} 移至首位`, exact: true });
  await promote.press('Enter');
  assert.deepEqual(await order(), [eleventh, ...beforeMove.filter(id => id !== eleventh)]);
  assert.ok(await promote.isDisabled());
  assert.ok(await selected.getByRole('button', { name: `调整照片 ${eleventh} 的顺序` })
    .evaluate(button => button === document.activeElement));
  await dialog.getByRole('button', { name: '清空选择', exact: true }).click();
  await pick(160).click();
  assert.deepEqual(await order(), [160]);
});


test('one poster leaves 29 gallery places across bulk selection, manual replacement and confirmation', async t => {
  const { page, dialog, pick, order, stationReads } = await fixture(t);
  await page.evaluate(rows => window.renderPicker(9, undefined, false, 29, rows), [190, 60].map(id => picture(id, 2)));
  await dialog.getByText('已选 2 / 29 张').waitFor();
  await dialog.getByRole('button', { name: /长相册/ }).click();
  await dialog.getByRole('button', { name: '选择本页' }).click();
  const full = dialog.getByText('已选 29 / 29 张，已达上限');
  await full.waitFor();
  const ids = [190, 60, ...Array.from({ length: 28 }, (_, i) => 200 - i).filter(id => id !== 190)];
  assert.deepEqual(await order(), ids);
  await pick(190).click();
  await dialog.getByText('已选 28 / 29 张', { exact: true }).waitFor();
  await pick(170).click();
  await pick(169).click();
  await full.waitFor();
  assert.equal(await pick(169).getAttribute('aria-pressed'), 'false');
  await dialog.getByRole('button', { name: '使用所选照片' }).click();
  await page.waitForFunction(() => Array.isArray(window.confirmed));
  const expected = [...ids.slice(1), 170];
  assert.deepEqual(await page.evaluate(() => window.confirmed.map(photo => photo.id)), expected);
  assert.deepEqual(stationReads, [{ method: 'POST', ids: expected, workspace: '9', projection: 'editor' }]);
});

test('zero gallery places allow only an empty confirmation and skip station lookups', async t => {
  const { page, dialog, pick, order, stationReads } = await fixture(t);
  await page.evaluate(photo => window.renderPicker(9, undefined, false, 0, [photo]), picture(60, 2));
  await dialog.getByText('已选 0 / 0 张，已达上限').waitFor();
  await dialog.getByRole('button', { name: /会议一/ }).click();
  await pick(90).click();
  await dialog.getByRole('button', { name: '选择本页' }).click();
  assert.deepEqual(await order(), []);
  await dialog.getByRole('button', { name: '使用所选照片' }).click();
  assert.deepEqual(await page.evaluate(() => window.confirmed), []);
  await page.evaluate(() => window.renderPicker(9, undefined, true, 0));
  const replacement = page.getByRole('dialog', { name: '选择替换照片' });
  await replacement.getByText('已达上限，无法再添加照片').waitFor();
  assert.ok(await replacement.getByRole('button', { name: '确认更换' }).isDisabled());
  await page.evaluate(() => window.renderTarget({ photos: [], maxPhotos: 0, accept: true }));
  await page.locator('#target').waitFor();
  assert.equal(await page.evaluate(() => window.dropAll()), undefined);
  await page.getByText('已达上限，无法再添加照片').waitFor();
  assert.deepEqual(stationReads, []);
});

for (const accept of [false, true]) {
  test(`station drop fills only remaining places and reports success only on acceptance (accept=${accept})`, async t => {
    const { page, stationReads } = await fixture(t, {}, ids => ids.filter(id => id !== 2).map(id => picture(id, 2)));
    const ids = Array.from({ length: 32 }, (_, i) => i + 1);
    await page.evaluate(async ({ rows, accept }) => {
      await window.addStationPhotos(rows);
      window.renderTarget({ photos: [rows[0]], maxPhotos: 29, accept });
    }, { rows: ids.map(id => picture(id, 2)), accept });
    await page.locator('#target').waitFor();
    assert.deepEqual(await page.evaluate(() => window.dropAll()), [1, ...ids.slice(2, 30)]);
    assert.deepEqual(stationReads, [{ method: 'POST', ids: ids.slice(1, 31), workspace: '8', projection: 'editor' }]);
    assert.equal(await page.locator('.mamage-toast-root').textContent(), accept ? '已添加 28 张活动照片，已达上限' : '');
  });
}

test('reducing gallery capacity during confirmation cancels the old selection and preserves the album', async t => {
  const started = Promise.withResolvers();
  const settle = Promise.withResolvers();
  t.after(settle.resolve);
  const { page, dialog, pick, order, photoPages, stationReads } = await fixture(t, {}, async ids => {
    if (ids.length > 1) { started.resolve(); await settle.promise; }
    return ids.map(id => picture(id, 1));
  });
  await dialog.getByRole('button', { name: /会议一/ }).click();
  await pick(89).click();
  await pick(90).click();
  const confirm = dialog.getByRole('button', { name: '使用所选照片' });
  await confirm.click();
  await started.promise;
  const canceled = page.waitForEvent('requestfailed', { predicate: req => req.url().endsWith('/station-items') });
  await page.evaluate(() => window.renderPicker(8, undefined, false, 1));
  await canceled;
  settle.resolve();
  await dialog.getByText('已选 1 / 1 张，已达上限').waitFor();
  assert.deepEqual(await order(), [89]);
  assert.equal(await pick(90).getAttribute('aria-pressed'), 'false');
  assert.equal(await page.evaluate(() => window.confirmed), undefined);
  await confirm.click();
  await page.waitForFunction(() => Array.isArray(window.confirmed));
  assert.deepEqual(await page.evaluate(() => window.confirmed.map(photo => photo.id)), [89]);
  assert.deepEqual(stationReads.map(read => read.ids), [[89, 90], [89]]);
  assert.equal(photoPages.length, 1);
});

test('a late real section opens directly and pages only its own photos', async t => {
  const { dialog, pick, order, sectionPages } = await fixture(t, {}, undefined, undefined, true);
  await dialog.getByRole('button', { name: /长相册/ }).click();
  await pick(400).waitFor();
  await pick(400).click();
  const section = dialog.getByRole('combobox', { name: '时间线环节' });
  await section.selectOption({ label: '颁奖' });
  await pick(150).click();
  assert.equal(await pick(400).count(), 0);
  const more = dialog.getByRole('button', { name: '加载更多', exact: true });
  await more.click();
  await pick(109).click();
  assert.equal(await more.count(), 0);
  assert.deepEqual(sectionPages, [[null, '', true], ['8', '', false], ['8', '111', false]]);
  await section.selectOption({ label: '未归类' });
  await pick(10).click();
  assert.equal(await pick(109).count(), 0);
  assert.deepEqual(sectionPages.at(-1), ['unassigned', '', false]);
  assert.deepEqual(await order(), [400, 150, 109, 10]);
});


test('an older server answering a section request cannot add unrelated photos', async t => {
  const { dialog, pick, order, sectionPages } = await fixture(t, {}, undefined, undefined, 'mixed');
  await dialog.getByRole('button', { name: /长相册/ }).click();
  await pick(400).waitFor();
  await dialog.getByRole('combobox', { name: '时间线环节' }).selectOption({ label: '颁奖' });
  await dialog.getByText('已加载的照片中暂无此环节，可继续加载。', { exact: true }).waitFor();
  assert.equal(await pick(400).count(), 0);
  assert.equal(await dialog.getByRole('button', { name: '选择本页' }).isDisabled(), true);
  await dialog.getByRole('button', { name: '加载更多' }).click();
  await pick(150).click();
  assert.deepEqual(sectionPages, [[null, '', true], ['8', '', false], ['8', '361', false]]);
  assert.deepEqual(await order(), [150]);
});

test('confirmation rechecks one ordered batch, reports revoked photos, and uses the moved album', async t => {
  let moved = false;
  const { page, dialog, pick, order, stationReads } = await fixture(t, {}, ids =>
    [...ids].reverse().flatMap(id => moved && id === 501 ? [] : [{
      ...picture(id, moved && id === 502 ? 3 : 2),
      projectTitle: moved && id === 502 ? '新相册' : '旧相册',
      eventDate: moved && id === 502 ? '2026-12-26' : '2026-12-25',
    }]));
  await page.evaluate(rows => window.addStationPhotos(rows), [501, 502, 503].map(id => picture(id, 2)));
  await dialog.getByRole('button', { name: '中转站', exact: true }).click();
  for (const id of [503, 501, 502]) await pick(id).click();
  moved = true;
  const confirm = dialog.getByRole('button', { name: '使用所选照片' });
  await confirm.click();
  await dialog.getByRole('alert').getByText(/原第 2 张照片在当前小组已不可用/).waitFor();
  assert.equal(await page.evaluate(() => window.confirmed), undefined);
  assert.deepEqual(await order(), [503, 502]);
  assert.equal(await pick(501).count(), 0);
  assert.deepEqual(stationReads.slice(1), [
    { method: 'POST', ids: [503, 501, 502], workspace: '8', projection: 'editor' },
  ]);
  await confirm.click();
  await page.waitForFunction(() => Array.isArray(window.confirmed));
  assert.deepEqual(await page.evaluate(() => window.confirmed.map(({ id, projectId, projectTitle, eventDate }) =>
    [id, projectId, projectTitle, eventDate])), [[503, 2, '旧相册', '2026-12-25'], [502, 3, '新相册', '2026-12-26']]);
  assert.deepEqual(stationReads.slice(2), [
    { method: 'POST', ids: [503, 502], workspace: '8', projection: 'editor' },
  ]);
});

test('confirmation ignores delayed authorization after a workspace switch', async t => {
  const started = Promise.withResolvers();
  const settle = Promise.withResolvers();
  t.after(settle.resolve);
  const { page, dialog, pick, order, stationReads } = await fixture(t, {}, async (ids, workspace) => {
    if (workspace === '8') { started.resolve(); await settle.promise; }
    return ids.map(id => picture(id, Number(workspace)));
  });
  await dialog.getByRole('button', { name: /会议一/ }).click();
  await pick(90).click();
  await dialog.getByRole('button', { name: '使用所选照片' }).click();
  await started.promise;
  const failure = page.waitForEvent('requestfailed', { predicate: req => req.url().endsWith('/station-items') });
  await page.evaluate(() => window.renderPicker(9));
  await failure;
  settle.resolve();
  assert.deepEqual(await order(), []);
  assert.equal(await page.evaluate(() => window.confirmed), undefined);
  await dialog.getByRole('button', { name: /会议一/ }).click();
  await pick(90).click();
  await dialog.getByRole('button', { name: '使用所选照片' }).click();
  await page.waitForFunction(() => Array.isArray(window.confirmed));
  assert.deepEqual(stationReads.map(({ workspace }) => workspace), ['8', '9']);
  assert.equal(await page.evaluate(() => window.confirmed[0].projectId), 9);
});

test('a shared single photo can be checked without private fields and disappears after revocation', async t => {
  const { page, otherRequests, stationReads } = await fixture(t, {}, (ids, workspace) =>
    workspace === '8' ? ids.map(id => ({ ...picture(id, 2), projectTitle: null, originalFilename: null })) : []);
  await page.evaluate(() => window.renderSource(51));
  const preview = page.getByRole('dialog', { name: '照片预览' });
  await preview.locator('img[src="/original/51.svg"]').waitFor();
  await preview.getByText('稿件手写图题', { exact: true }).waitFor();
  assert.equal(await preview.getByText('暂无描述', { exact: true }).count(), 1);
  assert.deepEqual(stationReads, [{ method: 'POST', ids: [51], workspace: '8', projection: 'editor' }]);
  await page.evaluate(() => window.renderSource(51, 9));
  await preview.getByText('这张照片已移除或当前没有查看权限', { exact: true }).waitFor();
  assert.equal(await preview.locator('img').count(), 0);
  assert.equal(await preview.getByText('稿件手写图题').count(), 0);
  assert.deepEqual(otherRequests, []);
});

test('revoked manuscript photo offers albums and a scoped recheck before a separate replacement confirmation', async t => {
  let reads = 0;
  const { page, stationReads } = await fixture(t, {}, ids => {
    reads++;
    if (reads <= 2) return [];
    return ids.map(id => ({ ...picture(id, 2), url: '/original/current-' + reads + '.svg',
      thumbUrl: '/thumb/current-' + reads + '.svg' }));
  });
  await page.evaluate(photo => window.renderPicker(9, [photo], true), picture(70, 2));
  const dialog = page.getByRole('dialog', { name: '选择替换照片', exact: true });
  const button = name => dialog.getByRole('button', { name, exact: true });
  const photo = button('选择照片 70');
  const confirm = button('确认更换');
  const empty = dialog.getByText('本稿配图暂不可用，可切换到相册选图。', { exact: true });
  await photo.click();
  await confirm.click();
  await empty.waitFor();
  assert.ok(await confirm.isDisabled());
  assert.equal(await photo.count(), 0);
  await button('从相册选图').click();
  const search = dialog.getByRole('textbox', { name: '搜索活动相册', exact: true });
  assert.ok(await search.evaluate(input => document.activeElement === input), '空态切到相册后焦点应落在搜索框');
  await dialog.getByRole('button', { name: /会议一/ }).click();
  await button('选择照片 90').click();
  assert.ok(await confirm.isEnabled());
  await button('选择照片 90').click();
  await button('本稿配图').click();
  await empty.waitFor();
  const retry = button('重新核验本稿配图');
  await retry.click();
  await dialog.getByText('重新核验后仍无可用配图，请从相册选图。', { exact: true }).waitFor();
  assert.equal(await photo.count(), 0);
  assert.ok(await confirm.isDisabled());
  await retry.click();
  await photo.locator('img[src$="/thumb/current-3.svg"]').waitFor();
  assert.equal(await photo.getAttribute('aria-pressed'), 'false');
  assert.ok(await confirm.isDisabled());
  assert.equal(await page.evaluate(() => window.confirmed), undefined);
  await photo.click();
  await confirm.click();
  await page.waitForFunction(() => Array.isArray(window.confirmed));
  assert.deepEqual(await page.evaluate(() => window.confirmed.map(({ id, url }) => [id, url])), [[70, '/original/current-4.svg']]);
  assert.deepEqual(stationReads, Array(4).fill({ method: 'POST', ids: [70], workspace: '9', projection: 'editor' }));
});

test('a failed confirmation keeps the current selection available for retry', async t => {
  let fail = true;
  const { page, dialog, pick, order, stationReads } = await fixture(t, {}, ids =>
    fail ? null : ids.map(id => picture(id, 1)));
  await dialog.getByRole('button', { name: /会议一/ }).click();
  await pick(90).click();
  const confirm = dialog.getByRole('button', { name: '使用所选照片' });
  await confirm.click();
  await dialog.getByRole('alert').getByText('暂时无法核对所选照片，请重试。').waitFor();
  assert.deepEqual(await order(), [90]);
  assert.equal(await page.evaluate(() => window.confirmed), undefined);
  fail = false;
  await confirm.click();
  await page.waitForFunction(() => Array.isArray(window.confirmed));
  assert.deepEqual(stationReads.map(({ ids }) => ids), [[90], [90]]);
  assert.deepEqual(await page.evaluate(() => window.confirmed.map(({ id }) => id)), [90]);
});
