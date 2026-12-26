const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { transformFileSync } = require('@babel/core');

function compile(file) {
  return transformFileSync(path.join(__dirname, '../src/services', file), {
    configFile: false, babelrc: false,
    plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')],
  }).code;
}
const loadService = new Function('module', 'exports', 'require', compile('projectService.js'));
const loadSession = new Function('exports', 'localStorage', compile('sessionToken.js'));

function fixture(...replies) {
  const calls = [];
  const module = { exports: {} };
  const session = {};
  let token = null;
  loadSession(session, {
    getItem: () => token,
    setItem: (_key, value) => { token = value; },
    removeItem: () => { token = null; },
  });
  loadService(module, module.exports, name => {
    if (name === '../utils/recordId') return require('../src/utils/recordId.js');
    if (name === './sessionToken') return session;
    assert.equal(name, './request');
    return { async request(url, options) {
      calls.push({ url, ...options });
      assert.ok(replies.length, 'unexpected additional request');
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return typeof reply === 'function' ? reply(options) : reply;
    } };
  });
  return { load: module.exports.getProjectGallery, start: module.exports.startProjectGalleryOpening, calls, session };
}

const cursor = 'fwd+80/+=';
const ids = photos => photos.map(photo => photo.id);
const page = (photoIds, nextCursor, total = 4) => ({
  id: 21, photos: photoIds.map(id => ({ id, projectId: 21 })), photoPage: { nextCursor, total },
});

test('awaits the first-page callback and appends opaque-cursor pages in server order', async () => {
  const first = { ...page([7, 2], cursor), title: '项目', timelineSections: [{ id: 11 }] };
  const last = page([5], null);
  const { load, calls } = fixture(first, page(['2', 9], 'later'), last);
  const shown = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const signal = new AbortController().signal;
  const headers = { 'x-mamage-unit-id': '3' };
  const result = load(21, { headers, signal, timeoutMs: 12000, async onFirstPage(detail) {
    shown.resolve(detail);
    await resume.promise;
  } });

  assert.equal(await shown.promise, first);
  assert.equal(calls.length, 1);
  resume.resolve();
  const detail = await result;
  assert.deepEqual(ids(detail.photos), [7, 2, 9, 5]);
  assert.deepEqual(ids(first.photos), [7, 2]);
  assert.equal(detail.timelineSections, first.timelineSections);
  assert.equal(detail.title, first.title);
  assert.deepEqual(detail.photoPage, { nextCursor: null, total: 4 });
  assert.deepEqual(calls.map(call => call.data), [
    { includeFaces: 0, photoView: 'gallery', photoPageSize: 96, photoCursor: undefined },
    { includeFaces: 0, photoView: 'gallery', photoPageSize: 512, photoCursor: cursor },
    { includeFaces: 0, photoView: 'gallery', photoPageSize: 512, photoCursor: 'later' },
  ]);
  assert.ok(calls.every(call => call.url === '/api/projects/21' && call.method === 'GET' &&
    call.cache === 'no-store' && call.headers['x-mamage-unit-id'] === '3' && call.timeoutMs === 12000 &&
    call.signal === calls[0].signal && !call.signal.aborted));
});

test('supports an old full response, a one-page album, demo, and explicit faces', async () => {
  const legacy = { id: 21, photos: [{ id: 19 }], extra: true };
  const onFirstPage = () => assert.fail('single responses never call onFirstPage');
  for (const [options, reply, data] of [
    [{ cache: 'reload' }, legacy, { includeFaces: 0, photoView: 'gallery', photoPageSize: 96, photoCursor: undefined }],
    [{}, page([], null, 0), { includeFaces: 0, photoView: 'gallery', photoPageSize: 96, photoCursor: undefined }],
    [{ demo: true }, legacy, { includeFaces: 1, demo: 1 }],
    [{ demo: true, includeFaces: false }, legacy, { includeFaces: 0, demo: 1 }],
    [{ includeFaces: true }, legacy, { includeFaces: 1, demo: undefined }],
  ]) {
    const { load, calls } = fixture(reply);
    assert.deepEqual(await load(21, { ...options, onFirstPage }), reply);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].data, data);
    if (options.cache) assert.equal(calls[0].cache, options.cache);
  }
});

