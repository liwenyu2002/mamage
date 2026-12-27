const loadPhotoService = require('./fixtures/photo-service.cjs');
const assert = require('node:assert/strict'), { test } = require('node:test');
const receiptHelpers = require('../src/services/uploadReceipt.js');
const { readErrorBody } = require('../src/services/httpError.mjs');
const session = require('../src/services/sessionToken.js');

const multipartDeclarations = [
  'DIRECT_VIDEO_UPLOAD_CONCURRENCY', 'DIRECT_VIDEO_PART_URL_BATCH', 'DIRECT_VIDEO_PROXY_UPLOAD_CONCURRENCY',
  'NON_RETRYABLE_DIRECT_VIDEO_ERRORS', 'abortDirectVideoUpload', 'isNetworkLevelError', 'completeDirectUpload',
  'runVideoPartWorkers', 'uploadVideoMultipart', 'uploadViaDirectVideo',
];
const partSize = 5 * 1024 ** 2;
const makeVideo = (size = partSize * 13 + 17) => ({
  name: 'fixture.mp4', type: 'video/mp4', size,
  slice: (start, end) => ({ start, end, size: end - start }),
});

function multipartFixture(transport, file, {
  write, confirm, sign, now, sliceSize = partSize, initExpiresIn, proxyFallback = false,
} = {}) {
  let token = 'account-a', workspace = '17';
  const controller = new AbortController();
  const api = [], parts = [], progress = [];
  const context = {
    ...(now && { Date: { now } }),
    setTimeout: callback => setTimeout(callback, 1), parseMaybeJsonTags: () => undefined,
    getToken: () => token,
    sessionHeaders: value => ({ Authorization: `Bearer ${value}`, 'x-mamage-unit-id': workspace }),
    emitUploadProgress: (_callback, event) => progress.push(event), resolveUploadApiUrl: path => path,
    requestWithUploadProgress: async options => {
      parts.push(options);
      const number = Number(new URL(options.url, 'http://fixture').pathname.split('/').pop());
      return write ? write(options, number) : {
        status: 200, responseText: JSON.stringify({ etag: `tag-${number}` }), headers: `etag: tag-${number}`,
      };
    },
    requestUploadJson: async (path, options) => {
      api.push({ path, ...options });
      context.assertPhotoUploadScope(options.scope);
      const { data } = options;
      if (path.endsWith('/init')) return {
        sessionId: data.transport ? 'proxy-session' : 'session', partSize: sliceSize, partCount: Math.ceil(file.size / sliceSize),
        expiresIn: initExpiresIn,
        transport: data.transport && proxyFallback ? 'proxy' : transport, partUploadUrlPath: '/proxy/{partNumber}',
      };
      if (path.endsWith('/parts') && sign) return sign(data);
      if (path.endsWith('/parts')) return {
        parts: data.partNumbers.slice().reverse().map(partNumber => ({ partNumber, uploadUrl: '/signed/' + partNumber })),
      };
      if (path.endsWith('/complete')) {
        const receipt = confirm ? await confirm(data) : { id: 28 };
        context.assertPhotoUploadScope(options.scope);
        return receipt;
      }
      assert.ok(path.endsWith('/abort'));
      return {};
    },
    getUploadFileLimitError: () => null, getUploadApiBase: async () => '', readErrorBody,
    normalizeUploadPayload: () => ({ file, fields: { projectId: 7 }, formData: null }),
    isVideoFile: () => true,
    uploadViaApi: async () => assert.fail('video bytes must not fall back to a second upload'),
    MAX_VIDEO_API_FALLBACK_BYTES: Number.MAX_SAFE_INTEGER,
    ...receiptHelpers,
  };
  loadPhotoService(context, [...multipartDeclarations, 'readHeader', 'photoUploadScope', 'assertPhotoUploadScope',
    'uploadPhotos', 'shouldFallbackToApi', 'isDirectUploadUnavailable']);
  const scope = context.photoUploadScope(controller.signal);
  return {
    api, parts, progress, controller, scope,
    upload: () => context.uploadPhotos({}, { batchRoute: { scope } }),
    switchWorkspace: () => { workspace = '18'; },
    switchAccount: () => { token = 'account-b'; },
  };
}

