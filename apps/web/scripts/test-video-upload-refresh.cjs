const loadPhotoService = require('./fixtures/photo-service.cjs');
const assert = require('node:assert/strict'), { test } = require('node:test');
const receiptHelpers = require('../src/services/uploadReceipt.js');
const session = require('../src/services/sessionToken.js');

test('transcoding is not announced before the server has accepted the uploaded video into the album', async () => {
  const phases = [], calls = [];
  let finishComplete;
  const file = { size: 10, name: 'raw.mp4', type: 'video/mp4', slice: () => ({ size: 10 }) };
  const context = { Promise, setTimeout, DIRECT_VIDEO_PROXY_UPLOAD_CONCURRENCY: 1,
    resolveUploadApiUrl: value => value, ...session, readHeader: () => '',
    emitUploadProgress: (_callback, event) => phases.push(event.phase), abortDirectVideoUpload: async () => {},
    requestWithUploadProgress: async () => ({ status: 200, responseText: JSON.stringify({ etag: 'part-etag' }), headers: {} }),
    requestUploadJson: async url => { calls.push(url); return new Promise(resolve => { finishComplete = resolve; }); },
  };
  loadPhotoService(Object.assign(context, receiptHelpers), ['completeDirectUpload', 'uploadViaDirectVideoPartProxy']);
  const upload = context.uploadViaDirectVideoPartProxy({ sessionId: 'session', partSize: 5 * 1024 ** 2, partCount: 1, partUploadUrlPath: '/part/{partNumber}' }, file);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  const beforeAccepted = phases.slice();
  finishComplete({ id: 11, processingStatus: 'transcoding' });
  assert.equal((await upload).id, 11);
  assert.ok(!beforeAccepted.includes('video-processing'), 'Transferred bytes still awaiting the complete response are not yet a persistent transcoding album entry');
});

test('all video transports recover the original completion receipt without uploading the file again', async () => {
  for (const transport of ['proxy','post','multipart']) for (const outcome of ['recovered','unconfirmed']) {
    const calls = [];
    let dataWrites = 0, confirmations = 0;
    const file = {name:'fixture.mp4', type:'video/mp4',size:8,slice:() => ({size:8})};
    const ctx = {
      setTimeout:callback => setTimeout(callback, 1), parseMaybeJsonTags:() => undefined, emitUploadProgress() {},
      resolveUploadApiUrl:path => path, ...session, readHeader:() => 'etag',
      putSignedObject:async () => { dataWrites++; },
      requestWithUploadProgress:async () => { dataWrites++; return {status:200,responseText:'{"etag":"etag"}'}; },
      requestUploadJson:async (path, {data}) => {
        calls.push(path);
        if (path.endsWith('/init')) {
          const init = {sessionId:'s', partSize:5242880, partCount:1};
          if (transport === 'post') init.upload = {uploadUrl:'signed',formFields:{}};
          if (transport === 'proxy') Object.assign(init, {transport:'proxy',partUploadUrlPath:'/part/{partNumber}'});
          return init;
        }
        if (path.endsWith('/parts')) return {parts:[{partNumber:1, uploadUrl:'part'}]};
        assert.ok(path.endsWith('/complete'), 'Only the same completion request can be retried');
        assert.equal(data.sessionId,'s');
        confirmations++;
        if (confirmations === 1 || outcome === 'unconfirmed') throw new TypeError('lost response');
        return {id:28};
      },
    };
    loadPhotoService(Object.assign(ctx, receiptHelpers), [
      'DIRECT_VIDEO_UPLOAD_CONCURRENCY', 'DIRECT_VIDEO_PART_URL_BATCH', 'DIRECT_VIDEO_PROXY_UPLOAD_CONCURRENCY',
      'NON_RETRYABLE_DIRECT_VIDEO_ERRORS', 'abortDirectVideoUpload', 'isNetworkLevelError', 'completeDirectUpload',
      'uploadViaDirectVideoPartProxy', 'uploadViaDirectVideo',
    ]);
    const result = ctx.uploadViaDirectVideo(file, {projectId:7});
    if (outcome === 'recovered') assert.equal((await result).id,28);
    else await assert.rejects(result, error => error.uploadCompletionUnknown && error.directUploadCompletionUnknown);
    assert.equal(dataWrites,1); assert.equal(confirmations,2);
    assert.equal(calls.filter(path => path.endsWith('/init')).length,1);
  }
});

