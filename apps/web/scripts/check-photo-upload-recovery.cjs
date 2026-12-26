const assert = require('node:assert/strict');
const loadPhotoService = require('./fixtures/photo-service.cjs');
const receiptHelpers = require('../src/services/uploadReceipt.js');
const file = { name: 'test.jpg', size: 10, type: 'image/jpeg' };

function harness({ failAllCompletions = false, failThumbnail = false } = {}) {
  const calls = [];
  let completeCount = 0, finishOriginal;
  const context = {
    Promise, setTimeout: callback => setTimeout(callback, 1),
    MAX_VIDEO_API_FALLBACK_BYTES: 5 * 1024 ** 3,
    parseMaybeJsonTags: tags => tags, emitUploadProgress() {},
    createThumbnailBlob: async () => ({ size: 2 }),
    putSignedObject: async target => {
      if (!failThumbnail) return;
      if (target.key === 'thumb') throw new Error('thumbnail upload failed');
      await new Promise(resolve => { finishOriginal = resolve; });
    },
    requestUploadJson: async (route, options) => {
      calls.push({ route, options });
      if (route.endsWith('/init')) return { sessionToken: 'signed-session', original: { key: 'original' }, thumb: { key: 'thumb' } };
      assert.equal(options.data.sessionToken, 'signed-session');
      if (route.endsWith('/abort')) return {};
      completeCount++;
      if (failAllCompletions || completeCount === 1) throw new TypeError('Failed to fetch');
      return { id: 77 };
    },
  };
  loadPhotoService(Object.assign(context, receiptHelpers), ['abortDirectUpload', 'completeDirectUpload', 'uploadViaDirectCos', 'shouldFallbackToApi']);
  return { context, calls, finishOriginal: () => finishOriginal() };
}