test('multipart slices and ETags stay ordered across out-of-order replies and bounded signature batches', async () => {
  for (const transport of ['direct', 'proxy']) {
    const file = makeVideo();
    const finished = [];
    let releaseFirst;
    const fixture = multipartFixture(transport, file, {
      async write(options, number) {
        options.onProgress({ loaded: options.body.size });
        if (number === 1) await new Promise(resolve => { releaseFirst = resolve; });
        finished.push(number);
        return { status: 200, responseText: number % 2 ? `{"etag":"tag-${number}"}` : 'not JSON', headers: `ETag: tag-${number}` };
      },
    });
    const result = fixture.upload();
    await until(() => finished.length > 0);
    assert.notEqual(finished[0], 1);
    releaseFirst();
    assert.equal((await result).id, 28);
    for (const part of fixture.parts) {
      const number = Number(part.url.split('/').pop());
      assert.deepEqual([part.body.start, part.body.end], [(number - 1) * partSize, Math.min(file.size, number * partSize)]);
      assert.equal(part.withCredentials, transport === 'proxy');
      assert.equal(part.headers?.Authorization, transport === 'proxy' ? 'Bearer account-a' : undefined);
      assert.equal(part.headers?.['x-mamage-unit-id'], transport === 'proxy' ? '17' : undefined);
    }
    const batches = fixture.api.filter(call => call.path.endsWith('/parts')).map(call => Array.from(call.data.partNumbers));
    assert.deepEqual(batches, transport === 'proxy' ? [] : [Array.from({ length: 12 }, (_, i) => 1 + i), [13, 14]]);
    const completion = fixture.api.find(call => call.path.endsWith('/complete'));
    assert.deepEqual(Array.from(completion.data.parts, ({ partNumber, etag }) => [partNumber, etag]),
      Array.from({ length: 14 }, (_, i) => [i + 1, `tag-${i + 1}`]));
    const loaded = fixture.progress.filter(event => event.phase === 'uploading').map(event => event.loaded);
    assert.ok(loaded.every((value, i) => value <= file.size && (i === 0 || loaded[i - 1] <= value)));
    assert.equal(loaded.at(-1), file.size);
    assert.deepEqual(fixture.progress.slice(-2).map(event => event.phase), ['completing', 'done']);
  }
});

test('36 slow 32 MiB parts renew the pending batch tail without retransmitting completed parts', async () => {
  const sliceSize = 32 * 1024 ** 2;
  let now = 0;
  const signatures = new Map(), wave = [], confirmations = [];
  const fixture = multipartFixture('direct', makeVideo(sliceSize * 36), {
    sliceSize,
    now: () => now,
    initExpiresIn: 3600,
    sign: ({ sessionId, partNumbers }) => ({
      sessionId,
      parts: partNumbers.map(partNumber => {
        const uploadUrl = '/signed/' + partNumber + '?issued=' + now;
        signatures.set(uploadUrl, now + 900000);
        return { partNumber, uploadUrl, expiresIn: 900 };
      }),
    }),
    write: ({ url }, number) => new Promise(resolve => {
      const expired = now >= signatures.get(url);
      wave.push(() => resolve({
        status: expired ? 403 : 200,
        responseText: expired ? '<Code>AccessDenied</Code><Message>Request has expired</Message>' : '',
        headers: 'etag: tag-' + number,
      }));
      if (wave.length === 3) {
        now += 101000;
        wave.splice(0).forEach(finish => finish());
      }
    }),
    async confirm(data) {
      confirmations.push(data);
      if (confirmations.length === 1) throw new TypeError('lost completion receipt');
      return { id: 81 };
    },
  });

  assert.equal((await fixture.upload()).id, 81);
  assert.equal(fixture.parts.length, 36);
  const numbered = fixture.parts.map(part => Number(new URL(part.url, 'http://fixture').pathname.split('/').pop()));
  assert.equal(new Set(numbered).size, 36);
  const signed = fixture.api.filter(call => call.path.endsWith('/parts')).map(call => Array.from(call.data.partNumbers));
  assert.deepEqual(signed, [
    Array.from({ length: 12 }, (_, i) => 1 + i),
    Array.from({ length: 12 }, (_, i) => 13 + i),
    Array.from({ length: 12 }, (_, i) => 25 + i),
    [10, 11, 12], [22, 23, 24], [34, 35, 36],
  ]);
  assert.ok(fixture.parts.some(part => part.url === '/signed/10?issued=909000'));
  assert.deepEqual(confirmations[0], confirmations[1]);
  assert.equal(confirmations[0].sessionId, 'session');
  assert.deepEqual(Array.from(confirmations[0].parts, ({ partNumber, etag }) => [partNumber, etag]),
    Array.from({ length: 36 }, (_, i) => [i + 1, 'tag-' + (i + 1)]));
  assert.equal(fixture.api.filter(call => call.path.endsWith('/init')).length, 1);
  assert.ok(fixture.api.every(call => !call.path.endsWith('/abort')));
});

