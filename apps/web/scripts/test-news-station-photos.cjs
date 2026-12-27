const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { transformFileSync } = require('@babel/core');
const { parseRecordId: parsePhotoId } = require('../src/utils/recordId.js');
const { getMediaKind } = require('../../server/lib/editor_shared/mediaKind.mjs');
const { workspaceHeaders } = require('../src/utils/workspaceHeaders.mjs');

function compile(file) {
  const { code } = transformFileSync(path.join(__dirname, '../src', file), {
    configFile: false, babelrc: false,
    plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')],
  });
  return new Function('module', 'exports', 'require', code);
}
const loadService = compile('services/newsStationPhotos.js');
const loadShared = compile('services/stationItems.js');
const loadSelection = compile('utils/newsPhotoSelection.js');
const loadDrop = compile('useNewsStationDrop.js');

function fixture(read, { bound = true } = {}) {
  const calls = [];
  let token = 'fixture-token';
  let binding = bound ? workspaceHeaders(23) : undefined;
  let scope = bound ? 'station:23' : null;
  let sharedCalls = 0;
  const getPhotoId = item => parsePhotoId(item?.id) ?? parsePhotoId(item?.photoId ?? item?.photo_id);
  const photoMedia = { getPhotoId, getMediaKind, parsePhotoId };
  const requireFixture = name => {
    switch (name) {
      case './request': return { request(url, options) {
        calls.push({ url, ...options });
        return read(url, options, calls.length);
      } };
      case './sessionToken': return {
        getToken: () => token,
        tabWorkspaceHeaders: value => value === token ? binding : undefined,
        assertCurrentSession: value => {
          if (value !== token) throw Object.assign(new Error('session changed'), { code: 'AUTH_SESSION_CHANGED' });
        },
      };
      case './transferStore': return { getStationScopeKey: () => scope, MAX_COUNT: 1000 };
      case '../utils/photoMedia':
      case './photoMedia': return photoMedia;
      case './galleryOriginals.js': return require('../src/utils/galleryOriginals.js');
      case '../utils/workspaceHeaders.mjs': return { workspaceHeaders };
      case '../utils/newsPhotoSelection': return selection.exports;
      case './stationItems': return { readStationItems(...args) {
        sharedCalls++;
        return shared.exports.readStationItems(...args);
      } };
      default: assert.fail('Unexpected dependency ' + name);
    }
  };
  const selection = { exports: {} }, shared = { exports: {} }, service = { exports: {} };
  loadSelection(selection, selection.exports, requireFixture);
  loadShared(shared, shared.exports, requireFixture);
  loadService(service, service.exports, requireFixture);
  async function drop(station, selectedPhotos = []) {
    const hook = { exports: {} };
    loadDrop(hook, hook.exports, name => {
      switch (name) {
        case 'react': return { useRef: current => ({ current }), useState: value => [value, () => {}],
          useEffect() {}, useLayoutEffect() {} };
        case './ui': return { Toast: { info() {}, warning() {}, success() {} } };
        case './services/transferStore': return { getAll: () => station, getMediaKind, canDragStationPhotos: () => true };
        case './services/newsStationPhotos': return service.exports;
        case './utils/newsPhotoSelection': return selection.exports;
        case './utils/photoDrag': return { hasDragType: () => true, readStationPhotoDrag: () => 'all',
          captureStationDragScope: () => ({ isCurrent: () => true }), watchStationDragScope: () => () => {} };
        default: assert.fail('Unexpected drop dependency ' + name);
      }
    });
    const accepted = [];
    const { dropProps } = hook.exports.default({ workspaceId: 23, selectedPhotos, onAccept: rows => accepted.push(rows) });
    await dropProps.onDrop({ preventDefault() {} });
    return accepted;
  }
  return { calls, drop, read: service.exports.readableStationPhotos, sharedCalls: () => sharedCalls,
    changeUnit(unit) { binding = workspaceHeaders(unit); scope = 'station:' + unit; },
    changeToken(next) { token = next; },
  };
}

