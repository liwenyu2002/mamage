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
    normalizeUploadPayload: payload => ({file:payload.file, fields:payload, formData:payload}),
    getUploadFileLimitError: () => null, getUnsupportedReason: () => null,
    getUploadApiBase: async () => '', isVideoFile: () => false, canTryDirectUpload: () => true,
    readErrorBody: () => null,
    putSignedObject: async () => { throw Object.assign(new Error('Network error during upload'), { status: 0 }); },
    uploadViaApi: async () => ({ id: ++proxyWrites }),
  });
  loadPhotoService(batch.context, ['isDirectUploadUnavailable', 'uploadPhotos', 'uploadPhotoFiles']);
  const files = [file, {...file, name: 'next.jpg'}];
  assert.equal((await batch.context.uploadPhotoFiles(files, { projectId: 1 })).filter(item => item.status === 'fulfilled').length, 2);
  assert.equal(batch.calls.filter(call => call.route.endsWith('/init')).length, 1, 'one unreachable direct upload switches the rest of this batch to the server');
  await batch.context.uploadPhotoFiles([file], { projectId: 1 });
  assert.equal(batch.calls.filter(call => call.route.endsWith('/init')).length, 2, 'a new batch can try direct upload again');

  let deadline;
  const proxy = {
    Promise, emitUploadProgress() {},
    setTimeout: callback => { deadline = callback; return 1; }, clearTimeout() {},
    XMLHttpRequest: class {
      upload = {};
      open() {}
      send() { this.upload.onload(); }
      abort() { this.onabort?.(); }
    },
  };
  loadPhotoService(proxy, ['requestWithUploadProgress']);
  const waiting = proxy.requestWithUploadProgress({url:'/api/upload/photo', confirmationTimeoutMs:120000});
  assert.equal(typeof deadline, 'function', 'start the confirmation timeout after the request body is sent');
  deadline();
  await assert.rejects(waiting, /上传确认超时/);
  console.log('PASS: upload receipt recovery, batch fallback and confirmation timeout');
})().catch(error => { console.error(error); process.exitCode = 1; });