test('an expired storage signature retries just that part once even when a legacy receipt omits expiry', async () => {
  let signed = 0;
  const fixture = multipartFixture('direct', makeVideo(partSize * 2), {
    sign: ({ partNumbers }) => ({ parts: partNumbers.map(partNumber =>
      ({ partNumber, uploadUrl: '/signed/' + partNumber + '?signature=' + ++signed })) }),
    write: async ({ url }, number) => number === 2 && signed === 2
      ? { status: 403, responseText: '<Error><Code>RequestExpired</Code></Error>' }
      : { status: 200, headers: 'etag: tag-' + new URL(url, 'http://fixture').searchParams.get('signature') },
  });
  assert.equal((await fixture.upload()).id, 28);
  assert.deepEqual(fixture.parts.map(part => part.url), ['/signed/1?signature=1', '/signed/2?signature=2', '/signed/2?signature=3']);
  assert.equal(fixture.parts[1].body, fixture.parts[2].body);
  const calls = fixture.api.filter(call => call.path.endsWith('/parts'));
  assert.deepEqual(calls.map(call => Array.from(call.data.partNumbers)), [[1, 2], [2]]);
  const completion = fixture.api.find(call => call.path.endsWith('/complete'));
  assert.deepEqual(Array.from(completion.data.parts, part => part.etag), ['tag-1', 'tag-3']);
});

test('storage access denial is terminal and repeated expiration has a bounded retry', async () => {
  for (const [message, attempts] of [
    ['<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>', 1],
    ['<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>', 2],
  ]) {
    const fixture = multipartFixture('direct', makeVideo(17), {
      write: async () => ({ status: 403, responseText: message }),
    });
    await assert.rejects(fixture.upload(), { status: 403 });
    assert.equal(fixture.parts.length, attempts);
    assert.equal(fixture.api.filter(call => call.path.endsWith('/parts')).length, attempts);
    assert.equal(fixture.api.filter(call => call.path.endsWith('/abort')).length, 1);
    assert.ok(fixture.api.every(call => !call.path.endsWith('/complete')));
  }
});