const old = (id, fields = {}) => ({ id, url: '/old.jpg', thumbUrl: '/old-thumb.jpg', projectId: 20,
  projectTitle: '旧相册', originalFilename: '旧文件.jpg', eventDate: '2000-01-01', description: '旧说明',
  caption: '旧图注', tags: ['旧标签'], photographerName: '旧作者', fullUrl: '/old-full.jpg', ...fields });
const row = (id, fields = {}) => ({ id, url: '/api/image/fresh-' + id + '.jpg', projectId: 20, ...fields });

test('dropping into a draft requests editor URLs and appends only authorized photos in station order', async () => {
  const f = fixture(async (url, { data }) => ({ items: [2, 3].map(id =>
    row(id, { url: data.projection === 'editor' ? '/editor/' + id + '.jpg' : '/temporary.jpg' })) }));
  const accepted = await f.drop([old(3), old(1), old(4), old(2)], [row(1)]);
  assert.deepEqual(f.calls.map(call => call.data), [{ photoIds: [3, 4, 2], projection: 'editor' }]);
  assert.equal(f.sharedCalls(), 0);
  assert.deepEqual(accepted.map(rows => rows.map(photo => photo.url)),
    [[row(1).url, '/editor/3.jpg', '/editor/2.jpg']]);
});

test('dropping rejects legacy responses without a confirmed station projection', async () => {
  const f = fixture(async url => {
    if (url.endsWith('station-items')) throw Object.assign(new Error('missing route'), { status: 404 });
    return { list: [row(5)] };
  });
  assert.deepEqual(await f.drop([old(5)]), []);
  assert.equal(f.calls.length, 2);
});

test('reuses the bound station reader and discards all local metadata and denied items', async () => {
  const current = [row(3, { mediaType: 'video' }), row(2, { projectTitle: null, originalFilename: null }),
    row(1, { projectTitle: '最新标题', eventDate: '2026-03-01', tags: ['最新标签'], originalFilename: '新名称.jpg' }),
    row(4, { url: null, thumbUrl: null }), row(99)];
  const f = fixture(async () => ({ items: current }));
  const items = await f.read([old(1), old(2, { mediaType: 'video' }), old(3), old(4), old(5),
    old(1), { url: '/unidentified.jpg' }], { workspaceId: 23 });
  assert.equal(f.sharedCalls(), 1);
  assert.deepEqual(f.calls.map(({ url, method, data, headers }) => [url, method, data, headers]), [
    ['/api/photos/station-items', 'POST', { photoIds: [1, 2, 3, 4, 5] }, workspaceHeaders(23)],
  ]);
  assert.deepEqual(items.map(item => item.id), [1, 2]);
  assert.deepEqual(items.map(item => [item.projectTitle, item.originalFilename, item.eventDate]), [
    ['最新标题', '新名称.jpg', '2026-03-01'], ['', null, null],
  ]);
  assert.deepEqual(items[0].tags, ['最新标签']);
  for (const item of items) {
    assert.equal(item.caption, undefined);
    assert.equal(item.description, '');
    assert.equal(item.photographerName, undefined);
    assert.equal(item.fullUrl, item.url);
    assert.equal(item.thumbSrc, item.thumbUrl);
    assert.doesNotMatch(JSON.stringify(item), /旧|\/old/);
  }
  assert.equal(items[1].tags, undefined);
});

test('older servers use bounded GET batches with the same scope and server-only fields', async () => {
  const f = fixture(async (url, options) => {
    if (url.endsWith('station-items')) throw Object.assign(new Error('missing route'), { status: 404 });
    const ids = options.data.ids.split(',').map(Number);
    return { list: ids.filter(id => id % 2).reverse().map(id => row(id, { description: '本次授权的说明' })) };
  }, { bound: false });
  const result = await f.read(Array.from({ length: 32 }, (_, i) => old(i + 1)), { workspaceId: 23 });
  assert.equal(f.sharedCalls(), 0);
  const ids = Array.from({ length: 32 }, (_, i) => i + 1);
  assert.deepEqual(f.calls.map(({ url, method = 'GET', data }) => [url, method, data]), [
    ['/api/photos/station-items', 'POST', { photoIds: ids }],
    ['/api/photos', 'GET', { ids: ids.slice(0, 30).join(','), projection: 'station' }],
    ['/api/photos', 'GET', { ids: ids.slice(30).join(','), projection: 'station' }],
  ]);
  assert.ok(f.calls.every(call => call.headers['x-mamage-unit-id'] === '23' && call.cache === 'no-store'));
  assert.deepEqual(result.map(item => item.id), Array.from({ length: 16 }, (_, i) => 2 * i + 1));
  assert.ok(result.every(item => item.projectTitle === '' && item.eventDate === null && !item.originalFilename &&
    item.description === '' && item.projectId === null));
});

