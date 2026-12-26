const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const loadPhotoService = require('./fixtures/photo-service.cjs');
const { createClientRequestId } = require('../src/utils/clientRequestId.js');
const { readErrorBody } = require('../src/services/httpError.mjs');
const receiptHelpers = require('../src/services/uploadReceipt.js');
const { createInitialUploadProgress, reduceUploadProgress } = require('../src/utils/uploadProgress.js');

const newPhoto = () => new File(['image'], 'sample.jpg', { type: 'image/jpeg', lastModified: 1 });
const timeout = () => Object.assign(new Error('上传确认超时'), { status: 0 });
const success = id => ({ status: 200, responseText: JSON.stringify({ id }) });

function harness({ manualClock = false } = {}) {
  let directPhoto = false, token = 'fixture', workspace = '1';
  const posts = [], direct = [], timers = new Map();
  let now = Date.UTC(2026, 11, 26), timerId = 0;
  function advance(ms) {
    now += ms;
    for (const [id, timer] of timers) {
      if (timer.at > now) continue;
      timers.delete(id);
      timer.callback();
    }
  }
  const ctx = {
    FormData, AbortController, XMLHttpRequest: class {}, ...receiptHelpers, readErrorBody, createClientRequestId,
    Date: class extends Date { static now() { return now; } },
    setTimeout(callback, ms) {
      const id = ++timerId;
      timers.set(id, { callback, at: now + ms });
      if (!manualClock) queueMicrotask(() => { if (timers.has(id)) advance(ms); });
      return id;
    },
    clearTimeout: id => timers.delete(id),
    React: { useState: initial => [initial, () => {}], useRef: current => ({ current }),
      useMemo: compute => compute(), useEffect() {} },
    URL: { createObjectURL: () => 'blob:fixture', revokeObjectURL() {} },
    getUploadFileKey: file => file.name, isNeverBrowserPreviewable: () => false, Toast: { warning() {} },
    DEFAULT_UPLOAD_CONCURRENCY: 1,
    MAX_VIDEO_API_FALLBACK_BYTES: 5 * 1024 ** 3,
    mapConcurrent: require('../../server/lib/editor_shared/mapConcurrent.mjs').mapConcurrent,
    getUnsupportedReason: () => null, getUploadFileLimitError: () => null, getUploadApiBase: async () => '',
    isVideoFile: file => file.type.startsWith('video/'), canTryDirectUpload: () => directPhoto,
    uploadViaDirectCos: async (_file, fields) => { direct.push(fields); return { id: 8 }; },
    uploadViaDirectVideo: async () => { throw Object.assign(new Error('fixture fallback'), { status: 503 }); },
    emitUploadProgress: (onProgress, event) => onProgress?.(event),
    resolveUploadApiUrl: path => path,
    getToken: () => token,
    sessionHeaders: value => ({ Authorization: 'Bearer ' + value, 'X-Mamage-Unit-Id': workspace }),
    assertCurrentSession: value => { if (value !== token) throw new Error('账号已切换'); },
    requestWithUploadProgress: async ({ url, body, headers, onUploadComplete }) => {
      onUploadComplete();
      const post = { url, id: body.get('clientRequestId'), ids: body.getAll('clientRequestId'), headers, fields: Object.fromEntries(body) };
      posts.push(post);
      return ctx.reply(post);
    },
  };
  loadPhotoService(ctx, [
    'UPLOAD_CONFIRMATION_TIMEOUT_MS', 'VIDEO_API_CONFIRMATION_TIMEOUT_MS', 'normalizeUploadPayload',
    'ordinaryPhotoRequests', 'resetPhotoUploadIntent', 'photoUploadScope', 'matchingPhotoUploadIntent',
    'assertPhotoUploadScope', 'isRetryablePhotoUploadError', 'MAX_PHOTO_RETRY_WAIT_MS', 'photoRetryAfterMs',
    'waitForPhotoRetry', 'uploadOrdinaryPhoto', 'readHeader', 'uploadViaApi',
    'shouldFallbackToApi', 'isDirectUploadUnavailable', 'uploadPhotos', 'uploadPhotoFiles',
  ]);
  const staging = fs.readFileSync(require.resolve('../src/useUploadStaging.js'), 'utf8');
  vm.runInNewContext(staging.slice(staging.indexOf('function release(row)')).replace('export default ', ''), ctx);
  return { ctx, posts, direct, timers, advance, allowDirect: () => { directPhoto = true; },
    setWorkspace: value => { workspace = value; }, setToken: value => { token = value; } };
}