test('a scope cancellation aborts active parts and never completes or resends video under new authorization', async () => {
  for (const transport of ['direct', 'proxy']) for (const change of ['switchWorkspace', 'switchAccount', 'cancel']) {
    const fixture = multipartFixture(transport, makeVideo(), {
      write: ({ signal }) => new Promise((resolve, reject) => {
        if (!signal) { resolve({ status: 200, headers: 'etag: late', responseText: '{"etag":"late"}' }); return; }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    });
    const upload = fixture.upload();
    const rejection = assert.rejects(upload, error => error.code === 'UPLOAD_SCOPE_CHANGED');
    await until(() => fixture.parts.length === 2);
    fixture[change]?.();
    fixture.controller.abort();
    await rejection;
    assert.equal(fixture.parts.length, 2);
    assert.ok(fixture.parts.every(part => part.signal === fixture.scope.signal));
    assert.equal(fixture.api.filter(call => call.path.endsWith('/init')).length, 1);
    assert.ok(fixture.api.every(call => !call.path.endsWith('/complete') && !call.path.endsWith('/abort')));
  }
});

test('a scope change while awaiting completion keeps the original receipt unconfirmed', async () => {
  for (const transport of ['direct', 'proxy']) {
    let releaseReceipt;
    const file = makeVideo(17);
    const fixture = multipartFixture(transport, file, {
      confirm: () => new Promise(resolve => { releaseReceipt = resolve; }),
    });
    const result = fixture.upload();
    const rejection = assert.rejects(result, error => error.uploadCompletionUnknown && error.directUploadCompletionUnknown);
    await until(() => releaseReceipt);
    fixture.switchWorkspace();
    fixture.controller.abort();
    releaseReceipt({ id: 28 });
    await rejection;
    assert.equal(fixture.parts.length, 1);
    assert.equal(fixture.api.filter(call => call.path.endsWith('/init')).length, 1);
    assert.ok(fixture.api.every(call => !call.path.endsWith('/abort')));
    assert.ok(fixture.progress.every(event => event.phase !== 'done' && event.phase !== 'fallback'));
  }
});

test('a lost proxy completion after signed-route fallback only reconfirms the proxy session', async () => {
  const fixture = multipartFixture('direct', makeVideo(17), {
    proxyFallback: true,
    write: async ({ url }) => {
      if (url.startsWith('/signed/')) throw Object.assign(new Error('storage unavailable'), { status: 0 });
      return { status: 200, responseText: '{"etag":"proxy-tag"}' };
    },
    confirm: async () => { throw new TypeError('lost completion response'); },
  });
  await assert.rejects(fixture.upload(), error => error.uploadCompletionUnknown && error.directUploadCompletionUnknown);
  assert.deepEqual(fixture.parts.map(part => part.url), ['/signed/1', '/proxy/1']);
  const calls = fixture.api.map(call => [call.path.split('/').at(-1), call.data.sessionId || call.data.transport]);
  assert.deepEqual(calls, [['init', undefined], ['parts', 'session'], ['abort', 'session'],
    ['init', 'proxy'], ['complete', 'proxy-session'], ['complete', 'proxy-session']]);
});

test('a proxy part retry reuses the slice and its progress never moves backward', async () => {
  let attempts = 0;
  const fixture = multipartFixture('proxy', makeVideo(17), {
    write: async ({ onProgress }) => {
      attempts++;
      onProgress({ loaded: attempts === 1 ? 12 : 1 });
      return attempts === 1 ? { status: 429 } : { status: 200, responseText: '{"etag":"proxy-tag"}' };
    },
  });
  assert.equal((await fixture.upload()).id, 28);
  assert.equal(fixture.parts.length, 2);
  assert.equal(fixture.parts[0].body, fixture.parts[1].body);
  assert.deepEqual(fixture.progress.filter(event => event.phase === 'uploading').map(event => event.loaded), [12, 17]);
});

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
  loadPhotoService(Object.assign(context, receiptHelpers), ['runVideoPartWorkers', 'uploadVideoMultipart']);
  const upload = context.uploadVideoMultipart({ sessionId: 'session', transport: 'proxy', partSize, partCount: 1, partUploadUrlPath: '/part/{partNumber}' }, file);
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
    loadPhotoService(Object.assign(ctx, receiptHelpers), multipartDeclarations);
    const result = ctx.uploadViaDirectVideo(file, {projectId:7});
    if (outcome === 'recovered') assert.equal((await result).id,28);
    else await assert.rejects(result, error => error.uploadCompletionUnknown && error.directUploadCompletionUnknown);
    assert.equal(dataWrites,1); assert.equal(confirmations,2);
    assert.equal(calls.filter(path => path.endsWith('/init')).length,1);
  }
});

