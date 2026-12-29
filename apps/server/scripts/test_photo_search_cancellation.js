const assert = require('node:assert/strict');
const { afterEach, test } = require('node:test');
const { EventEmitter } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');

function stub(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

process.env.AI_TEXT_API_KEY = 'offline-test';
process.env.AI_TEXT_BASE_URL = 'https://search-fixture.invalid/v1';
process.env.AI_SEARCH_MAX_INFLIGHT = '1';
process.env.AI_SEARCH_TIMEOUT_MS = '1500';
process.env.MAMAGE_DISTRIBUTED_RUNTIME = '0';
const requests = [];
const events = [];
const sql = [];
afterEach(() => {
  for (const request of requests.splice(0)) request.finish('结束');
  sql.length = events.length = 0;
});

// Deliberately let the provider finish after cancellation to exercise late completions.
stub('openai', { OpenAI: class {
  constructor() {
    this.chat = { completions: { create: (_, { signal }) => new Promise(resolve => {
      const finish = term => resolve({ choices: [{ message: { content: JSON.stringify({ mustTerms: [term] }) } }] });
      requests.push({ signal, finish });
    }) } };
  }
} });
const { interpretPhotoSearch } = require('../lib/ai_photo_search');
const { createPhotoSearchStream } = require('../lib/photo_search_stream');

test('a shared deadline releases callers even if the provider ignores abort, without freeing its slot early', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const query = '礼堂门前的毕业典礼';
  const pending = Promise.all([interpretPhotoSearch(query), interpretPhotoSearch(query)]);
  let retryOnAbort;
  requests[0].signal.addEventListener('abort', () => { retryOnAbort = interpretPhotoSearch(query); });
  t.mock.timers.tick(1500);
  assert.equal(requests[0].signal.aborted, true);
  const results = await Promise.race([pending, nextTurn()]);
  assert.deepEqual(results?.map(result => result.fallbackReason), ['timeout', 'timeout']);
  assert.equal((await retryOnAbort).fallbackReason, 'busy');
  assert.equal((await interpretPhotoSearch(query)).fallbackReason, 'busy');
  requests[0].finish('迟到的结果');
  await nextTurn();
  const retry = interpretPhotoSearch(query);
  assert.equal(requests.length, 2);
  requests[1].finish('典礼');
  assert.deepEqual((await retry).plan.mustTerms, ['典礼']);
});

test('disposing a backpressured stream works even when another listener stops abort propagation', async () => {
  const res = new EventEmitter();
  res.set = res.flushHeaders = () => {};
  res.write = () => false;
  const stream = createPhotoSearchStream(res);
  stream.signal.addEventListener('abort', event => event.stopImmediatePropagation());
  const pending = stream.send({ type: 'status' }).catch(error => error.name);
  stream.dispose();
  assert.equal(await Promise.race([pending, nextTurn('pending')]), 'AbortError');
  assert.equal(res.listenerCount('drain'), 0);
});

test('a response destroyed by write cannot drain', async t => {
  const res = new EventEmitter();
  res.set = res.flushHeaders = () => {};
  res.write = () => { res.destroyed = true; return false; };
  const stream = createPhotoSearchStream(res);
  t.after(stream.dispose);
  const pending = stream.send({ type: 'status' }).catch(error => error.name);
  assert.equal(await Promise.race([pending, nextTurn('pending')]), 'AbortError');
  assert.equal(res.listenerCount('drain'), 0);
});

test('response finish releases a backpressured send even without drain or close', async t => {
  const res = new EventEmitter();
  res.set = res.flushHeaders = () => {};
  res.write = () => false;
  const stream = createPhotoSearchStream(res);
  t.after(stream.dispose);
  const pending = assert.rejects(stream.send({ type: 'status' }), { name: 'AbortError' });
  assert.equal(res.listenerCount('drain'), 1);
  res.emit('finish');
  assert.equal(stream.signal.aborted, true);
  await pending;
  assert.equal(res.listenerCount('drain'), 0);
});

test('snapshot ends once and stops heartbeats before the response emits finish', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const res = new EventEmitter();
  const output = [];
  res.set = res.flushHeaders = () => {};
  res.write = res.end = data => output.push(data);
  const stream = createPhotoSearchStream(res);
  t.after(stream.dispose);
  stream.endSnapshot({ list: [{ id: 1 }], total: 1 });
  stream.end();
  t.mock.timers.tick(15000);
  assert.equal(output.length, 1);
  assert.deepEqual(output[0].trim().split('\n').map(JSON.parse), [
    { type: 'results', data: { list: [{ id: 1 }], total: null, hasMore: null } },
    { type: 'complete', data: { total: 1 } },
  ]);
  await assert.rejects(stream.send({ type: 'status' }), { name: 'AbortError' });
});

test('an earlier abort listener cannot keep a cancelled search joined to a live caller', async () => {
  const query = '校园音乐节合照';
  const controller = new AbortController();
  controller.signal.addEventListener('abort', event => event.stopImmediatePropagation());
  const cancelled = interpretPhotoSearch(query, { signal: controller.signal }).catch(error => error.name);
  const shared = interpretPhotoSearch(query);
  controller.abort();
  assert.equal(await Promise.race([cancelled, nextTurn('pending')]), 'AbortError');
  assert.equal(requests[0].signal.aborted, false);
  requests[0].finish('音乐节');
  assert.deepEqual((await shared).plan.mustTerms, ['音乐节']);
});

