const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { setImmediate: nextTurn, setTimeout: delay } = require('node:timers/promises');
const { createMatcher, download } = require('../lib/activity_article_photos');
const { createRelatedMatcher } = require('../lib/activity_related_photos');

const scope = '10:20';
const url = 'https://mmbiz.qpic.cn/mmbiz_jpg/fixture/640';

test('cancelled batches bound hung reads across rounds and recover when those reads settle', async t => {
  let controller;
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const held = Promise.withResolvers();
  const signals = [];
  const readImage = (_scope, _url, signal) => {
    signals.push(signal);
    return held.promise;
  };
  const match = createMatcher();
  const input = { scope, articles: [{ id: 1, archive: { blocks: [{ type: 'image', url }] } }],
    photos: [{ id: 1 }], readImage };

  for (let projectId = 1; projectId <= 6; projectId++) {
    controller = new AbortController();
    const result = match({ ...input, projectId });
    await nextTurn();
    controller.abort();
    await assert.rejects(result, { code: 'MATCH_UNAVAILABLE' });
  }
  assert.equal(signals.length, 6);
  assert.ok(signals.every(signal => signal.aborted));

  for (let projectId = 7; projectId <= 12; projectId++) {
    controller = new AbortController();
    await assert.rejects(match({ ...input, projectId }), { code: 'MATCH_UNAVAILABLE' });
  }
  assert.equal(signals.length, 6);

  held.resolve(Buffer.alloc(0));
  await nextTurn();
  controller = new AbortController();
  await match({ ...input, projectId: 7 });
  assert.equal(signals.length, 7);
});

test('a background gallery read is cancelled on its own deadline', { timeout: 1000 }, async () => {
  const match = createMatcher({ readTimeoutMs: 10, async readThumbnail(_photo, signal) {
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  } });
  const sharp = require('sharp');
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  const input = { scope, projectId: 1, photos: [{ id: 1, thumbUrl: 'photo.jpg', sectionId: null }],
    articles: [{ id: 1, archive: { blocks: [{ type: 'image', url }] }, sectionId: null }],
    readImage: async () => bytes };
  const pending = await match(input, { background: true });
  assert.equal(pending.pending, true);
  const [{ matches }] = await Promise.all([match(input), delay(25)]);
  assert.equal(matches[0].state, 'unavailable', 'the only eligible thumbnail timed out');
  assert.deepEqual(matches[0].photoIds, []);
});

test('related scans flag exhausted reads and retry when capacity returns', async () => {
  const match = createRelatedMatcher({ imageTimeoutMs: 10, feature: () => null });
  const held = Promise.withResolvers();
  let reads = 0, incomplete = 0;
  const input = {
    scope,
    article: { archive: { blocks: [1, 2, 3, 4].map(i => ({ type: 'image', url: url + '?' + i })) } },
    albums: [{ projectId: 1, photos: [1, 2].map(id => ({ id, thumbUrl: 'photos/' + id })) }],
    readImage: () => { reads++; return held.promise; },
    onIncomplete: () => { incomplete++; },
  };
  await match(input);
  await match(input);
  await match(input);
  assert.equal(reads, 6);
  assert.ok(incomplete > 0);
  held.resolve(Buffer.alloc(0));
  await nextTurn();
  await match(input);
  assert.equal(reads, 10);
});

test('illustration cancellation reaches the HTTPS request before it has headers', async t => {
  t.mock.method(require('node:dns').promises, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  const started = Promise.withResolvers();
  const controller = new AbortController();
  t.mock.method(require('node:https'), 'request', (_url, options) => {
    assert.equal(options.signal, controller.signal);
    const request = new EventEmitter();
    options.signal.addEventListener('abort', () => request.emit('error', options.signal.reason), { once: true });
    request.setTimeout = () => request;
    request.end = started.resolve;
    return request;
  });
  const result = download(url, controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
});

test('illustration cancellation closes a stalled HTTPS response body', async t => {
  t.mock.method(require('node:dns').promises, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  const body = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'content-type': 'image/jpeg' } });
  const opened = Promise.withResolvers();
  t.mock.method(require('node:https'), 'request', (_url, _options, respond) => {
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.end = () => { respond(body); opened.resolve(); };
    return request;
  });
  const controller = new AbortController();
  const result = download(url, controller.signal);
  await opened.promise;
  await nextTurn();
  controller.abort();
  await assert.rejects(result);
  assert.equal(body.destroyed, true);
});

test('OpenCV slots are FIFO, drop expired requests and remain held until a child settles', async () => {
  const { createComparisonQueue } = require('../lib/activity_photo_batches');
  const queued = createComparisonQueue(2);
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const calls = [];
  const initial = new AbortController(), expired = new AbortController();
  const a = queued(() => { calls.push(1); return first.promise; }, initial.signal);
  const b = queued(() => { calls.push(2); return second.promise; });
  const c = queued(() => calls.push(3), expired.signal);
  const d = queued(() => calls.push(4));
  const e = queued(() => calls.push(5));
  await nextTurn();
  expired.abort();
  initial.abort();
  await assert.rejects(c, { name: 'AbortError' });
  assert.deepEqual(calls, [1, 2]);
  first.reject(new Error('worker failed'));
  await assert.rejects(a, /worker failed/);
  assert.deepEqual(await Promise.all([d, e]), [3, 4]);
  second.resolve();
  await b;
  assert.deepEqual(calls, [1, 2, 4, 5]);
  await assert.rejects(queued(() => calls.push(6), expired.signal), { name: 'AbortError' });
  assert.equal(calls.length, 4);
});

test('an unreadable section is unavailable, an empty section is ready and an incomplete album remains partial', async () => {
  const buffer = await require('sharp')({ create: { width: 5, height: 5, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  const reader = createMatcher({
    readThumbnail: async photo => { if (photo.id === 1) throw Error('not found'); return buffer; },
    compare: async q => q.map(() => []),
  });
  const articles = [11, 12, 13, null].map((sectionId, id) => ({
    id: id + 1, sectionId, archive: { blocks: [{ type: 'image', url }] },
  }));
  const photos = [11, 12].map((sectionId, i) => ({ sectionId, id: i + 1, thumbUrl: '/thumb/' + i }));
  const { matches } = await reader({ scope, projectId: 1, photos, articles, readImage: async () => buffer });
  assert.deepEqual(matches.map(row => row.state), ['unavailable', 'ready', 'ready', 'partial']);
});