(async () => {
  const retried = harness();
  assert.equal((await retried.context.uploadViaDirectCos(file, { projectId: 1 })).id, 77);
  assert.equal(retried.calls.filter(call => call.route.endsWith('/complete')).length, 2);
  assert.equal(retried.calls.filter(call => call.route.endsWith('/abort')).length, 0);

  const unknown = harness({ failAllCompletions: true });
  await assert.rejects(unknown.context.uploadViaDirectCos(file, { projectId: 1 }), error => {
    assert.equal(error.directUploadCompletionUnknown, true);
    assert.equal(unknown.context.shouldFallbackToApi(error, file), false, 'uncertain completion must not trigger a duplicate API upload');
    return true;
  });
  assert.equal(unknown.calls.filter(call => call.route.endsWith('/abort')).length, 0, 'lost completion responses must not delete committed media');

  const partial = harness({ failThumbnail: true });
  const upload = partial.context.uploadViaDirectCos(file, { projectId: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(partial.calls.filter(call => call.route.endsWith('/abort')).length, 0, 'abort must wait for both uploads to settle');
  partial.finishOriginal();
  await assert.rejects(upload, /thumbnail upload failed/);
  assert.equal(partial.calls.filter(call => call.route.endsWith('/abort')).length, 1);

  const batch = harness();
  let proxyWrites = 0;
  Object.assign(batch.context, {
    DEFAULT_UPLOAD_CONCURRENCY: 1,
    mapConcurrent: require('../../server/lib/editor_shared/mapConcurrent.mjs').mapConcurrent,
    FormData, AbortController, getToken: () => null, sessionHeaders: () => ({}), assertCurrentSession() {},
    createClientRequestId: require('../src/utils/clientRequestId.js').createClientRequestId,
    normalizeUploadPayload: payload => ({file:payload.file, fields:payload, formData:new FormData()}),
    getUploadFileLimitError: () => null, getUnsupportedReason: () => null,
    getUploadApiBase: async () => '', isVideoFile: () => false, canTryDirectUpload: () => true,
    readErrorBody: () => null,
    putSignedObject: async () => { throw Object.assign(new Error('Network error during upload'), { status: 0 }); },
    uploadViaApi: async () => ({ id: ++proxyWrites }),
  });
  loadPhotoService(batch.context, [
    'ordinaryPhotoRequests', 'resetPhotoUploadIntent', 'pendingPhotoReceipt', 'photoUploadScope', 'matchingPhotoUploadIntent', 'assertPhotoUploadDestination', 'assertPhotoUploadScope',
    'isRetryablePhotoUploadError', 'MAX_PHOTO_RETRY_WAIT_MS', 'photoRetryAfterMs', 'waitForPhotoRetry', 'uploadOrdinaryPhoto', 'isDirectUploadUnavailable', 'uploadPhotos', 'uploadPhotoFiles',
  ]);
  const files = [file, {...file, name: 'next.jpg'}];
  const outcomes = await batch.context.uploadPhotoFiles(files, { projectId: 1 });
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 2,
    outcomes.map(item => item.error?.stack || item.status).join('\n'));
  assert.equal(batch.calls.filter(call => call.route.endsWith('/init')).length, 1, 'one unreachable direct upload switches the rest of this batch to the server');
  await batch.context.uploadPhotoFiles([file], { projectId: 1 });
  assert.equal(batch.calls.filter(call => call.route.endsWith('/init')).length, 2, 'a new batch can try direct upload again');

  const timers = new Map();
  let xhr, nextTimer = 0;
  const proxy = {
    Promise, UPLOAD_IDLE_TIMEOUT_MS: 120000, UPLOAD_CONFIRMATION_TIMEOUT_MS: 120000, emitUploadProgress() {},
    setTimeout: (callback, ms) => { timers.set(++nextTimer, { callback, ms }); return nextTimer; },
    clearTimeout: id => timers.delete(id),
    XMLHttpRequest: class {
      upload = {};
      open() {}
      send() { xhr = this; }
      abort() { this.aborted = true; this.onabort?.(); }
    },
  };
  loadPhotoService(proxy, ['requestWithUploadProgress']);
  const waiting = proxy.requestWithUploadProgress({ url: '/api/upload/photo', confirmationTimeoutMs: 120000 });
  let [firstTimer] = timers.keys();
  assert.ok(firstTimer, 'start a deadline before sending the first bytes');
  xhr.upload.onprogress({ loaded: 3, total: 10, lengthComputable: true });
  assert.equal(timers.has(firstTimer), false, 'advancing bytes refresh the deadline');
  assert.equal(timers.size, 1);
  [firstTimer] = timers.keys();
  xhr.upload.onprogress({ loaded: 3, total: 10, lengthComputable: true });
  assert.ok(timers.has(firstTimer), 'duplicate progress cannot keep a stalled request alive');
  timers.get(firstTimer).callback();
  await assert.rejects(waiting, /上传传输超时/);
  assert.equal(xhr.aborted, true);
  assert.equal(timers.size, 0);

  const confirmation = proxy.requestWithUploadProgress({ url: '/api/upload/photo', confirmationTimeoutMs: 3456 });
  xhr.upload.onload();
  assert.equal(timers.size, 1);
  const [confirmTimer] = timers.values();
  assert.equal(confirmTimer.ms, 3456);
  confirmTimer.callback();
  await assert.rejects(confirmation, /上传确认超时/);
  assert.equal(xhr.aborted, true);
  assert.equal(timers.size, 0);

  const success = proxy.requestWithUploadProgress({ url: '/api/upload/photo' });
  xhr.upload.onload();
  xhr.status = 200;
  xhr.onload();
  assert.equal((await success).status, 200);
  assert.equal(timers.size, 0, 'successful requests release their timer');
  const cancellation = new AbortController();
  const canceled = proxy.requestWithUploadProgress({ url: '/api/upload/photo', signal: cancellation.signal });
  cancellation.abort();
  await assert.rejects(canceled, { name: 'AbortError' });
  assert.equal(xhr.aborted, true, 'explicit cancellation aborts the pending XHR');
  assert.equal(timers.size, 0);
  const { requestDeadline } = await import('../src/services/requestDeadline.js');
  const requestedTimeouts = [];
  let lanRequests = 0;
  const json = {
    normalizeApiBase: base => base,
    resolveUploadApiUrl: (path, base) => base + path,
    request: async (_path, options) => { requestedTimeouts.push(options.timeoutMs); return { id: 91 }; },
    getToken: () => null, sessionHeaders: (_token, headers) => headers,
    requestDeadline: (signal, ms) => {
      requestedTimeouts.push(ms);
      return requestDeadline(signal, 5);
    },
    fetch: async (_url, { signal }) => {
      lanRequests++;
      if (lanRequests === 2) {
        return { ok: true, headers: { get: () => 'application/json' }, text: async () => '{"id":92}' };
      }
      return {
        text: () => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        }),
      };
    },
    assertCurrentSession() {},
    ...receiptHelpers,
  };
  loadPhotoService(json, ['UPLOAD_CONFIRMATION_TIMEOUT_MS', 'requestUploadJson', 'completeDirectUpload']);
  await json.requestUploadJson('/api/upload/photo/direct/init');
  assert.equal((await json.completeDirectUpload('/api/upload/photo/direct/complete', {}, 'https://lan.invalid')).id, 92);
  assert.deepEqual(requestedTimeouts, [30000, 120000, 120000], 'both transports apply deadlines; a stalled LAN receipt retries the same completion');
  console.log('PASS: upload receipt recovery, batch fallback and transport deadlines');
})().catch(error => { console.error(error); process.exitCode = 1; });
