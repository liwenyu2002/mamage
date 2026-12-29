const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const { createSharedStore } = require('../lib/shared_runtime_state');
const { registerDirectVideoMultipart } = require('../lib/direct_video_multipart');
const { cleanupExpiredVideoUploads } = require('../lib/direct_video_cleanup');

function response() {
  return { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}

async function completionFixture(status = 'uploading') {
  const store = createSharedStore('video-recovery-test', { enabled: false });
  const session = { id: 'fixture', orgId: 2, userId: 7, status, relPath: '/video.mp4', originalKey: 'video.mp4',
    storageUploadId: 'multipart', fileSize: 10, partCount: 1, metadata: { projectId: 4 } };
  await store.set(session.id, session);
  let committed, objectExists = false, completeCalls = 0;
  const context = {
    pool: {}, console: { error() {} }, setImmediate() {},
    directVideoUploads: store, getDirectVideoSession: () => store.get(session.id),
    ensureProjectInScope: async () => {}, ensureTimelineSectionInProject: async () => {},
    uploadDao: {
      findCommittedVideoByUrl: async () => committed,
      findCommittedPhotoScoped: async () => committed,
    },
    cosStorage: {
      headObject: async () => objectExists ? { ContentLength: session.fileSize } : null,
      completeMultipartUpload: async () => { completeCalls++; objectExists = true; },
    },
    createPhotoRecordWithRetry: async () => { committed = { id: 51 }; return committed.id; },
    getPhotographerName: async () => null, makeResponsePayload: ({ insertedId }) => ({ id: insertedId }),
    directVideoPostprocessing: new Set(), playbackJobsWaiting: [], attachVideoProcessingState: async rows => rows,
    distributed: () => false, enqueueDirectVideoPostProcess: () => true,
  };
  const source = fs.readFileSync(require.resolve('../routes/upload'), 'utf8');
  vm.runInNewContext(source.slice(source.indexOf('async function completeDirectVideo('),
    source.indexOf("router.post('/video/direct/abort'")), context);
  return { context, store, completeCalls: () => completeCalls, async complete() {
    const req = { user: { id: 7 }, body: { sessionId: session.id, parts: [{ partNumber: 1, etag: 'fixture' }] } };
    return store.withLock(session.id, conn => context.completeDirectVideo(req, response(), conn));
  } };
}

test('completion cannot reopen a cancelled session after a project access denial', async () => {
  const fixture = await completionFixture('cancelled');
  fixture.context.ensureProjectInScope = async () => { throw Object.assign(new Error('PROJECT_NOT_FOUND'), { status: 404 }); };
  assert.equal((await fixture.complete()).code, 404);
  assert.equal((await fixture.store.get('fixture')).status, 'cancelled');

  fixture.context.ensureProjectInScope = async () => {};
  assert.equal((await fixture.complete()).body.error, 'DIRECT_VIDEO_SESSION_NOT_FOUND');
  assert.equal(fixture.completeCalls(), 0);
});

test('a failed replay lookup cannot reopen a completed session whose photo was removed', async () => {
  const fixture = await completionFixture('done');
  fixture.context.uploadDao.findCommittedVideoByUrl = async () => { throw new Error('temporary database interruption'); };
  assert.equal((await fixture.complete()).code, 500);
  assert.equal((await fixture.store.get('fixture')).status, 'done');

  fixture.context.uploadDao.findCommittedVideoByUrl = async () => null;
  assert.equal((await fixture.complete()).code, 410);
  assert.equal(fixture.completeCalls(), 0);
});

test('a transient registration failure leaves the upload resumable without repeating multipart completion', async () => {
  const fixture = await completionFixture();
  const create = fixture.context.createPhotoRecordWithRetry;
  fixture.context.createPhotoRecordWithRetry = async () => { throw new Error('temporary registration failure'); };
  assert.equal((await fixture.complete()).code, 500);
  assert.equal((await fixture.store.get('fixture')).status, 'uploading');
  assert.equal(fixture.completeCalls(), 1);

  fixture.context.createPhotoRecordWithRetry = create;
  assert.equal((await fixture.complete()).body.id, 51);
  assert.equal((await fixture.store.get('fixture')).status, 'done');
  assert.equal((await fixture.complete()).body.id, 51);
  assert.equal(fixture.completeCalls(), 1);
});

test('a lost session-write acknowledgement leaves an already saved receipt intact', async () => {
  const fixture = await completionFixture();
  const set = fixture.store.set;
  fixture.store.set = async (key, value) => {
    await set(key, value);
    throw new Error('session write reply lost');
  };
  assert.equal((await fixture.complete()).code, 500);
  assert.equal((await fixture.store.get('fixture')).status, 'done');
  fixture.store.set = set;
  assert.equal((await fixture.complete()).body.id, 51);
  assert.equal(fixture.completeCalls(), 1);
});

test('failed init retries an unconfirmed abort without deleting an object on NoSuchUpload', async () => {
  const session = { id: 'init', originalKey: 'init.mp4', relPath: '/init.mp4', status: 'uploading', expiresAt: Date.now() + 60000 };
  const sessions = createSharedStore('video-init-test', { enabled: false });
  const set = sessions.set;
  const failure = Error('registration failed');
  sessions.set = async () => {
    sessions.set = set;
    throw failure;
  };
  const aborts = [];
  const storage = {
    async createMultipartUpload() { return { uploadId: 'parts' }; },
    async abortMultipartUpload(key, id) {
      aborts.push([key, id]);
      if (aborts.length === 1) throw Error('lost abort reply');
      // The first abort succeeded but its acknowledgement was lost.
      throw Object.assign(Error('already aborted'), { code: 'NoSuchUpload' });
    },
    async deleteObjects() { assert.fail('init never exposed the upload for completion'); },
  };
  await assert.rejects(registerDirectVideoMultipart({ storage, sessions, session }), error => error === failure);
  assert.equal((await sessions.get(session.id))?.status, 'cancelled');
  await cleanupExpiredVideoUploads({ sessions, storage, db: { query: async () => [[]] } });
  assert.deepEqual(aborts, [['init.mp4', 'parts'], ['init.mp4', 'parts']]);
  assert.equal(await sessions.get(session.id), undefined);
});

test('multipart init checks scope and limits before allocating storage, and rolls back failed registration', async () => {
  const storageCalls = [], sessions = new Map();
  let handler, failSet;
  const context = {
    router: { post(url, guard, cb) { assert.equal(url, '/video/direct/init'); assert.equal(guard, 'upload.photo'); handler = cb; } },
    requirePermission: permission => permission,
    console: { error() {} }, process: { env: {} }, pool: {},
    parseEnvBoolean: () => true, getOrgId: () => 2, readPhotoMetadata: () => ({ projectId: 4 }),
    ensureProjectInScope: async (_db, _projectId, _orgId, req) => {
      if (req.denied) throw Object.assign(new Error('PROJECT_NOT_FOUND'), { status: 404 });
      return { unit_id: 3 };
    },
    ensureTimelineSectionInProject: async () => {},
    trimText: value => value, normalizeOriginalFilename: value => value, inferVideoMime: () => 'video/mp4',
    resolveDirectVideoTransport: () => 'proxy', buildObjectKeys: () => ({ originalKey: 'attempt.mp4' }),
    getDirectVideoSessionTtlMs: () => 120000, uuidv4: () => 'fixture',
    MAX_VIDEO_UPLOAD_BYTES: 1000, DIRECT_VIDEO_PROXY_PART_SIZE: 10, DIRECT_VIDEO_MAX_PARTS: 2,
    SIGNED_UPLOAD_EXPIRES_SECONDS: 900, UPLOAD_CACHE_CONTROL: 'fixture-cache',
    registerDirectVideoMultipart, scheduleDirectVideoCleanup() {},
    cosStorage: {
      isConfigured: () => true,
      async createMultipartUpload(key) { storageCalls.push(['create', key]); return { uploadId: 'parts-1' }; },
      async abortMultipartUpload(key, uploadId) { storageCalls.push(['abort', key, uploadId]); return {}; },
    },
    directVideoUploads: { async set(id, session) {
      if (failSet) throw new Error('session store unavailable');
      sessions.set(id, session);
    } },
  };
  const source = fs.readFileSync(require.resolve('../routes/upload'), 'utf8');
  vm.runInNewContext(source.slice(source.indexOf("router.post('/video/direct/init'"),
    source.indexOf("router.post('/video/direct/parts'")), context);
  const init = (fileSize, denied) => handler({ denied, user: { id: 7 }, body: { fileName: 'fixture.mp4', fileSize } }, response());

  assert.equal((await init(20, true)).code, 404);
  assert.equal((await init(21)).code, 413);
  assert.deepEqual(storageCalls, []);

  failSet = true;
  assert.equal((await init(20)).code, 500);
  assert.deepEqual(storageCalls, [['create', 'attempt.mp4'], ['abort', 'attempt.mp4', 'parts-1']]);
  assert.equal(sessions.size, 0);

  failSet = false;
  const ready = await init(20);
  assert.equal(ready.body.partCount, 2);
  assert.equal(ready.body.transport, 'proxy');
  assert.equal(sessions.get('fixture').storageUploadId, 'parts-1');
  assert.equal(storageCalls.filter(([action]) => action === 'abort').length, 1);
});