test('a committed opening hands page one to the gallery without starting continuation early', async () => {
  const first = Promise.withResolvers();
  const { load, start, calls, session } = fixture(() => first.promise, page([2], null, 2));
  session.setToken('fixture-editor');
  session.bindTabWorkspace({ 'x-mamage-unit-id': '3' });
  assert.equal(start(21, '4'), null);
  assert.equal(calls.length, 0);
  const opening = start(21, '3');
  first.resolve(page([7], cursor, 2));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.map(call => call.data.photoPageSize), [96]);

  const shown = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const gallery = load(21, { opening, headers: { 'x-mamage-unit-id': '3' }, async onFirstPage(detail) {
    shown.resolve(detail);
    await resume.promise;
  } });
  assert.deepEqual(ids((await shown.promise).photos), [7]);
  opening.cancel();
  assert.equal(calls[0].signal.aborted, false, 'ownership has passed to the gallery');
  resume.resolve();
  assert.deepEqual(ids((await gallery).photos), [7, 2]);
  assert.deepEqual(calls.map(call => call.data.photoPageSize), [96, 512]);
});

test('aborts unclaimed openings and adopted reads on navigation, and does not use another workspace response', async () => {
  for (const phase of ['unclaimed', 'claimed', 'workspace']) {
    const first = Promise.withResolvers();
    const { load, start, calls, session } = fixture(() => first.promise, page([2], null, 1));
    session.setToken('fixture-editor');
    session.bindTabWorkspace({ 'x-mamage-unit-id': '3' });
    const opening = start(21, '3');
    if (phase === 'claimed') {
      const controller = new AbortController();
      const failed = assert.rejects(load(21, { opening, signal: controller.signal,
        headers: { 'x-mamage-unit-id': '3' } }), { name: 'AbortError' });
      controller.abort();
      await failed;
    } else if (phase === 'unclaimed') {
      opening.cancel();
    }
    assert.equal(calls[0].signal.aborted, phase !== 'workspace');
    first.resolve(page([7], 'must-not-request', 2));
    session.bindTabWorkspace({ 'x-mamage-unit-id': '4' });
    const result = await load(21, { opening, headers: { 'x-mamage-unit-id': '4' } });
    assert.deepEqual(ids(result.photos), [2]);
    assert.deepEqual(calls.map(call => [call.headers['x-mamage-unit-id'], call.data.photoPageSize]), [['3', 96], ['4', 96]]);
  }
});

test('a denied opening uses the usual gallery error path without a second request', async () => {
  const denied = Object.assign(new Error('access withdrawn'), { status: 403 });
  const { load, start, calls, session } = fixture(denied);
  session.setToken('fixture-editor');
  session.bindTabWorkspace({ 'x-mamage-unit-id': '3' });
  const opening = start(21, '3');
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(load(21, { opening, headers: { 'x-mamage-unit-id': '3' } }), error => error === denied);
  assert.equal(calls.length, 1);
});

test('rejects repeated or cycling cursors, missing pages, and mismatched project IDs', async () => {
  for (const replies of [
    [page([7], '')],
    [page([7], 123)],
    [page([7], cursor), page([2], undefined)],
    [page([7], cursor), page([2], cursor)],
    [page([7], cursor), page([2], 'later'), page([9], cursor)],
    [page([7], cursor), { id: 21, photos: [{ id: 2 }] }],
    [page([7], cursor), { ...page([2], null), id: 22 }],
    [page([7], cursor), page([2], null)],
  ]) {
    const { load, calls } = fixture(...replies);
    await assert.rejects(load(21), { code: 'INVALID_PROJECT_GALLERY_PAGE' });
    assert.equal(calls.length, replies.length);
  }
});

test('does not start another request after aborting before loading, during callback, or during a later page', async () => {
  for (const phase of ['before', 'callback', 'continuation']) {
    const controller = new AbortController();
    const { load, calls } = fixture(page([7], cursor), () => {
      controller.abort();
      return page([2], 'later');
    });
    if (phase === 'before') controller.abort();
    await assert.rejects(load(21, { signal: controller.signal, async onFirstPage() {
      if (phase === 'callback') controller.abort();
    } }), { name: 'AbortError' });
    assert.equal(calls.length, { before: 0, callback: 1, continuation: 2 }[phase]);
  }
});