test('ordinary photo replays the same key after a lost receipt and remains retryable in staging', async () => {
  const { ctx, posts, direct, allowDirect } = harness();
  const file = newPhoto(), receipts = new Map(), phases = [];
  ctx.reply = ({ id }) => {
    if (!receipts.has(id)) receipts.set(id, receipts.size + 51);
    if (posts.length <= 2) throw timeout();
    return success(receipts.get(id));
  };
  const upload = () => ctx.uploadPhotoFiles([file], { projectId: 7, timelineSectionId: 3, onProgress: event => phases.push(event.phase) });
  const [unconfirmed] = await upload();
  assert.equal(unconfirmed.status, 'rejected');
  assert.equal(unconfirmed.error.uploadCompletionUnknown, undefined, 'the staged row must remain eligible for manual retry');
  assert.equal(phases.at(-1), 'failed');
  assert.match(posts[0].id, /^[0-9a-f]{8}-/i);
  assert.equal(posts[1].id, posts[0].id, 'automatic retry reused the key after confirmation timeout');
  const staging = ctx.useUploadStaging();
  staging.add([file], '3', false);
  staging.add([file], '3'); // skipped duplicate selection must retain the pending key
  allowDirect();

  const [recovered] = await upload();
  assert.equal(recovered.id, 51);
  assert.equal(posts[2].id, posts[0].id, 'manual retry recovered the existing receipt');
  assert.equal(receipts.size, 1);
  assert.deepEqual(direct, [], 'an ordinary retry cannot switch back to direct storage');
});

test('changing destination, workspace or metadata and reselecting a file each start a new intent', async () => {
  const { ctx, posts, setWorkspace, setToken } = harness();
  let input = { file: newPhoto(), projectId: 7, timelineSectionId: 3, title: '旧标题' };
  const keys = new Set();
  ctx.reply = () => { throw timeout(); };
  async function checkNew() {
    await assert.rejects(ctx.uploadPhotos(input), /上传确认超时/);
    const [first, retry] = posts.slice(-2);
    assert.ok(!keys.has(first.id));
    assert.deepEqual(retry.ids, [first.id]);
    keys.add(first.id);
  }

  await checkNew();
  input.timelineSectionId = 4;
  await checkNew();
  input.title = '新标题';
  await checkNew();
  input.description = '文件备注';
  await checkNew();
  input.projectId = 8;
  await checkNew();
  setWorkspace('legacy');
  await checkNew();
  assert.equal(posts.at(-1).headers['X-Mamage-Unit-Id'], 'legacy');
  setToken('next-fixture');
  await checkNew();
  const staging = ctx.useUploadStaging();
  staging.add([input.file], '4', false);
  staging.remove(input.file.name);
  staging.add([input.file], '4');
  await checkNew();
  staging.assign(input.file.name, '5');
  staging.assign(input.file.name, '4');
  await checkNew();
  input.file = newPhoto();
  await checkNew();
});

test('legacy FormData is unchanged; malformed receipts stay in review and ordinary video keeps its protocol', async () => {
  const { ctx, posts, allowDirect, direct } = harness();
  const form = new FormData();
  form.set('file', newPhoto());
  form.set('sectionId', '5');
  ctx.reply = () => ({ status: 200, responseText: '{}' });
  await assert.rejects(ctx.uploadPhotos(form), { uploadCompletionUnknown: true });
  assert.equal(posts.length, 1);
  assert.equal(form.get('clientRequestId'), null);
  const oldKey = posts[0].id;
  form.set('sectionId', '6');
  ctx.reply = () => success(12);
  await ctx.uploadPhotos(form);
  assert.notEqual(posts.at(-1).id, oldKey);

  ctx.reply = () => { throw timeout(); };
  const video = new File(['video'], 'sample.mp4', { type: 'video/mp4' });
  await assert.rejects(ctx.uploadPhotos({ file: video }), { uploadCompletionUnknown: true });
  assert.equal(posts.length, 3, 'ordinary video without idempotency never replays an ambiguous write');
  assert.equal(posts.at(-1).url, '/api/upload/video');
  assert.equal(posts.at(-1).id, null);

  allowDirect();
  await ctx.uploadPhotos({ file: newPhoto(), projectId: 7 });
  assert.equal(posts.length, 3);
  assert.equal(direct[0].clientRequestId, undefined);
});