test('multipart failure drains active parts before abort and stops scheduling new parts', async () => {
  for (const { transport, status } of [
    { transport: 'proxy', status: 422 },
    { transport: 'direct', status: 422 },
    { transport: 'direct', status: 0 },
  ]) {
    const writes = [], sessionCalls = [];
    let rejectFirst, finishSecond;
    const ctx = {
      setTimeout, parseMaybeJsonTags: () => undefined, emitUploadProgress() {},
      resolveUploadApiUrl: path => path, ...session, readHeader: () => 'etag',
      requestWithUploadProgress: ({ url }) => {
        writes.push(url);
        if (writes.length === 1) return new Promise((_resolve, reject) => { rejectFirst = reject; });
        if (writes.length === 2) return new Promise(resolve => { finishSecond = resolve; });
        return Promise.resolve({ status: 200, responseText: '{"etag":"etag"}' });
      },
      requestUploadJson: async (path, { data }) => {
        if (path.endsWith('/init')) {
          if (data.transport === 'proxy') {
            sessionCalls.push('retry proxy');
            throw new TypeError('proxy unavailable');
          }
          return { sessionId: 's', transport, partSize: 5242880, partCount: 14, partUploadUrlPath: '/part/{partNumber}' };
        }
        if (path.endsWith('/parts')) return { parts: data.partNumbers.map(partNumber => ({ partNumber, uploadUrl: '/part/' + partNumber })) };
        if (path.endsWith('/abort')) { sessionCalls.push('abort ' + data.sessionId); return {}; }
        assert.fail('A failed multipart upload cannot complete');
      },
    };
    loadPhotoService(ctx, multipartDeclarations);
    const partSize = 5242880;
    const file = { size: 14 * partSize, slice: (start, end) => ({ size: end - start }) };
    const uploading = ctx.uploadViaDirectVideo(file, { projectId: 7 });
    const failed = assert.rejects(uploading, /first part failed/);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(writes, ['/part/1', transport === 'proxy' ? '/part/2' : '/part/13']);
    rejectFirst(Object.assign(new Error('first part failed'), { status }));
    await new Promise(resolve => setImmediate(resolve));
    const earlySessionCalls = sessionCalls.slice();
    finishSecond({ status: 200, responseText: '{"etag":"etag"}' });
    await failed;
    assert.deepEqual(earlySessionCalls, [], transport + ' cleaned up while another part was still active');
    assert.deepEqual(sessionCalls, status === 0 ? ['abort s', 'retry proxy'] : ['abort s']);
    assert.equal(writes.length, 2, transport + ' submitted a new part after a terminal failure');
  }
});