test('preserves transport failures on first and later pages without fetching full details again', async () => {
  for (const status of [400, 403, 404, 409, 500]) {
    const error = Object.assign(new Error('request failed'), { status });
    for (const replies of [[error], [page([7], cursor), error]]) {
      const { load, calls } = fixture(...replies);
      await assert.rejects(load(21), actual => actual === error);
      assert.equal(calls.length, replies.length);
    }
  }
});

test('uses the pinned identity for every page and copies explicitly supplied headers', async () => {
  const { load, calls, session } = fixture(page([7], cursor, 2), page([2], null, 2));
  session.setToken('fixture-editor');
  session.bindTabWorkspace({ 'x-mamage-unit-id': '3' });
  const headers = { 'x-fixture': 'original' };
  const result = await load(21, { headers, onFirstPage() { headers['x-fixture'] = 'changed'; } });
  assert.deepEqual(ids(result.photos), [7, 2]);
  assert.deepEqual(calls.map(call => call.headers), Array(2).fill({
    Authorization: 'Bearer fixture-editor', 'x-mamage-unit-id': '3', 'x-fixture': 'original',
  }));
});

test('cancels a stalled continuation on a workspace switch or a new login and ignores its late response', { timeout: 2000 }, async () => {
  for (const switchScope of [
    session => session.bindTabWorkspace({ 'x-mamage-unit-id': '4' }),
    session => session.setToken('fixture-other-editor'),
  ]) {
    const entered = Promise.withResolvers(), late = Promise.withResolvers();
    const { load, calls, session } = fixture(page([7], cursor), options => {
      entered.resolve(options.signal);
      return late.promise;
    });
    session.setToken('fixture-editor');
    session.bindTabWorkspace({ 'x-mamage-unit-id': '3' });
    const result = assert.rejects(load(21), { name: 'AbortError' });
    const signal = await entered.promise;
    switchScope(session);
    await result;
    assert.ok(signal.aborted);
    late.resolve(page([2], 'must-not-request'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 2);
    assert.ok(calls.every(call => call.headers['x-mamage-unit-id'] === '3' &&
      call.headers.Authorization === 'Bearer fixture-editor'));
  }
});

test('workspace change inside the first-page callback prevents a continuation', async () => {
  const { load, calls, session } = fixture(page([7], cursor));
  session.setToken('fixture-editor');
  session.bindTabWorkspace({ 'x-mamage-unit-id': '3' });
  await assert.rejects(load(21, { onFirstPage() { session.bindTabWorkspace({ 'x-mamage-unit-id': '4' }); } }),
    { name: 'AbortError' });
  assert.equal(calls.length, 1);
});

test('cancels on browsers without AbortSignal.throwIfAborted', async t => {
  t.mock.method(AbortSignal.prototype, 'throwIfAborted', () => assert.fail('method unavailable'));
  const controller = new AbortController();
  const { load, calls } = fixture(page([7], cursor));
  await assert.rejects(load(21, { signal: controller.signal, onFirstPage() { controller.abort(); } }),
    { name: 'AbortError' });
  assert.equal(calls.length, 1);
});

test('accepts a final ordered manifest only when all numeric IDs match in order', async () => {
  const first = page([7], cursor, 2);
  const last = orderedIds => ({ ...page(['2'], null, 2), photoPage: { nextCursor: null, total: 2, orderedIds } });
  const valid = await fixture(first, last([7, 2])).load(21);
  assert.deepEqual(ids(valid.photos), [7, '2']);
  for (const orderedIds of [[2, 7], [7, 8], [7], [7, 2, 9], [7, '2'], null]) {
    const { load, calls } = fixture(first, last(orderedIds));
    await assert.rejects(load(21), { code: 'INVALID_PROJECT_GALLERY_PAGE' });
    assert.equal(calls.length, 2);
  }
  await assert.rejects(fixture(first, page([2], 'other', 3)).load(21), { code: 'INVALID_PROJECT_GALLERY_PAGE' });
  await assert.rejects(fixture(page([7], cursor, 3), last([7, 2])).load(21), { code: 'INVALID_PROJECT_GALLERY_PAGE' });
});
