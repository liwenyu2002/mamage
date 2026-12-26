const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { before, after, test } = require('node:test');
const { chromium } = createRequire(path.resolve(__dirname, '../../server/package.json'))('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://station-drag-scope.fixture';
const stationItemsPath = '/api/photos/station-items';
const stationMime = 'application/x-mamage-station-photos';
const scopeMime = 'application/x-mamage-photo-scope-v1';
const photo = id => ({ id, photoId: id, projectId: 1, title: `照片 ${id}`, url: '/photo.svg', thumbUrl: '/photo.svg' });
let browser, assets, html;

before(async () => {
  const { build } = await import('vite');
  const input = path.join(root, 'src/station-drag-scope-fixture.jsx');
  const { output } = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
    plugins: [{
      name: 'station-drag-scope-fixture',
      resolveId: id => id === input ? id : null,
      load(id) {
        if (id !== input) return;
        return `
          import React from 'react';
          import { createAppRoot } from './createAppRoot';
          import TransferStation from './TransferStation';
          import CollegeWindow from './CollegeWindow';
          import useNewsStationDrop from './useNewsStationDrop';
          import { addMany, setStationUser } from './services/transferStore';
          import { bindTabWorkspace, setToken } from './services/sessionToken';
          import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
          import { readDraggedPhotos, writeDraggedPhotos } from './utils/photoDrag';
          import './global.css';
          import './ui/liquidGlassKit.css';

          setToken('isolated-drag-fixture');
          const app = createAppRoot();
          const source = new URL(location.href).searchParams.get('source');
          function DropTarget({ unitId }) {
            const [selectedPhotos, setSelectedPhotos] = React.useState([]);
            const { checking, dropProps } = useNewsStationDrop({ workspaceId: unitId, selectedPhotos, onAccept: setSelectedPhotos });
            return <div id="drop" {...dropProps} aria-busy={checking}><output>{selectedPhotos.map(photo => photo.id).join(',')}</output></div>;
          }
          window.show = (unitId, mode = 'news', accountWide = false) => {
            bindTabWorkspace(workspaceHeaders(unitId));
            setStationUser(7, accountWide ? undefined : { organizationId: 1, unitId });
            app.render(source ? <TransferStation enableDraftPhotoDrag /> :
              mode === 'college' ? <CollegeWindow unitId={unitId} /> : <DropTarget unitId={unitId} />);
          };
          window.seed = addMany;
          window.logout = () => { setToken(null); setStationUser(null); };
          window.deliver = (selector, entries) => {
            const transfer = new DataTransfer();
            for (const [type, value] of entries) transfer.setData(type, value);
            document.querySelector(selector).dispatchEvent(new DragEvent('drop', {
              dataTransfer: transfer, bubbles: true, cancelable: true,
            }));
          };
          window.readPayload = entries => {
            const transfer = new DataTransfer();
            for (const [type, value] of entries) transfer.setData(type, value);
            return readDraggedPhotos(transfer).map(photo => photo.id);
          };
          window.writePayload = photos => {
            const transfer = new DataTransfer();
            writeDraggedPhotos(transfer, photos);
            return [...transfer.types].map(type => [type, transfer.getData(type)]);
          };
        `;
      },
    }],
    build: { write: false, minify: false, cssCodeSplit: false, rolldownOptions: { input } },
  });
  const css = output.filter(file => file.fileName.endsWith('.css')).map(file => `<link rel="stylesheet" href="/${file.fileName}">`).join('');
  html = `<!doctype html><meta charset="utf-8">${css}<div id="root"></div><script type="module" src="/${output.find(file => file.isEntry).fileName}"></script>`;
  assets = new Map(output.map(file => ['/' + file.fileName, file]));
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); });