test('cancelled model work counts against concurrency until settled, with no stale result on retry', async () => {
  const query = '舞台上正在排练节目';
  const controller = new AbortController();
  const first = interpretPhotoSearch(query, { signal: controller.signal });
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(requests[0].signal.aborted, true);
  const attempts = [query, '舞台上的主持人合照', query].map(q => interpretPhotoSearch(q));
  assert.equal(requests.length, 1);
  for (const result of await Promise.all(attempts)) assert.equal(result.fallbackReason, 'busy');
  requests[0].finish('旧结果');
  await nextTurn();
  const retry = interpretPhotoSearch(query);
  const shared = interpretPhotoSearch(query);
  assert.equal(requests.length, 2);
  requests[1].finish('排练');
  for (const result of await Promise.all([retry, shared])) {
    assert.deepEqual(result.plan.mustTerms, ['排练']);
    assert.equal(result.cached, false);
  }
  await assert.rejects(interpretPhotoSearch(query, { signal: controller.signal }), { name: 'AbortError' });
  assert.equal((await interpretPhotoSearch(query)).cached, true);
});

stub('../db', { pool: { query: async statement => { sql.push(statement); return [[{ total: 0 }]]; } } });
stub('../config/keys', { JWT_SECRET: 'offline-test' });
stub('../lib/cos_storage', { isConfigured: () => false });
stub('../lib/media_access', { buildMediaUrl: value => value });
stub('../lib/request_user', { populateReqUserFromAuthIfPresent: async () => {} });
stub('../lib/permissions', { requirePermission: () => () => {}, hasPermissionForUserId: async () => true });
stub('../lib/workspace_access', { resolveWorkspace: async () => ({ enabled: false, userId: 42, orgId: 2 }) });
stub('../lib/face_access', { getFacePermissions: async () => ({ search: false }) });
stub('../lib/search_telemetry', { recordSearchTelemetry: event => events.push(event) });
const router = require('../routes/photos');
const search = router.stack.find(layer => layer.route?.path === '/search').route.stack[0].handle;

function runSearch(q, stream) {
  const res = new EventEmitter();
  res.set = res.flushHeaders = () => {};
  res.write = () => true;
  res.json = res.end = () => { res.sent = true; };
  const req = { user: { id: 42, organization_id: 2 }, query: { q, smart: '1', stream }, get: () => undefined };
  const done = search(req, res).then(() => { res.done = true; });
  return { res, done };
}

for (const mode of ['1', '0']) test(`${mode === '1' ? 'stream' : 'JSON'} route skips work if the response ends during async setup`, async () => {
  for (const state of ['writableEnded', 'closed']) {
    const { res, done } = runSearch('教学楼前的毕业留影', mode);
    let headers = 0;
    res.set = res.flushHeaders = () => { headers++; };
    res[state] = true;
    res.emit(state === 'closed' ? 'close' : 'finish');
    await nextTurn();
    assert.equal(headers, 0, state);
    assert.equal(res.done, true);
    await done;
    assert.deepEqual(res.eventNames(), []);
    assert.equal(res.sent, undefined);
  }
  assert.equal(requests.length, 0);
  assert.deepEqual(sql, []);
  assert.deepEqual(events, []);
});

test('JSON response finishing during model work cancels the last caller without another write', async () => {
  const { res, done } = runSearch('秋季运动会跳高比赛', '0');
  await nextTurn();
  assert.equal(requests.length, 1);
  res.writableEnded = true;
  res.emit('finish');
  await nextTurn();
  assert.ok(requests[0].signal.aborted);
  await done;
  assert.deepEqual(res.eventNames(), []);
  assert.equal(res.sent, undefined);
  assert.deepEqual(sql, []);
  assert.deepEqual(events, []);
});

test('stream and JSON callers disconnect independently without SQL, response or telemetry after close', async () => {
  const q = '展会现场的灯光秀';
  const stream = runSearch(q, '1');
  const json = runSearch(q, '0');
  await nextTurn();
  assert.equal(requests.length, 1);
  stream.res.emit('close');
  await nextTurn();
  assert.equal(stream.res.done, true);
  assert.equal(requests[0].signal.aborted, false);
  json.res.emit('close');
  await nextTurn();
  assert.equal(json.res.done, true);
  assert.equal(requests[0].signal.aborted, true);
  await Promise.all([stream.done, json.done]);
  for (const { res } of [stream, json]) {
    assert.equal(res.listenerCount('close'), 0);
    assert.equal(res.listenerCount('error'), 0);
    assert.equal(res.listenerCount('finish'), 0);
    assert.equal(res.sent, undefined);
  }
  assert.deepEqual(sql, []);
  assert.deepEqual(events, []);
});

test('cancelling one caller preserves the model result for an unsignalled caller and a JSON response', async () => {
  const q = '图书馆门前的合影';
  const pending = interpretPhotoSearch(q);
  const controller = new AbortController();
  const cancelled = interpretPhotoSearch(q, { signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(requests[0].signal.aborted, false);
  const json = runSearch(q, '0');
  await nextTurn();
  requests[0].finish('合影');
  await json.done;
  assert.equal(requests.length, 1);
  assert.equal((await pending).aiUsed, true);
  assert.equal(json.res.sent, true);
  assert.equal(json.res.listenerCount('close'), 0);
  assert.equal(json.res.listenerCount('error'), 0);
  assert.equal(events.at(-1).result.search.aiUsed, true);
});