test('ordinary upload distinguishes a refused file, a lost receipt and a confirmed media ID', async () => {
  for (const outcome of ['refused','interrupted','invalid json','empty receipt','confirmed']) {
    const ctx = {
      isVideoFile:() => false, emitUploadProgress() {}, resolveUploadApiUrl:path => path, ...session,
      requestWithUploadProgress:async ({onUploadComplete}) => {
        onUploadComplete();
        if (outcome === 'refused') return {status:422, responseText:'{}'};
        if (outcome === 'interrupted') throw new TypeError('lost response');
        return {status:200, responseText:outcome === 'confirmed' ? '{"id":31}' : outcome === 'invalid json' ? 'unexpected html' : '{}'};
      },
    };
    loadPhotoService(Object.assign(ctx, receiptHelpers), ['PHOTO_UPLOAD_CONFIRMATION_TIMEOUT_MS', 'uploadViaApi']);
    const result = ctx.uploadViaApi({}, {file:{size:6}});
    if (outcome === 'confirmed') assert.equal((await result).id,31);
    else if (outcome === 'refused') await assert.rejects(result, error => error.status === 422 && !error.uploadCompletionUnknown);
    else await assert.rejects(result, error => error.uploadCompletionUnknown === true);
  }
});

const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition) {
  const end = Date.now() + 2000;
  while (!condition()) {
    assert.ok(Date.now() < end, 'Expected polling transition within two seconds');
    await tick(2);
  }
}
const quick = { initial: 0, interval: 5, attempts: 2 };
async function createPoller(load) {
  const { createPhotoStatusPolling } = await import('../src/services/photoStatusPolling.js');
  return createPhotoStatusPolling(load, { analysis: quick, transcript: quick, playback: quick });
}

test('concurrent status checks share one photo detail and only the final consumer aborts it', async () => {
  const reads = [], applied = [];
  const poller = await createPoller((id, { signal }) =>
    new Promise(resolve => reads.push({ id, signal, resolve })));
  const detach = poller.attach();
  const watch = kind => poller.start(kind, 17, photo => { applied.push([kind, photo.id]); return true; });
  assert.equal(watch('analysis'), true);
  assert.equal(watch('analysis'), false);
  assert.equal(watch('transcript'), true);
  await until(() => reads.length > 0);
  await tick(8);
  assert.equal(reads.length, 1);
  poller.cancel('transcript', 17);
  assert.equal(reads[0].signal.aborted, false);
  reads[0].resolve({ id: 17 });
  await until(() => applied.length);
  assert.deepEqual(applied, [['analysis', 17]]);

  watch('playback');
  await until(() => reads.length === 2);
  poller.cancel('playback', 17);
  assert.equal(reads[1].signal.aborted, true);
  watch('playback');
  await until(() => reads.length === 3);
  reads[1].resolve({ id: 'stale' });
  reads[2].resolve({ id: 17 });
  await until(() => applied.length === 2);
  assert.deepEqual(applied[1], ['playback', 17]);
  detach();
  assert.equal(watch('analysis'), false, 'A late upload cannot subscribe an unmounted gallery');
});

test('denials, deleted photos and exhausted retries stay dormant until scope change or explicit cancel', async () => {
  for (const status of [401, 403, 404, 503]) {
    let reads = 0, finished = 0;
    const poller = await createPoller(async () => { reads++; throw Object.assign(Error('fixture'), { status }); });
    const detach = poller.attach();
    const watch = () => poller.start('playback', 27, () => assert.fail('no data'), () => finished++);
    watch();
    await until(() => finished === 1);
    assert.equal(reads, status === 503 ? quick.attempts : 1);
    assert.equal(watch(), false);
    detach();
    const detachAgain = poller.attach();
    assert.equal(watch(), true);
    detachAgain();
  }
});