test('ordinary upload distinguishes a refused file, a lost receipt and a confirmed media ID', async () => {
  for (const outcome of ['refused','stalled transfer','interrupted','invalid json','empty receipt','confirmed']) {
    const ctx = {
      XMLHttpRequest: class {}, isVideoFile:() => false, emitUploadProgress() {}, resolveUploadApiUrl:path => path, ...session,
      requestWithUploadProgress:async ({onUploadComplete}) => {
        if (outcome === 'stalled transfer') throw Object.assign(new Error('上传传输超时'), { status: 0 });
        onUploadComplete();
        if (outcome === 'refused') return {status:422, responseText:'{}'};
        if (outcome === 'interrupted') throw new TypeError('lost response');
        return {status:200, responseText:outcome === 'confirmed' ? '{"id":31}' : outcome === 'invalid json' ? 'unexpected html' : '{}'};
      },
    };
    loadPhotoService(Object.assign(ctx, receiptHelpers), ['UPLOAD_CONFIRMATION_TIMEOUT_MS', 'VIDEO_API_CONFIRMATION_TIMEOUT_MS', 'uploadViaApi']);
    const result = ctx.uploadViaApi({}, {file:{size:6}});
    if (outcome === 'confirmed') assert.equal((await result).id,31);
    else if (outcome === 'refused') await assert.rejects(result, error => error.status === 422 && !error.uploadCompletionUnknown);
    else if (outcome === 'stalled transfer') await assert.rejects(result, error => error.status === 0 && !error.uploadCompletionUnknown);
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
  for (const status of [401, 403, 404, 503, 'AUTH_SESSION_CHANGED']) {
    let reads = 0, finished = 0;
    const poller = await createPoller(async () => {
      reads++;
      throw Object.assign(Error('fixture'), typeof status === 'number' ? { status } : { code: status });
    });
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

test('a scheduled retry counts even when the wall clock is one millisecond short', async t => {
  let now = 0, reads = 0, finished = 0;
  const poller = await createPoller(async () => {
    reads++;
    throw Object.assign(Error('unavailable'), { status: 503 });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(Date, 'now', () => now);
  const detach = poller.attach();
  poller.start('playback', 27, () => assert.fail('no data'), () => finished++);
  t.mock.timers.tick(quick.initial);
  await Promise.resolve();
  now += quick.interval - 1;
  t.mock.timers.tick(quick.interval);
  await Promise.resolve();
  now += quick.interval;
  t.mock.timers.tick(quick.interval);
  await Promise.resolve();
  assert.equal(reads, quick.attempts);
  assert.equal(finished, 1);
  detach();
});

test('download titles use one extension and keep Chinese, dates and complete UTF-8 characters', async () => {
  const { albumDownloadBase, mediaDownloadName } = await import('../../server/lib/editor_shared/mediaKind.mjs');
  const photo = albumDownloadBase({ name: 'DON_8759.JPG' }, 1);
  assert.equal(mediaDownloadName(photo, { url: '/images/1.jpg?download=1' }), 'DON_8759.jpg');
  assert.equal(albumDownloadBase({ name: '活动.12.26' }, 1), '活动.12.26');
  assert.equal(albumDownloadBase({ title: ' ../活动\n现场\\照:片.jpeg ' }, 4), '_活动_现场_照_片');
  assert.equal(albumDownloadBase({ name: ' . ' }, 3), 'photo-4');
  const video = { id: 8, name: '发言.MOV', timelineSectionName: '闭幕会', mediaType: 'video' };
  const full = albumDownloadBase(video, 2, { name: '2026.07.08 团代会' });
  assert.equal(mediaDownloadName(full, { url: '/8.mp4', variant: 'playback' }), '2026.07.08 团代会_闭幕会_发言_8_播放版.mp4');
  const long = albumDownloadBase(video, 2, { name: '会'.repeat(59) + '🎞' });
  assert.equal(long, '会'.repeat(59) + '_8');
  assert.equal(Buffer.from(long).toString(), long);
});

test('staggered photo checks receive one shared result, including a terminal access change', async t => {
  const { createPhotoStatusPolling } = await import('../src/services/photoStatusPolling.js');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  for (const denied of [false, true]) {
    const reads = [], applied = [], ended = [];
    const poller = createPhotoStatusPolling(async id => {
      reads.push(id);
      if (denied) throw Object.assign(Error('changed'), { code: 'AUTH_SESSION_CHANGED' });
      return { id };
    });
    const detach = poller.attach();
    const stages = ['analysis', 'playback', 'transcript'];
    for (const kind of stages) {
      poller.start(kind, 81, photo => { applied.push(kind + photo.id); return true; }, () => ended.push(kind));
    }
    t.mock.timers.tick(350);
    await Promise.resolve();
    assert.deepEqual(ended.sort(), stages);
    assert.deepEqual(applied.sort(), denied ? [] : stages.map(kind => kind + '81'));
    t.mock.timers.tick(2500);
    await Promise.resolve();
    assert.deepEqual(reads, ['81']);
    if (denied) assert.equal(poller.start('analysis', '81', () => true), false);
    detach();
  }
});

test('transient errors, staggered retries and cancellation preserve each subscription budget', async t => {
  const { createPhotoStatusPolling } = await import('../src/services/photoStatusPolling.js');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const reads = [], applied = [], ended = [];
  const poller = createPhotoStatusPolling(async id => {
    reads.push([id, Date.now()]);
    if (reads.length === 1) throw Object.assign(Error('unavailable'), { status: 503 });
    return { id };
  }, { analysis: { initial: 5, interval: 10, attempts: 4 }, playback: { initial: 20, interval: 40, attempts: 2 } });
  const detach = poller.attach();
  for (const kind of ['analysis', 'playback']) {
    poller.start(kind, 84, () => { applied.push(kind); return false; }, () => ended.push(kind));
  }
  for (const step of [5, 10, 10, 10]) {
    t.mock.timers.tick(step);
    await Promise.resolve();
  }
  assert.deepEqual(ended, ['analysis']);
  assert.equal(applied.filter(item => item === 'playback').length, 3);
  assert.equal(reads.length, 4);
  t.mock.timers.tick(40);
  await Promise.resolve();
  assert.deepEqual(ended, ['analysis', 'playback']);
  assert.equal(reads.length, 5);
  poller.cancel('playback', 84);
  assert.equal(poller.start('playback', 84, () => true), true);
  detach();
  t.mock.timers.tick(100);
  assert.equal(reads.length, 5);
});