test('automatic retry cannot cross a workspace switch during a timed-out request', async () => {
  const { ctx, posts, setWorkspace } = harness();
  const input = { file: newPhoto(), projectId: 7 };
  ctx.reply = () => { setWorkspace('2'); throw timeout(); };
  await assert.rejects(ctx.uploadPhotos(input), /工作区已切换/);
  assert.equal(posts.length, 1);
  ctx.reply = () => success(72);
  await ctx.uploadPhotos(input);
  assert.equal(posts[1].headers['X-Mamage-Unit-Id'], '2');
  assert.notEqual(posts[1].id, posts[0].id);
});

test('lease contention retries the original key, while a changed request conflict is final', async () => {
  const { ctx, posts } = harness();
  const input = { file: newPhoto(), projectId: 7 };
  ctx.reply = () => posts.length === 1
    ? { status: 409, responseText: '{"error":"UPLOAD_REQUEST_BUSY"}' } : success(11);
  assert.equal((await ctx.uploadPhotos(input)).id, 11);
  assert.equal(posts[1].id, posts[0].id);

  ctx.reply = () => ({ status: 409, responseText: '{"error":"UPLOAD_REQUEST_CHANGED"}' });
  await assert.rejects(ctx.uploadPhotos(input), { status: 409 });
  assert.equal(posts.length, 3);
});

const flush = () => new Promise(resolve => setImmediate(resolve));
const busy = retryAfter => ({ status: 409, responseText: '{"error":"UPLOAD_REQUEST_BUSY"}',
  headers: 'Retry-After: ' + retryAfter + '\r\n' });

test('busy retry honors Retry-After, coalesces repeat submits, and stops after one replay', async () => {
  const { ctx, posts, timers, advance } = harness({ manualClock: true });
  const input = { file: newPhoto(), projectId: 7 };
  ctx.reply = () => busy(posts.length === 1 ? '3' : new Date(ctx.Date.now() + 4000).toUTCString());
  const first = assert.rejects(ctx.uploadPhotos(input), { status: 409 });
  await flush();
  const duplicate = assert.rejects(ctx.uploadPhotos(input), { status: 409 });
  advance(2999);
  await flush();
  assert.equal(posts.length, 1);
  advance(1);
  await Promise.all([first, duplicate]);
  assert.equal(posts.length, 2);
  assert.equal(posts[1].id, posts[0].id);
  assert.equal(timers.size, 0);

  ctx.reply = () => success(13);
  const retry = ctx.uploadPhotos(input);
  await flush();
  advance(3999);
  await flush();
  assert.equal(posts.length, 2);
  advance(1);
  assert.equal((await retry).id, 13);
  assert.equal(posts[2].id, posts[0].id);
});

test('canceling via upload progress stops the timer and preserves the key for manual retry', async () => {
  const { ctx, posts, timers, advance } = harness({ manualClock: true });
  const file = newPhoto();
  let progress = createInitialUploadProgress([file]);
  const input = { file, projectId: 7, timelineSectionId: 3 };
  ctx.reply = () => busy('3');
  const canceled = assert.rejects(ctx.uploadPhotos(input, { onProgress: event => { progress = reduceUploadProgress(progress, event); } }),
    { name: 'AbortError' });
  await flush();
  progress.items[progress.order[0]].cancelRetry();
  await canceled;
  assert.equal(timers.size, 0);
  advance(3000);
  await flush();
  assert.equal(posts.length, 1);
  ctx.reply = () => success(14);
  assert.equal((await ctx.uploadPhotos(input)).id, 14);
  assert.equal(posts[1].id, posts[0].id);
});

test('a section change cancels the old wait; a very long Retry-After yields without a timer', async () => {
  const { ctx, posts, timers, advance } = harness({ manualClock: true });
  const file = newPhoto(), staging = ctx.useUploadStaging();
  staging.add([file], '3');
  const upload = timelineSectionId => ctx.uploadPhotos({ file, projectId: 7, timelineSectionId });
  ctx.reply = () => busy('3');
  const stale = assert.rejects(upload(3), { name: 'AbortError' });
  await flush();
  staging.assign(file.name, '4');
  await stale;
  advance(3000);
  assert.equal(timers.size, 0);
  assert.equal(posts.length, 1);

  ctx.reply = () => busy('120');
  await assert.rejects(upload(4), { status: 409 });
  await assert.rejects(upload(4), { status: 409 });
  assert.equal(timers.size, 0);
  assert.equal(posts.length, 2);
  assert.equal(posts[1].fields.timelineSectionId, '4');
  assert.notEqual(posts[1].id, posts[0].id);
});