async function fixture(t, intercept) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
  t.after(() => context.close());
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (url.pathname === '/photo.svg') return route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"/>' });
    const asset = assets.get(url.pathname);
    if (asset) return route.fulfill({ contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css', body: asset.code || asset.source });
    return intercept(route, url);
  });
  const open = async (unit, mode, accountWide = false) => {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(origin + (mode === 'source' ? '/?source=1' : '/'));
    await page.waitForFunction(() => window.show);
    await page.evaluate(args => window.show(...args), [unit, mode, accountWide]);
    return page;
  };
  return open;
}

const drop = (page, entries, selector = '#drop') => page.evaluate(([selector, entries]) => window.deliver(selector, entries), [selector, entries]);
const seed = (page, ids) => page.evaluate(rows => window.seed(rows), ids.map(photo));
const handoff = locator => locator.evaluate(node => {
  const transfer = new DataTransfer();
  node.dispatchEvent(new DragEvent('dragstart', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  return [...transfer.types].map(type => [type, transfer.getData(type)]);
});
const launcherDrag = page => handoff(page.locator('.station-trigger[draggable="true"]'));
const accepted = (page, ids) => page.waitForFunction(ids => document.querySelector('#drop output')?.textContent === ids, ids);

test('真实中转站单张和整批可跨同组标签页，跨组与无来源旧整批均不查询', async t => {
  const checks = [];
  const open = await fixture(t, (route, url) => {
    if (url.pathname !== stationItemsPath) return route.fulfill({ json: {} });
    const request = route.request();
    assert.equal(request.method(), 'POST');
    const { photoIds } = request.postDataJSON();
    checks.push([request.headers()['x-mamage-unit-id'], photoIds]);
    return route.fulfill({ json: { items: photoIds.filter(id => id !== 13).map(photo) } });
  });
  const source = await open(1, 'source');
  await seed(source, [11, 12, 13]);
  const same = await open(1, 'news');
  const other = await open(2, 'news');
  await seed(other, [11, 21]);

  await source.locator('.station-trigger[draggable="true"]').click();
  await source.getByTitle('展开中转预览', { exact: true }).click();
  const single = await handoff(source.locator('.transfer-preview-panel .transfer-media-item').first());
  assert.equal(new Map(single).get(stationMime), '11');
  assert.ok(new Map(single).has(scopeMime));
  assert.deepEqual(await same.evaluate(entries => window.readPayload(entries), single), [11]);
  assert.deepEqual(await other.evaluate(entries => window.readPayload(entries), single), []);
  await drop(same, single);
  await accepted(same, '11');

  const all = await launcherDrag(source);
  assert.equal(new Map(all).get(stationMime), 'all');
  await drop(other, all);
  await drop(other, [[stationMime, 'all']]);
  assert.equal(await other.locator('#drop').getAttribute('aria-busy'), 'false');
  assert.equal(await other.locator('#drop output').textContent(), '');
  assert.deepEqual(checks, [['1', [11]]]);
  await drop(same, all);
  await accepted(same, '11,12');
  assert.deepEqual(checks, [['1', [11]], ['1', [12, 13]]]);

  const photoPayload = await source.evaluate(rows => window.writePayload(rows), [photo(11)]);
  const mixed = new Map(photoPayload);
  assert.deepEqual(await other.evaluate(entries => window.readPayload(entries), [...mixed]), []);
  assert.deepEqual(await same.evaluate(entries => window.readPayload(entries), [['application/json', mixed.get('application/json')]]), [11]);
});

test('旧账号桶保留真实 legacy 拖入，已有小组绑定时仍按标签页隔离', async t => {
  const checks = [];
  const open = await fixture(t, (route, url) => {
    if (url.pathname !== stationItemsPath) return route.fulfill({ json: {} });
    const request = route.request();
    assert.equal(request.method(), 'POST');
    checks.push([request.headers()['x-mamage-unit-id'], request.postDataJSON().photoIds]);
    return route.fulfill({ json: { items: [photo(11)] } });
  });
  const legacy = await open(null, 'news', true);
  await seed(legacy, [11]);
  await drop(legacy, [[stationMime, 'all']]);
  await accepted(legacy, '11');
  const group1 = await open(1, 'source', true);
  const group2 = await open(2, 'news', true);
  await drop(group2, await launcherDrag(group1));
  assert.equal(await group2.locator('#drop output').textContent(), '');
  assert.deepEqual(checks, [['legacy', [11]]]);
});

test('写稿离开小组、返回原组或退出后丢弃进行中的校验', { timeout: 15000 }, async t => {
  const starts = [Promise.withResolvers(), Promise.withResolvers()];
  const releases = starts.map(() => Promise.withResolvers());
  t.after(() => releases.forEach(gate => gate.resolve()));
  let requests = 0;
  const open = await fixture(t, async (route, url) => {
    if (url.pathname !== stationItemsPath) return route.fulfill({ json: {} });
    const request = route.request();
    assert.equal(request.method(), 'POST');
    const index = requests++;
    starts[index].resolve([request.headers()['x-mamage-unit-id'], request.postDataJSON().photoIds]);
    await releases[index].promise;
    return route.fulfill({ json: { items: [photo(11)] } }).catch(() => {});
  });
  const source = await open(1, 'source');
  await seed(source, [11]);
  const target = await open(1, 'news');
  const all = await launcherDrag(source);
  await drop(target, all);
  assert.deepEqual(await starts[0].promise, ['1', [11]]);
  await target.evaluate(() => { window.show(2); window.show(1); });
  releases[0].resolve();
  await target.locator('#drop[aria-busy="false"]').waitFor({ state: 'attached' });
  assert.equal(await target.locator('#drop output').textContent(), '');
  await drop(target, all);
  assert.deepEqual(await starts[1].promise, ['1', [11]]);
  await target.evaluate(() => window.logout());
  releases[1].resolve();
  await target.locator('#drop[aria-busy="false"]').waitFor({ state: 'attached' });
  assert.equal(await target.locator('#drop output').textContent(), '');
});

test('学院窗拒绝其他组，按目标小组核验，同组响应在切组后丢弃', { timeout: 15000 }, async t => {
  const checks = [];
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const open = await fixture(t, async (route, url) => {
    if (url.pathname !== '/api/college-window/candidates/from-station') return route.fulfill({ json: {} });
    checks.push([route.request().headers()['x-mamage-unit-id'], route.request().postDataJSON().photoIds]);
    started.resolve();
    await release.promise;
    return route.fulfill({ json: { photos: [photo(11)], skipped: 0 } }).catch(() => {});
  });
  const source = await open(1, 'source');
  await seed(source, [11]);
  const target = await open(2, 'college');
  await target.locator('.college-window-station').waitFor();
  const all = await launcherDrag(source);
  await drop(target, all, '.college-window-station');
  await target.getByText('请从当前小组的中转站重新拖入照片。').waitFor();
  assert.deepEqual(checks, []);
  await target.evaluate(() => window.show(1, 'college'));
  await target.getByRole('button', { name: '添加中转站照片' }).waitFor({ state: 'visible' });
  await drop(target, all, '.college-window-station');
  await started.promise;
  assert.deepEqual(checks, [['1', [11]]]);
  await target.evaluate(() => window.show(2, 'college'));
  release.resolve();
  await target.getByRole('button', { name: '添加中转站照片' }).waitFor({ state: 'visible' });
  assert.equal(await target.getByText('已从中转站添加 1 张。').count(), 0);

  await target.evaluate(() => window.show(1, 'college'));
  await target.getByRole('button', { name: '添加中转站照片' }).and(target.locator(':enabled')).waitFor();
  await drop(target, all, '.college-window-station');
  await target.getByText('已从中转站添加 1 张。').waitFor();
  assert.deepEqual(checks, [['1', [11]], ['1', [11]]]);
});