test('confirmation requires proof the legacy endpoint applied the same projection', async () => {
  const options = { workspaceId: 23, requireScopedProjection: true };
  const oldServer = fixture(async url => {
    if (url.endsWith('station-items')) throw Object.assign(new Error('missing route'), { status: 404 });
    return { list: [row(5, { description: '需裁剪的旧说明' })] };
  });
  await assert.rejects(oldServer.read([old(5)], options), /无法核对照片权限/);
  const current = fixture(async url => {
    if (url.endsWith('station-items')) throw Object.assign(new Error('missing route'), { status: 404 });
    return { projection: 'station', list: [row(5, { projectTitle: '当前相册' })] };
  });
  assert.equal((await current.read([old(5)], options))[0].projectTitle, '当前相册');
});

test('fallback is limited to a missing route or unsupported method, never an empty permission response or error', async () => {
  for (const status of [401, 403, 409, 500]) {
    const failure = Object.assign(new Error('read failed'), { status });
    const f = fixture(async () => { throw failure; });
    await assert.rejects(f.read([old(5)], { workspaceId: 23 }), error => error === failure);
    assert.equal(f.calls.length, 1);
  }
  for (const payload of [{ items: [] }, { list: [row(5)] }]) {
    const f = fixture(async () => payload);
    if (payload.items) assert.deepEqual(await f.read([old(5)], { workspaceId: 23 }), []);
    else await assert.rejects(f.read([old(5)], { workspaceId: 23 }), /无法读取中转站/);
    assert.equal(f.calls.length, 1);
  }
  const f = fixture(async (url) => {
    if (url.endsWith('station-items')) throw Object.assign(new Error('unsupported method'), { status: 405 });
    return { list: [row(5)] };
  });
  assert.equal((await f.read([old(5)], { workspaceId: 23 }))[0].id, 5);
  assert.deepEqual(f.calls.map(({ url, method = 'GET', data }) => [url, method, data]), [
    ['/api/photos/station-items', 'POST', { photoIds: [5] }],
    ['/api/photos', 'GET', { ids: '5', projection: 'station' }],
  ]);
});

test('a session or unit change rejects any late response and cancels legacy fallback', async () => {
  const options = { workspaceId: 23 };
  const wrong = fixture(async () => assert.fail('mismatched tab must not issue a request'));
  await assert.rejects(wrong.read([old(5)], { workspaceId: 24 }), { name: 'AbortError' });
  assert.equal(wrong.calls.length, 0);

  const changed = fixture(async () => {
    changed.changeUnit(24);
    throw Object.assign(new Error('missing route'), { status: 404 });
  });
  await assert.rejects(changed.read([old(5)], options), { name: 'AbortError' });
  assert.equal(changed.calls.length, 1);

  const account = fixture(async url => {
    if (url.endsWith('station-items')) throw Object.assign(new Error('missing route'), { status: 404 });
    account.changeToken('other-user');
    return { list: [row(5)] };
  });
  await assert.rejects(account.read([old(5)], options), { code: 'AUTH_SESSION_CHANGED' });
  assert.equal(account.calls.length, 2);
});

test('an aborted request never starts the fallback', async () => {
  const controller = new AbortController();
  const f = fixture(async () => {
    controller.abort();
    throw Object.assign(new Error('missing route'), { status: 404 });
  });
  await assert.rejects(f.read([old(5)], { workspaceId: 23, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.calls.length, 1);
});
