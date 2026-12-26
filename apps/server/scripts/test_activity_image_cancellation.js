const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { setImmediate: nextTurn, setTimeout: delay } = require('node:timers/promises');
const { createArticleImages } = require('../lib/activity_article_images');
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

test('shared storage streaming survives one cancelled caller and stops on the last cancellation', async () => {
  let body, storageSignal;
  let loads = 0;
  const images = createArticleImages({ storage: {
    isConfigured: () => true, keyFromUrlOrPath: key => key, isSafeKey: () => true,
    async getObject(_key, { signal }) {
      loads++;
      storageSignal = signal;
      body = new PassThrough();
      return { Body: body };
    },
  } });
  const first = new AbortController(), second = new AbortController();
  const a = images(scope, url, first.signal), b = images(scope, url, second.signal);
  first.abort();
  await assert.rejects(a, { name: 'AbortError' });
  assert.equal(loads, 1);
  assert.equal(storageSignal.aborted, false);
  assert.equal(body.destroyed, false);
  second.abort();
  await assert.rejects(b, { name: 'AbortError' });
  assert.equal(storageSignal.aborted, true);
  assert.equal(body.destroyed, true);

  const c = images(scope, url);
  body.end(Buffer.from('recovered'));
  assert.deepEqual(await c, Buffer.from('recovered'));
  assert.equal(loads, 2);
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
  assert.equal(matches[0].state, 'partial');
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

test('the shared image deadline destroys the storage body and permits a retry', async t => {
  const deadline = new AbortController();
  const timeouts = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  let body, reads = 0;
  const images = createArticleImages({ storage: {
    isConfigured: () => true, keyFromUrlOrPath: key => key, isSafeKey: () => true,
    async getObject() { reads++; body = new PassThrough(); return { Body: body }; },
  } });
  const result = images(scope, url + '?wx_fmt=gif');
  await nextTurn();
  deadline.abort();
  await assert.rejects(result, { name: 'AbortError' });
  assert.equal(reads, 1, 'aborted GIF load must not start a second storage read');
  assert.equal(body.destroyed, true);
  assert.equal(timeouts.mock.calls[0].arguments[0], 15000);
  timeouts.mock.restore();

  const retry = images(scope, url + '?wx_fmt=gif');
  body.end(Buffer.from('recovered GIF'));
  assert.deepEqual(await retry, Buffer.from('recovered GIF'));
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
