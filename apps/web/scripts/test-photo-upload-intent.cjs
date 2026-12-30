const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test, beforeEach, afterEach } = require('node:test');
const vm = require('node:vm');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
const recovery = require('../src/services/photoUploadRecovery.js');
const loadPhotoService = require('./fixtures/photo-service.cjs');
const { createClientRequestId } = require('../src/utils/clientRequestId.js');
const { readErrorBody } = require('../src/services/httpError.mjs');
const receiptHelpers = require('../src/services/uploadReceipt.js');
const { isDuplicateStagedFile } = require('../src/utils/stagedFileDedup.js');
const { parseRecordId } = require('../src/utils/recordId.js');
const { createInitialUploadProgress, reduceUploadProgress, getUploadFileKey, getUploadFileMetadataKey } = require('../src/utils/uploadProgress.js');

// The browser fixture also exercises real IndexedDB. This mock makes the
// interleaving reproducible and only commits changes after a transaction ends.
function simulatedIndexedDB() {
  const entries = new Map(), queue = [];
  let running = false;
  function drain() {
    if (running || !queue.length) return;
    running = true;
    setImmediate(queue.shift());
  }
  const database = { failRetirement: false, open() {
    const opening = {};
    setImmediate(() => {
      opening.result = { close() {}, transaction() {
        const readings = [], writes = new Map();
        let abort = false;
        const txn = {
          abort() { abort = true; },
          objectStore: () => ({
            get(key) {
              const reading = {};
              if (!readings.length) {
                queue.push(() => {
                  try {
                    for (const [id, request] of readings) {
                      if (abort) break;
                      request.result = structuredClone(entries.get(id));
                      request.onsuccess?.();
                    }
                    if (abort) txn.onabort?.();
                    else {
                      for (const [id, value] of writes) entries.set(id, value);
                      txn.oncomplete();
                    }
                  } finally { running = false; drain(); }
                });
                drain();
              }
              readings.push([key, reading]);
              return reading;
            },
            put(value, key) {
              if (key.endsWith(':retired') && database.failRetirement) throw new Error('IDB write denied');
              writes.set(key, structuredClone(value));
            },
          }),
        };
        return txn;
      } };
      opening.onsuccess();
    });
    return opening;
  } };
  return database;
}

const nativeIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
beforeEach(() => Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: simulatedIndexedDB() }));
afterEach(() => {
  if (nativeIndexedDB) Object.defineProperty(globalThis, 'indexedDB', nativeIndexedDB);
  else delete globalThis.indexedDB;
});

const newPhoto = () => new File(['image'], 'sample.jpg', { type: 'image/jpeg', lastModified: 1 });
const timeout = () => Object.assign(new Error('上传确认超时'), { status: 0 });
const success = id => ({ status: 200, responseText: JSON.stringify({ id }) });

function harness({ manualClock = false } = {}) {
  let directPhoto = false, token = 'fixture', workspace = '1';
  const posts = [], direct = [], timers = new Map();
  let rows = [];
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
    React: { useState: initial => [initial, value => { if (Array.isArray(initial)) rows = value; }], useRef: current => ({ current }),
      useMemo: compute => compute(), useEffect() {} },
    getUploadFileKey, getUploadFileMetadataKey, isDuplicateStagedFile, parseRecordId, isNeverBrowserPreviewable: () => false, Toast: { warning() {} },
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
    'ordinaryPhotoRequests', 'resetPhotoUploadIntent', 'pendingPhotoReceipt', 'photoUploadScope', 'matchingPhotoUploadIntent', 'assertPhotoUploadDestination',
    'assertPhotoUploadScope', 'isRetryablePhotoUploadError', 'MAX_PHOTO_RETRY_WAIT_MS', 'photoRetryAfterMs',
    'waitForPhotoRetry', 'uploadOrdinaryPhoto', 'readHeader', 'uploadViaApi',
    'shouldFallbackToApi', 'isDirectUploadUnavailable', 'uploadPhotos', 'uploadPhotoFiles',
  ]);
  const staging = fs.readFileSync(require.resolve('../src/useUploadStaging.js'), 'utf8');
  vm.runInNewContext(staging.slice(staging.indexOf('export function stagedFilesBySection(')).replace(/export (?:default )?/g, ''), ctx);
  return { ctx, posts, direct, timers, advance, rows: () => rows, allowDirect: () => { directPhoto = true; },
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
  assert.equal(unconfirmed.error.uploadCompletionUnknown, true);
  assert.equal(unconfirmed.error.uploadReceiptPending, true, 'the staged row must remain eligible for its original retry');
  assert.equal(phases.at(-1), 'unconfirmed');
  assert.match(posts[0].id, /^[0-9a-f]{8}-/i);
  assert.equal(posts[1].id, posts[0].id, 'automatic retry reused the key after confirmation timeout');
  const staging = ctx.useUploadStaging();
  await staging.add([file], '3', false);
  staging.applyResults([unconfirmed]);
  await staging.add([file], '3'); // skipped duplicate selection must retain the pending key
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
  ctx.reply = () => ({ status: 422, responseText: '{"error":"IMAGE_DECODE_FAILED"}' });
  async function checkNew() {
    const count = posts.length;
    await assert.rejects(ctx.uploadPhotos(input), error => error.status === 422 && !error.uploadReceiptPending);
    assert.equal(posts.length, count + 1);
    const { id, ids } = posts.at(-1);
    assert.ok(!keys.has(id));
    assert.deepEqual(ids, [id]);
    keys.add(id);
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
  await staging.add([input.file], '4', false);
  staging.remove(getUploadFileKey(input.file));
  await staging.add([input.file], '4');
  await checkNew();
  staging.assign(getUploadFileKey(input.file), '5');
  staging.assign(getUploadFileKey(input.file), '4');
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
  await assert.rejects(ctx.uploadPhotos(form), { uploadReceiptPending: true });
  assert.equal(posts.length, 1);
  form.set('sectionId', '5');
  await ctx.uploadPhotos(form);
  assert.equal(posts.at(-1).id, oldKey);
  form.set('sectionId', '6');
  await ctx.uploadPhotos(form);
  assert.notEqual(posts.at(-1).id, oldKey);

  ctx.reply = () => { throw timeout(); };
  const video = new File(['video'], 'sample.mp4', { type: 'video/mp4' });
  await assert.rejects(ctx.uploadPhotos({ file: video }), { uploadCompletionUnknown: true });
  assert.equal(posts.length, 4, 'ordinary video without idempotency never replays an ambiguous write');
  assert.equal(posts.at(-1).url, '/api/upload/video');
  assert.equal(posts.at(-1).id, null);

  allowDirect();
  await ctx.uploadPhotos({ file: newPhoto(), projectId: 7 });
  assert.equal(posts.length, 4);
  assert.equal(direct[0].clientRequestId, undefined);
});

test('automatic retry cannot cross a workspace switch during a timed-out request', async () => {
  const { ctx, posts, setWorkspace } = harness();
  const input = { file: newPhoto(), projectId: 7 };
  ctx.reply = () => { setWorkspace('2'); throw timeout(); };
  await assert.rejects(ctx.uploadPhotos(input), /工作区已切换/);
  assert.equal(posts.length, 1);
  ctx.reply = () => success(72);
  await assert.rejects(ctx.uploadPhotos(input), { uploadReceiptPending: true });
  assert.equal(posts.length, 1);
  setWorkspace('1');
  await ctx.uploadPhotos(input);
  assert.equal(posts[1].headers['X-Mamage-Unit-Id'], '1');
  assert.equal(posts[1].id, posts[0].id);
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


test('pending receipts lock the section and a long Retry-After yields without a timer', async () => {
  const { ctx, posts, timers, rows } = harness({ manualClock: true });
  const file = newPhoto(), staging = ctx.useUploadStaging();
  await staging.add([file], '3');
  const upload = sectionId => ctx.uploadPhotoFiles([file], { projectId: 7, timelineSectionId: sectionId });
  ctx.reply = () => busy('120');
  const results = await upload(3);
  staging.applyResults(results);
  staging.assign(getUploadFileKey(file), '4');
  staging.remove(getUploadFileKey(file));
  assert.equal(rows()[0].sectionId, '3');
  assert.equal(rows()[0].needsReceipt, true);
  assert.equal((await upload(4))[0].error.uploadReceiptPending, true);
  assert.equal((await upload(3))[0].error.status, 409);
  assert.equal(timers.size, 0);
  assert.equal(posts.length, 1);
});

function fakePhotoReceiptRoute() {
  const source = fs.readFileSync(require.resolve('../../server/routes/upload.js'), 'utf8');
  const receipts = new Map();
  const writes = [];
  const route = vm.runInNewContext(source.slice(source.indexOf('const uploadRequestBusy ='),
    source.indexOf('async function storePhotoUpload(')) + '\nprocessUpload;', {
    createHash, pool: {}, uuidv4: () => 'fixture-lease',
    validCreationKey: key => typeof key === 'string' && key.length > 0,
    getOrgId: () => 7, resolveWorkspace: async () => ({ enabled: true, unitId: 1 }),
    ensureProjectInScope: async (_pool, projectId) => assert.equal(projectId, 7),
    ensureTimelineSectionInProject: async (_pool, _project, _org, section) => assert.ok(section >= 301 && section <= 318),
    readPhotoMetadata: body => ({ projectId: Number(body.projectId), timelineSectionId: Number(body.timelineSectionId) }),
    normalizeOriginalFilename: name => name, inferImageMime: type => type,
    getPhotographerName: async () => 'fixture', makeResponsePayload: ({ insertedId }) => ({ id: insertedId }),
    uploadDao: {
      claimPhotoUpload: async (_pool, { scopeKey }) => !receipts.has(scopeKey),
      findPhotoUploadReceipt: async (_pool, { scopeKey }) => receipts.get(scopeKey),
      releasePhotoUpload: async () => {},
    },
    storePhotoUpload(req, res, { scopeKey, requestHash }) {
      const section = Number(req.body.timelineSectionId);
      if (req.file.originalname === '54.jpg' && section === 318) {
        return res.status(422).json({ error: 'IMAGE_DECODE_FAILED' });
      }
      const id = writes.length + 1;
      writes.push({ name: req.file.originalname, section });
      receipts.set(scopeKey, { id, photoId: id, requestHash });
      return res.json({ id });
    },
  });
  return { writes, async request({ fields }) {
    const { file, ...body } = fields;
    const req = { body, user: { id: 8 }, file: {
      originalname: file.name, mimetype: file.type, buffer: Buffer.from(await file.arrayBuffer()),
    } };
    const res = { code: 200, status(code) { this.code = code; return this; }, set() {},
      json(payload) { return { status: this.code, responseText: JSON.stringify(payload) }; } };
    return route(req, res);
  } };
}

test('54 photos across 18 sections recover two lost receipts and move only the definite failure', async () => {
  const { ctx, posts, rows } = harness();
  const { request, writes } = fakePhotoReceiptRoute();
  const staging = ctx.useUploadStaging();
  const bytes = new Uint8Array(1024 * 1024);
  const files = Array.from({ length: 54 }, (_, index) => {
    bytes[0] = index;
    return new File([bytes], (index + 1) + '.jpg', { type: 'image/jpeg', lastModified: 1 });
  });
  for (let i = 0; i < 18; i++) await staging.add(files.slice(i * 3, i * 3 + 3), 301 + i);
  const lost = new Map([['52.jpg', 2], ['53.jpg', 2]]);
  ctx.reply = async post => {
    const response = await request(post);
    const name = post.fields.file.name;
    if (lost.get(name) > 0) {
      assert.equal(response.status, 200);
      lost.set(name, lost.get(name) - 1);
      throw timeout();
    }
    return response;
  };
  const submit = () => ctx.uploadFileGroups(ctx.stagedFilesBySection(rows(), true), { projectId: 7 });
  const first = await submit();
  staging.applyResults(first);
  assert.equal(first.filter(row => row.status === 'fulfilled').length, 51);
  assert.equal(writes.length, 53);
  assert.equal(posts.length, 56);
  assert.deepEqual(Array.from(rows(), row => row.previewable), [false, false, true], 'pending receipts release their previews');
  assert.deepEqual(Array.from(rows(), row => Boolean(row.needsReceipt)), [true, true, false]);
  staging.assign(getUploadFileKey(files[51]), 301);
  assert.equal(rows()[0].sectionId, '318');
  await assert.rejects(ctx.uploadPhotos({ file: files[51], projectId: 7, timelineSectionId: '301' }),
    { uploadReceiptPending: true });
  assert.equal(posts.length, 56, 'a changed destination must not write or replay in the background');
  staging.assign(getUploadFileKey(files[53]), 301);

  const retried = await submit();
  staging.applyResults(retried);
  assert.equal(retried.filter(row => row.status === 'fulfilled').length, 3);
  assert.equal(posts.length, 59);
  assert.equal(writes.length, 54);
  assert.equal(new Set(writes.map(write => write.name)).size, 54);
  assert.deepEqual(writes.slice(-3), [
    { name: '52.jpg', section: 318 }, { name: '53.jpg', section: 318 }, { name: '54.jpg', section: 301 },
  ]);
  const keysFor = name => new Set(posts.filter(post => post.fields.file.name === name).map(post => post.id));
  assert.equal(keysFor('52.jpg').size, 1);
  assert.equal(keysFor('53.jpg').size, 1);
  assert.equal(keysFor('54.jpg').size, 2);
  assert.equal(rows().length, 0);
});

test('same name, size and modification time do not merge files with different bytes', async () => {
  const { ctx, rows, posts } = harness();
  const file = newPhoto();
  const different = new File(['other'], file.name, { type: file.type, lastModified: file.lastModified });
  const staging = ctx.useUploadStaging();
  assert.equal(await staging.add([file, different, newPhoto()], 3), 2);
  assert.notEqual(rows()[0].key, rows()[1].key);
  ctx.reply = () => success(posts.length);
  const results = await ctx.uploadFileGroups(ctx.stagedFilesBySection(rows(), true), { projectId: 7 });
  assert.notEqual(posts[0].id, posts[1].id);
  staging.applyResults(results.slice(0, 1));
  assert.equal(rows()[0].file, different);
});

test('picker collision groups share one digest per file with recovery and still verify equal digests by bytes', async t => {
  const { ctx, rows } = harness();
  const staging = ctx.useUploadStaging();
  const scope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const size = 512 * 1024;
  let compared = 0;
  const digest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
  const sizes = [];
  t.mock.method(globalThis.crypto.subtle, 'digest', (algorithm, bytes) => {
    sizes.push(bytes.byteLength);
    return digest(algorithm, bytes);
  });
  class MeasuredFile extends File {
    slice(...range) {
      const slice = super.slice(...range);
      const arrayBuffer = slice.arrayBuffer.bind(slice);
      slice.arrayBuffer = () => { compared += slice.size; return arrayBuffer(); };
      return slice;
    }
  }
  const makeFile = index => new MeasuredFile([new Uint8Array(size - 1), Uint8Array.of(index)], 'same.jpg',
    { type: 'image/jpeg', lastModified: 1 });
  const files = Array.from({ length: 12 }, (_, index) => makeFile(index));
  assert.equal(await staging.add(files, '3'), 12);
  const prefix = JSON.stringify(['same.jpg', size]) + '\n';
  assert.deepEqual(sizes, new Array(12).fill(size + prefix.length));
  assert.equal(compared, 2 * size, 'only the first pair compares directly');
  const hashes = await Promise.all(files.map(scope.fingerprint));
  assert.equal(sizes.length, 12, 'recovery does not read the staged files again');
  assert.equal(hashes[11], createHash('sha256').update(prefix)
    .update(Buffer.alloc(size - 1)).update(Buffer.from([11])).digest('hex'));
  assert.equal(await staging.add([makeFile(11)], '3'), 0);
  assert.equal(sizes.length, 13);
  assert.equal(compared, 4 * size, 'only the matching candidate is compared with the new duplicate');
  assert.deepEqual(Array.from(rows(), row => row.file), files);
});

test('removing a photo during cross-section comparison keeps it out of the pending upload', async () => {
  const { ctx, rows, posts } = harness();
  const staging = ctx.useUploadStaging();
  const original = newPhoto();
  const other = new File(['other'], original.name, { type: original.type, lastModified: original.lastModified });
  await staging.add([original], '21');
  const pending = staging.add([newPhoto(), other], '22');
  assert.ok(staging.isCheckingFiles());
  staging.remove(getUploadFileKey(original));
  await pending;

  ctx.reply = () => success(posts.length);
  await ctx.uploadFileGroups(ctx.stagedFilesBySection(rows(), true), { projectId: 7 });
  assert.deepEqual(await Promise.all(posts.map(async ({ fields }) =>
    [fields.timelineSectionId, await fields.file.text()])), [['22', 'other']]);
});

test('clearing while a collision is being read cannot stage photos into the next batch', async () => {
  const { ctx, rows } = harness();
  const staging = ctx.useUploadStaging();
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const makeFile = () => new File([new Uint8Array(512 * 1024)], 'same.jpg', { lastModified:1 });
  const first = makeFile(), delayed = makeFile();
  let reads = 0;
  const slice = delayed.slice.bind(delayed);
  delayed.slice = (...range) => {
    const chunk = slice(...range);
    const read = chunk.arrayBuffer.bind(chunk);
    chunk.arrayBuffer = async () => { reads++; started.resolve(); await resume.promise; return read(); };
    return chunk;
  };
  await staging.add([first], '3');
  const pending = staging.add([delayed], '3');
  await started.promise;
  staging.clear();
  const next = newPhoto();
  await staging.add([next], '4');
  resume.resolve();
  assert.equal(await pending, 0);
  assert.equal(reads, 1, 'clearing stops further chunk reads');
  assert.equal(rows()[0].file, next);
  assert.equal(rows()[0].sectionId, '4');
});

test('cancelling a pending comparison skips the returned bytes', async () => {
  const release = Promise.withResolvers();
  let active = true, inspected = 0;
  const file = () => ({ size: 1, slice: () => ({ arrayBuffer: () => release.promise }) });
  const pending = isDuplicateStagedFile(file(), [file()], () => active);
  active = false;
  release.resolve({ get byteLength() { inspected++; return 0; } });
  assert.equal(await pending, false);
  assert.equal(inspected, 0);
});

test('without Web Crypto, staged files still compare complete bytes', async t => {
  t.mock.getter(globalThis.crypto, 'subtle', () => undefined);
  const { ctx, rows } = harness();
  const staging = ctx.useUploadStaging();
  const tail = value => new File([new Uint8Array(512 * 1024), Uint8Array.of(value)], 'same.jpg',
    { type:'image/jpeg', lastModified:1 });
  const originals = [tail(1), tail(2), tail(3)];
  assert.equal(await staging.add([...originals, tail(1)], '3'), 3);
  assert.deepEqual(Array.from(rows(), row => row.file), originals);
});

test('even equal fingerprints require every byte to match', async t => {
  t.mock.method(globalThis.crypto.subtle, 'digest', async () => new Uint8Array(32).buffer);
  const file = value => new File([new Uint8Array(256 * 1024), Uint8Array.of(value)], 'same.jpg');
  const candidates = [file(1), file(2)];
  assert.equal(await isDuplicateStagedFile(file(3), candidates, () => true), false);
  assert.equal(await isDuplicateStagedFile(file(2), candidates, () => true), true);
});

test('pairs, video groups and large photos reject early differences without starting a digest', async t => {
  const digest = t.mock.method(globalThis.crypto.subtle, 'digest', () => assert.fail('unexpected digest'));
  const size = 3 * 256 * 1024;
  let reads = [];
  function candidate(name, index, fileSize = size) {
    return { name, type: '', size: fileSize, slice(start, end) {
      reads.push([start, end]);
      const bytes = new Uint8Array(end - start);
      if (start === fileSize - 256 * 1024) bytes[0] = index;
      return new Blob([bytes]);
    } };
  }
  assert.equal(await isDuplicateStagedFile(candidate('pair.jpg', 1), [candidate('pair.jpg', 0)], () => true), false);
  assert.deepEqual(reads.map(([start]) => start), [0, 0, 2 * 256 * 1024, 2 * 256 * 1024]);
  for (const [name, fileSize] of [['video.mov', size], ['large.jpg', 300 * 1024 * 1024]]) {
    reads = [];
    assert.equal(await isDuplicateStagedFile(candidate(name, 2, fileSize),
      [candidate(name, 0, fileSize), candidate(name, 1, fileSize)], () => true), false);
    assert.equal(reads.length, 8);
  }
  assert.equal(digest.mock.callCount(), 0);
});

test('a queued staging digest can be skipped, or kept when recovery joins it', async t => {
  const scope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const entered = Promise.withResolvers(), unblock = Promise.withResolvers();
  const digest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
  const calls = t.mock.method(globalThis.crypto.subtle, 'digest', async (algorithm, bytes) => {
    entered.resolve();
    await unblock.promise;
    return digest(algorithm, bytes);
  });
  const blocker = scope.fingerprint(newPhoto());
  try {
    await entered.promise;
    let active = true;
    const skipped = newPhoto(), kept = newPhoto();
    const cancelled = recovery.photoRecoveryFingerprint(skipped, () => active);
    const staging = recovery.photoRecoveryFingerprint(kept, () => active);
    active = false;
    const dedicatedRecovery = scope.fingerprint(kept);
    unblock.resolve();
    assert.equal(await cancelled, '');
    assert.match(await dedicatedRecovery, /^[\da-f]{64}$/);
    assert.equal(await staging, await dedicatedRecovery);
    assert.equal(calls.mock.callCount(), 2);
  } finally {
    unblock.resolve();
    await blocker;
  }
});

test('a confirmed decode rejection unlocks a pending file, while a permission rejection does not', async () => {
  const { ctx, posts, rows } = harness();
  const file = newPhoto();
  const staging = ctx.useUploadStaging();
  await staging.add([file], '3');
  const retry = async () => {
    const results = await ctx.uploadFileGroups(ctx.stagedFilesBySection(rows(), true), { projectId: 7 });
    staging.applyResults(results);
  };
  ctx.reply = () => { throw timeout(); };
  await retry();
  assert.equal(rows()[0].needsReceipt, true);
  ctx.reply = () => ({ status: 403, responseText: '{"error":"FORBIDDEN"}' });
  await retry();
  assert.equal(rows()[0].needsReceipt, true);
  ctx.reply = () => ({ status: 422, responseText: '{"error":"IMAGE_DECODE_FAILED"}' });
  await retry();
  assert.equal(rows()[0].needsReceipt, false);
  assert.equal(posts[3].id, posts[0].id);
  staging.assign(getUploadFileKey(file), '4');
  ctx.reply = () => success(80);
  await retry();
  assert.equal(rows().length, 0);
  assert.equal(posts[4].fields.timelineSectionId, '4');
  assert.notEqual(posts[4].id, posts[0].id);
});

function tempSessionStorage(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const values = new Map();
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() {
    return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value),
      removeItem: key => values.delete(key) };
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else delete globalThis.sessionStorage;
  });
  return values;
}

test('ordinary upload journals a scoped key, hashes alongside sending, and clears the receipt on replay', async t => {
  const values = tempSessionStorage(t);
  const scope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const { ctx, posts } = harness();
  const file = newPhoto();
  ctx.reply = post => {
    const [entry] = scope.read();
    assert.equal(entry.id, post.id);
    assert.equal(entry.section, '3');
    assert.doesNotMatch([...values.values()][0], /sample\.jpg|Bearer|token|fixture|"file"/i);
    throw timeout();
  };
  await assert.rejects(ctx.uploadPhotos({ file, projectId: 7, timelineSectionId: '3' }, { recoveryScope: scope }),
    { uploadReceiptPending: true });
  await scope.fingerprint(file);
  const records = scope.read();
  assert.equal(records.length, 1);
  const newContext = harness();
  const selected = newPhoto();
  const wrong = new File(['other'], selected.name, { type: selected.type, lastModified: selected.lastModified });
  assert.deepEqual((await recovery.matchPhotoUploadFiles([wrong, selected, newPhoto()], records)).map(item => item.file), [selected]);
  for (const other of [[8, 2, 1, 7], [7, 3, 1, 7], [7, 2, 2, 7], [7, 2, 1, 8]]) {
    assert.deepEqual(recovery.photoUploadRecoveryScope(...other, 'fixture').read(), []);
  }
  newContext.allowDirect();
  const again = { file: selected, projectId: 7, timelineSectionId: '3' };
  const options = { recoveryScope: scope, recoveryRecord: records[0] };
  await assert.rejects(newContext.ctx.uploadPhotos({ ...again, timelineSectionId: '4' }, options), { uploadReceiptPending: true });
  await assert.rejects(newContext.ctx.uploadPhotos({ ...again, title: 'changed' }, options), { uploadReceiptPending: true });
  assert.equal(newContext.posts.length, 0);
  assert.deepEqual(newContext.direct, []);
  newContext.ctx.reply = () => success(77);
  assert.equal((await newContext.ctx.uploadPhotos(again, options)).id, 77);
  assert.equal(newContext.posts[0].id, posts[0].id);
  assert.equal(values.size, 0);
});

test('storage denial preserves normal upload; large ordinary photos get manual review only', async t => {
  const scope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const values = tempSessionStorage(t);
  const { ctx, posts, direct, allowDirect } = harness();
  const options = { recoveryScope: scope };
  ctx.reply = () => {
    assert.equal(values.size, 0);
    return success(19);
  };
  await ctx.uploadPhotos({ file: new File(['v'], 'video.mp4', { type: 'video/mp4' }), projectId: 7 }, options);
  const large = Object.assign(new File(['a'], 'large.jpg', { type: 'image/jpeg' }), {
    slice() { assert.fail('large files must not be sampled'); },
  });
  Object.defineProperty(large, 'size', { value: 31 * 1024 * 1024 });
  ctx.reply = () => {
    const [record] = scope.read();
    assert.ok(record);
    assert.equal(record.fingerprint, null);
    assert.equal(recovery.canReplayPhotoUpload(record), false);
    return success(19);
  };
  await ctx.uploadPhotos({ file: large, projectId: 7 }, options);
  assert.equal(values.size, 0);
  ctx.reply = () => success(19);
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() { throw new Error('denied'); } });
  await ctx.uploadPhotos({ file: newPhoto(), projectId: 7 }, options);
  assert.equal(posts.length, 3);
  assert.equal(scope.read(), null);
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  } });
  allowDirect();
  await ctx.uploadPhotos({ file: newPhoto(), projectId: 7 }, options);
  assert.equal(direct.length, 1);
  assert.equal(posts.length, 3);
  assert.equal(values.size, 0);
});

test('discard and expiration isolate recovery records and expired uploads still require review', async t => {
  const values = tempSessionStorage(t);
  const original = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const otherAlbum = recovery.photoUploadRecoveryScope(7, 2, 1, 8, 'fixture');
  const file = newPhoto();
  const fingerprint = await original.fingerprint(file);
  const id = createClientRequestId(), otherId = createClientRequestId();
  assert.ok(original.remember(id, fingerprint, '3'));
  assert.ok(otherAlbum.remember(otherId, fingerprint, ''));
  assert.ok(await original.discard(new Set([id])));
  assert.deepEqual(original.read(), []);
  assert.equal(otherAlbum.read()[0].id, otherId);
  const [[key, saved]] = values;
  values.set(key, JSON.stringify(JSON.parse(saved).map(record => ({ ...record, expires: Date.now() - 1 }))));
  assert.deepEqual(otherAlbum.read(), [{ id: otherId, manualOnly: true }]);
  assert.throws(() => otherAlbum.assertNewUpload(), /待核对/);
  assert.doesNotMatch([...values.values()][0], new RegExp(fingerprint));
  assert.ok(await otherAlbum.discard(new Set([otherId])));
  assert.deepEqual(otherAlbum.read(), []);
  assert.equal(values.size, 0);
});

for (const changed of ['account credentials', 'workspace', 'organization with identical credentials']) {
  test('batch stops unsent groups after switching ' + changed + ' and preserves the first receipt', async t => {
    tempSessionStorage(t);
    const { ctx, posts, setToken, setWorkspace } = harness();
    const original = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
    const controller = new AbortController();
    const first = newPhoto(), second = newPhoto();
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    ctx.reply = async () => {
      started.resolve();
      await release.promise;
      return success(51);
    };
    const pending = ctx.uploadFileGroups(new Map([['3', [first]], ['4', [second]]]), {
      projectId: 7, recoveryScope: original, uploadScope: ctx.photoUploadScope(controller.signal),
    });
    await started.promise;
    if (changed === 'account credentials') setToken('same-user-new-credential');
    if (changed === 'workspace') setWorkspace('2');
    if (changed.startsWith('organization')) controller.abort();
    release.resolve();
    const [unconfirmed, unsent] = await pending;
    assert.equal(unconfirmed.error.uploadReceiptPending, true);
    assert.equal(unsent.error.code, 'UPLOAD_SCOPE_CHANGED');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].headers.Authorization, 'Bearer fixture');
    assert.equal(posts[0].headers['X-Mamage-Unit-Id'], '1');

    await original.fingerprint(first);
    const [record] = original.read();
    assert.equal(record.id, posts[0].id);
    const back = harness();
    back.ctx.reply = () => success(51);
    await back.ctx.uploadPhotos({ file: newPhoto(), projectId: 7, timelineSectionId: '3' }, {
      recoveryScope: original, recoveryRecord: record,
    });
    assert.equal(back.posts[0].id, posts[0].id);
    assert.deepEqual(original.read(), []);
  });
}

test('only identical full files can recover an unseen key; legacy and unfinished records require manual review', async t => {
  const values = tempSessionStorage(t);
  const scope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const bytes = Buffer.alloc(128 * 1024, 7);
  const altered = Buffer.from(bytes);
  altered[24 * 1024] = 8;
  const file = new File([bytes], 'same.jpg', { type: 'image/jpeg' });
  const neighbor = new File([altered], file.name, { type: file.type });
  const original = harness();
  original.ctx.reply = () => { throw timeout(); };
  const input = { file, projectId: 7, timelineSectionId: '3' };
  await assert.rejects(original.ctx.uploadPhotos(input, { recoveryScope: scope }), { uploadReceiptPending: true });
  await scope.fingerprint(file);
  const [record] = scope.read();
  assert.notEqual(await scope.fingerprint(file), await scope.fingerprint(neighbor));
  const refreshed = harness();
  refreshed.ctx.reply = () => success(90);
  const options = { recoveryScope: scope, recoveryRecord: record };
  assert.deepEqual(await recovery.matchPhotoUploadFiles([neighbor], [record]), []);
  await assert.rejects(refreshed.ctx.uploadPhotos({ ...input, file: neighbor }, options), { uploadRecoveryMismatch: true });
  assert.equal(refreshed.posts.length, 0);

  const [key] = values.keys();
  const legacy = { ...record };
  delete legacy.version;
  values.set(key, JSON.stringify([legacy]));
  assert.deepEqual(await recovery.matchPhotoUploadFiles([file], scope.read()), []);
  await assert.rejects(harness().ctx.uploadPhotos(input, options), { uploadRecoveryMismatch: true });

  values.set(key, JSON.stringify([{ ...record, fingerprint: null }]));
  assert.deepEqual(await recovery.matchPhotoUploadFiles([file], scope.read()), []);
  values.set(key, JSON.stringify([record]));
  await refreshed.ctx.uploadPhotos(input, options);
  assert.equal(refreshed.posts[0].id, original.posts[0].id);
  assert.deepEqual(scope.read(), []);
});

test('without Web Crypto or Worker, normal uploads still work and keep same-page retries', async t => {
  const values = tempSessionStorage(t);
  const found = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const worker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { randomUUID: () => '123e4567-e89b-12d3-a456-426614174000' } });
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: undefined });
  t.after(() => {
    Object.defineProperty(globalThis, 'crypto', found);
    if (worker) Object.defineProperty(globalThis, 'Worker', worker);
    else delete globalThis.Worker;
  });
  const scope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const { ctx, posts } = harness();
  ctx.reply = () => { throw timeout(); };
  const file = newPhoto();
  await assert.rejects(ctx.uploadPhotos({ file, projectId: 7 }, { recoveryScope: scope }), { uploadReceiptPending: true });
  assert.equal(posts.length, 2);
  assert.equal(values.size, 1);
  assert.equal(recovery.canReplayPhotoUpload(scope.read()[0]), false);
  ctx.reply = () => success(77);
  assert.equal((await ctx.uploadPhotos({ file, projectId: 7 }, { recoveryScope: scope })).id, 77);
  assert.equal(posts[0].id, posts[2].id);
  assert.equal(values.size, 0);
});

test('a 54-file selection serializes full-file hashing and bounds each digest input', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const subtle = globalThis.crypto.subtle;
  let active = 0, peak = 0, calls = 0, inputLimit = 0;
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { subtle: {
    async digest(algorithm, input) {
      calls++;
      inputLimit = Math.max(inputLimit, input.byteLength);
      peak = Math.max(peak, ++active);
      try { return await subtle.digest(algorithm, input); }
      finally { active--; }
    },
  } } });
  t.after(() => Object.defineProperty(globalThis, 'crypto', original));
  const scope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const bytes = new Uint8Array(1024 * 1024);
  const files = Array.from({ length: 54 }, (_, i) => new File([bytes], i + '.jpg'));
  const hashes = await Promise.all(files.map(file => scope.fingerprint(file)));
  assert.equal(hashes.every(hash => /^[a-f\d]{64}$/.test(hash)), true);
  assert.equal(peak, 1);
  assert.equal(calls, 54);
  assert.ok(inputLimit >= bytes.length && inputLimit < bytes.length + 100);
});


test('a same-page unclassified receipt can be confirmed without moving the photo or needing storage', async () => {
  const { ctx, posts, rows } = harness();
  const file = newPhoto();
  const staging = ctx.useUploadStaging();
  const uploadScope = ctx.photoUploadScope();
  const options = { projectId: 7, uploadScope };
  ctx.reply = () => { throw timeout(); };
  const [unknown] = await ctx.uploadFileGroups(new Map([['', [file]]]), options);
  await staging.add([file], '', false);
  staging.applyResults([unknown]);
  const [pending] = rows();
  assert.equal(pending.sectionId, '');
  assert.equal(pending.needsReceipt, true);
  assert.equal(pending.recovery.samePage, true);
  assert.equal(rows().some(row => !row.sectionId && !row.recovery), false, 'the album confirm button is enabled');
  staging.assign(pending.key, '4');
  assert.equal(rows()[0].sectionId, '');
  const recoveryRecords = new Map([[file, pending.recovery]]);
  const wrongFile = newPhoto();
  const [wrong] = await ctx.uploadFileGroups(new Map([['', [wrongFile]]]), {
    ...options, recoveryRecords: new Map([[wrongFile, pending.recovery]]),
  });
  assert.equal(wrong.error.uploadReceiptPending, true);
  assert.equal(posts.length, 2);

  ctx.reply = () => success(77);
  const result = await ctx.uploadFileGroups(ctx.stagedFilesBySection(rows(), true), { ...options, recoveryRecords });
  assert.equal(result[0].id, 77);
  assert.equal(posts[2].id, posts[0].id);
  assert.equal(posts[2].fields.timelineSectionId, undefined);
  assert.equal(staging.applyResults(result), 0);
});

function sharedPhotoStorage(t) {
  const restore = name => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete globalThis[name]);
  };
  restore('sessionStorage');
  restore('localStorage');
  const firstTab = new Map(), secondTab = new Map(), local = new Map();
  let tab = firstTab, sessionFull = false, refuseRemoval = false, enumerated = 0;
  const storage = (values, shared = false) => ({
    get length() { return values.size; },
    key(i) {
      if (shared) enumerated++;
      return [...values.keys()][i] ?? null;
    },
    getItem: key => values.get(key) ?? null,
    setItem(key, value) {
      if (!shared && sessionFull) throw Object.assign(new Error('storage quota'), { name: 'QuotaExceededError' });
      values.set(key, value);
    },
    removeItem(key) {
      if (shared && refuseRemoval) throw new Error('storage removal denied');
      values.delete(key);
    },
  });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get: () => storage(tab) });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage(local, true) });
  return { firstTab, secondTab, local, use: value => { tab = value; },
    fillSession: () => { sessionFull = true; }, refuseRemoval: () => { refuseRemoval = true; },
    countScans: () => enumerated };
}

test('tabs share only unresolved markers and can deliberately upload the same file after acknowledgement', async t => {
  const { firstTab, secondTab, local, use } = sharedPhotoStorage(t);
  const first = harness(), second = harness(), scope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const otherScope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const file = newPhoto();
  first.ctx.reply = () => { throw timeout(); };
  await assert.rejects(first.ctx.uploadPhotos({ file, projectId: 7 }, { recoveryScope: scope }), { uploadReceiptPending: true });
  const digest = await scope.fingerprint(file);
  const [own] = scope.read();
  assert.equal(recovery.canReplayPhotoUpload(own), true);
  const shared = JSON.stringify([...local]);
  for (const secret of [own.id, digest, '7:2:1:7', 'fixture', file.name]) assert.ok(!shared.includes(secret));

  use(secondTab);
  const [foreign] = otherScope.read();
  assert.equal(foreign.manualOnly, true);
  assert.equal(recovery.canReplayPhotoUpload(foreign), false);
  assert.equal(foreign.fingerprint, undefined);
  assert.deepEqual(recovery.photoUploadRecoveryScope(8, 2, 1, 7, 'other-user').read(), []);
  assert.deepEqual(recovery.photoUploadRecoveryScope(7, 2, 2, 7, 'fixture').read(), []);
  second.ctx.reply = () => success(29);
  await assert.rejects(second.ctx.uploadPhotos({ file: newPhoto(), projectId: 7 }, { recoveryScope: otherScope }), /待核对/);
  second.allowDirect();
  await assert.rejects(second.ctx.uploadPhotos({ file: newPhoto(), projectId: 7 }, { recoveryScope: otherScope }), /待核对/);
  assert.equal(second.posts.length, 0);
  assert.equal(second.direct.length, 0);

  use(firstTab);
  first.ctx.reply = () => success(29);
  await first.ctx.uploadPhotos({ file, projectId: 7 }, { recoveryScope: scope });
  assert.equal(first.posts.at(-1).id, own.id);
  assert.equal(local.size, 0);

  use(secondTab);
  await otherScope.refresh();
  assert.deepEqual(otherScope.read(), []);
  await second.ctx.uploadPhotos({ file: newPhoto(), projectId: 7 }, { recoveryScope: otherScope });
  assert.equal(second.direct.length, 1, 'confirmed photos may be deliberately selected again');
  const freshOrdinary = harness();
  freshOrdinary.ctx.reply = () => success(30);
  await freshOrdinary.ctx.uploadPhotos({ file: newPhoto(), projectId: 7 }, { recoveryScope: scope });
  assert.notEqual(freshOrdinary.posts[0].id, own.id, 'a deliberate new selection gets a new receipt key');

  use(firstTab);
  const waiting = createClientRequestId();
  assert.equal(scope.remember(waiting, digest, ''), true);
  use(secondTab);
  assert.ok(await otherScope.discard(new Set(otherScope.read().map(record => record.id))));
  use(firstTab);
  assert.deepEqual(scope.read(), [], 'discard from the other tab must not resurrect the local copy');
  assert.equal(local.size, 0);
});


test('session quota preserves the shared marker and same-page acknowledgement clears it', async t => {
  const storage = sharedPhotoStorage(t);
  storage.fillSession();
  const original = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const other = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const first = harness(), second = harness();
  const file = newPhoto();
  const upload = (client, scope, file) => client.ctx.uploadPhotos({ file, projectId: 7 }, { recoveryScope: scope });
  first.ctx.reply = () => { throw timeout(); };
  await assert.rejects(upload(first, original, file), { uploadReceiptPending: true });
  assert.equal(storage.firstTab.size, 0);
  assert.equal(storage.local.size, 1);
  storage.use(storage.secondTab);
  assert.equal(other.read()[0].manualOnly, true);
  await assert.rejects(upload(second, other, newPhoto()), /待核对/);
  assert.equal(second.posts.length, 0);

  storage.use(storage.firstTab);
  first.ctx.reply = () => success(77);
  assert.equal((await upload(first, original, file)).id, 77);
  assert.equal(first.posts.at(-1).id, first.posts[0].id);
  storage.use(storage.secondTab);
  await other.refresh();
  assert.deepEqual(other.read(), []);
});

test('refresh without a local mirror preserves the exact key and section until IndexedDB loads', async t => {
  const storage = sharedPhotoStorage(t);
  const scope = () => recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const original = scope(), before = harness(), after = harness();
  const file = newPhoto();
  const rows = new Map();
  before.ctx.reply = post => {
    rows.set(post.id, 79);
    throw timeout();
  };
  const send = (client, recoveryScope, file, recoveryRecord) => client.ctx.uploadPhotos(
    {file, projectId: 7, timelineSectionId: '3'}, { recoveryScope, recoveryRecord },
  );
  await assert.rejects(send(before, original, file), { uploadReceiptPending: true });
  const id = before.posts[0].id;
  await original.fingerprint(file);
  storage.local.clear();

  const reloaded = scope();
  assert.equal(reloaded.read()[0].id, id);
  assert.equal(reloaded.readReceipt(id).section, '3');
  await reloaded.refresh();
  const [record] = reloaded.read();
  const wrong = new File(['wrong'], file.name, {type: file.type, lastModified: file.lastModified});
  after.ctx.reply = post => success(rows.get(post.id) || rows.set(post.id, 80).get(post.id));
  await assert.rejects(send(after, reloaded, wrong, record), { uploadRecoveryMismatch: true });
  assert.equal(after.posts.length, 0);
  assert.equal((await send(after, reloaded, newPhoto(), record)).id, 79);
  assert.deepEqual(after.posts.map(post => post.id), [id]);
  assert.equal(rows.size, 1);
});

test('retirement is atomic and retried after refresh, then masks a stale mirror even past expiry', async t => {
  const storage = sharedPhotoStorage(t);
  const scope = (workspace = 1) => recovery.photoUploadRecoveryScope(7, 2, workspace, 7, 'fixture');
  const original = scope(), other = scope(), isolated = scope(2);
  const id = createClientRequestId(), otherId = createClientRequestId();
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  await original.reserve(id, '3');
  original.completeFingerprint(id, '1'.repeat(64));
  await isolated.reserve(otherId, '4');
  const staleJournal = [...storage.firstTab];
  storage.use(storage.secondTab);
  await other.refresh();
  assert.equal(other.read()[0].active, true);
  storage.use(storage.firstTab);
  indexedDB.failRetirement = true;
  assert.equal(await original.finish(id), false);
  assert.equal(original.readReceipt(id), undefined, 'known success is never replayed');
  storage.use(storage.secondTab);
  await other.refresh();
  assert.equal(other.read()[0].active, true, 'an aborted transaction retains the existing lease');

  indexedDB.failRetirement = false;
  storage.refuseRemoval();
  storage.use(storage.firstTab);
  const reloaded = scope();
  assert.equal(reloaded.readReceipt(id), undefined);
  await reloaded.refresh();
  assert.deepEqual(reloaded.read(), []);
  assert.equal(isolated.read()[0].id, otherId);
  assert.equal(storage.local.size, 2, 'both local mirrors remain in storage');

  // Simulate an independently opened tab holding a stale copy of the session.
  storage.use(storage.secondTab);
  for (const [key, value] of staleJournal) storage.secondTab.set(key, value);
  await assert.rejects(other.resume(id), { uploadRecoveryMismatch: true });
  assert.deepEqual(other.read(), []);
  clock.mock.mockImplementation(() => now + 3 * 60 * 60 * 1000);
  await other.refresh();
  assert.deepEqual(other.read(), []);
  await other.reserve(createClientRequestId(), '3');
  const elsewhere = scope(2);
  await elsewhere.refresh();
  assert.equal(elsewhere.read().length, 1);
  assert.equal(recovery.canReplayPhotoUpload(elsewhere.read()[0]), false);
});

test('scoped writes and receipt acknowledgement do not enumerate unrelated storage keys', async t => {
  const storage = sharedPhotoStorage(t);
  const scope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  for (let i = 0; i < 2000; i++) storage.local.set('unrelated:' + i, '1');
  for (let i = 0; i < 54; i++) {
    const id = createClientRequestId();
    scope.remember(id, '1'.repeat(64), '');
    assert.equal(scope.readReceipt(id).id, id);
    await scope.finish(id);
  }
  assert.equal(storage.local.size, 2000);
  assert.equal(storage.countScans(), 0);
  scope.assertNewUpload();
  assert.equal(storage.countScans(), 2000, 'fresh uploads inspect the origin only once');
});

test('selected discard leaves other in-flight markers intact, including when the notice is stale', async t => {
  const storage = sharedPhotoStorage(t);
  const first = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const second = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  first.remember(createClientRequestId(), null, '');
  storage.use(storage.secondTab);
  const olderSelection = new Set(second.read().map(record => record.id));
  storage.use(storage.firstTab);
  const {ctx} = harness(), file = newPhoto();
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  ctx.reply = async () => { started.resolve(); await release.promise; return success(88); };
  const uploading = ctx.uploadPhotos({file, projectId: 7}, {recoveryScope: first});
  await started.promise;
  storage.use(storage.secondTab);
  let notices = second.read();
  assert.equal(notices.length, 2);
  assert.equal(notices.filter(record => record.active).length, 1);
  assert.equal(await second.discard(new Set(notices.map(record => record.id))), false);
  assert.ok(await second.discard(olderSelection));
  notices = second.read();
  assert.equal(notices.length, 1);
  assert.equal(notices[0].active, true);
  assert.throws(() => second.assertNewUpload(), /待核对/);

  storage.use(storage.firstTab);
  release.resolve();
  assert.equal((await uploading).id, 88);
  storage.use(storage.secondTab);
  await second.refresh();
  assert.deepEqual(second.read(), []);
});


test('a timed-out request cannot be discarded from another tab until its in-flight lease expires', async t => {
  const storage = sharedPhotoStorage(t);
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  const first = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const second = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const {ctx} = harness();
  ctx.reply = () => { throw timeout(); };
  await assert.rejects(ctx.uploadPhotos({file: newPhoto(), projectId: 7}, {recoveryScope: first}), { uploadReceiptPending: true });

  storage.use(storage.secondTab);
  const [record] = second.read();
  assert.equal(record.active, true);
  assert.equal(await second.discard(new Set([record.id])), false);
  clock.mock.mockImplementation(() => record.activeUntil + 1);
  assert.equal(second.read()[0].active, undefined);
  assert.ok(await second.discard(new Set([record.id])));
  assert.deepEqual(second.read(), []);
});

test('a definite 429 does not let a staged retry bypass another tab’s pending receipt', async t => {
  const storage = sharedPhotoStorage(t);
  const firstScope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const secondScope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const stagedTab = harness(), otherTab = harness();
  const staged = newPhoto(), other = newPhoto();
  const fields = { projectId: 7, timelineSectionId: '3' };
  stagedTab.ctx.reply = () => ({ status: 429, responseText: '{"error":"RATE_LIMITED"}' });
  const sendStaged = file => stagedTab.ctx.uploadPhotos({ ...fields, file }, { recoveryScope: firstScope });
  await assert.rejects(sendStaged(staged), { status: 429 });
  assert.equal(firstScope.read().length, 0);
  assert.equal(stagedTab.posts.length, 1);

  storage.use(storage.secondTab);
  otherTab.ctx.reply = () => { throw timeout(); };
  const sendOther = () => otherTab.ctx.uploadPhotos({ ...fields, file: other }, { recoveryScope: secondScope });
  await assert.rejects(sendOther(), { uploadReceiptPending: true });

  storage.use(storage.firstTab);
  stagedTab.ctx.reply = () => success(89);
  await assert.rejects(sendStaged(newPhoto()), /待核对/);
  await assert.rejects(sendStaged(staged), /待核对/);
  assert.equal(stagedTab.posts.length, 1);

  storage.use(storage.secondTab);
  otherTab.ctx.reply = () => success(77);
  await sendOther();
  storage.use(storage.firstTab);
  assert.equal((await sendStaged(staged)).id, 89);
  assert.equal(stagedTab.posts.length, 2);
  assert.notEqual(stagedTab.posts[1].id, stagedTab.posts[0].id);
});

test('54 files keep 54 records across concurrent tabs with no Web Locks or localStorage', async t => {
  const contexts = new AsyncLocalStorage();
  const session = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const local = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() {
    const values = contexts.getStore();
    return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value),
      removeItem: key => values.delete(key) };
  } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('blocked'); } });
  t.after(() => {
    if (session) Object.defineProperty(globalThis, 'sessionStorage', session); else delete globalThis.sessionStorage;
    if (local) Object.defineProperty(globalThis, 'localStorage', local); else delete globalThis.localStorage;
  });

  const firstTab = new Map(), secondTab = new Map();
  const first = harness(), second = harness(), store = fakePhotoReceiptRoute();
  const scope = () => recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const a = scope(), b = scope();
  const input = i => ({ file: new File(['photo-' + i], 'photo-' + i + '.jpg', { type: 'image/jpeg' }),
    projectId: 7, timelineSectionId: '301' });
  const uploadA = photo => contexts.run(firstTab, () => first.ctx.uploadPhotos(photo, { recoveryScope: a }));
  const uploadB = photo => contexts.run(secondTab, () => second.ctx.uploadPhotos(photo, { recoveryScope: b }));
  first.ctx.reply = store.request;
  second.ctx.reply = store.request;
  for (let i = 1; i <= 53; i++) await uploadA(input(i));
  first.ctx.reply = async post => { await store.request(post); throw timeout(); };
  const last = input(54);
  await Promise.all([
    assert.rejects(uploadA(last), { uploadReceiptPending: true }),
    assert.rejects(uploadB(input(54)), /待核对/),
  ]);
  assert.equal(second.posts.length, 0);
  assert.equal(store.writes.length, 54);
  assert.equal(first.posts.length, 55);
  assert.equal(contexts.run(secondTab, () => b.read()[0].manualOnly), true);
  first.ctx.reply = store.request;
  await uploadA(last);
  assert.equal(first.posts.at(-1).id, first.posts.at(-2).id);
  assert.equal(store.writes.length, 54);
  assert.equal(first.posts.length, 56);
  await contexts.run(secondTab, () => b.refresh());
  assert.deepEqual(contexts.run(secondTab, () => b.read()), []);
});

test('unavailable IndexedDB blocks fresh ordinary and direct submissions before transferring files', async () => {
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, get() { throw Error('blocked'); } });
  const { ctx, posts, direct, allowDirect } = harness();
  const scope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const submit = () => ctx.uploadPhotos({ file: newPhoto(), projectId: 7 }, { recoveryScope: scope });
  await assert.rejects(submit(), { code: 'PHOTO_UPLOAD_COORDINATION_UNAVAILABLE' });
  allowDirect();
  await assert.rejects(submit(), { code: 'PHOTO_UPLOAD_COORDINATION_UNAVAILABLE' });
  assert.deepEqual(posts, []);
  assert.deepEqual(direct, []);
});

test('an already admitted upload can still recover its original key if IndexedDB becomes unavailable', async t => {
  tempSessionStorage(t);
  const { ctx, posts } = harness();
  const recoveryScope = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const input = { file: newPhoto(), projectId: 7 };
  ctx.reply = () => { throw timeout(); };
  await assert.rejects(ctx.uploadPhotos(input, { recoveryScope }), { uploadReceiptPending: true });
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, get() { throw Error('blocked'); } });
  ctx.reply = () => success(32);
  assert.equal((await ctx.uploadPhotos(input, { recoveryScope })).id, 32);
  assert.equal(new Set(posts.map(post => post.id)).size, 1);
});

test('resuming a timed-out key renews admission before another tab can discard it', async t => {
  const storage = sharedPhotoStorage(t);
  const a = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const b = recovery.photoUploadRecoveryScope(7, 2, 1, 7, 'fixture');
  const client = harness(), input = { file: newPhoto(), projectId: 7 };
  client.ctx.reply = () => { throw timeout(); };
  await assert.rejects(client.ctx.uploadPhotos(input, { recoveryScope: a }), { uploadReceiptPending: true });
  const originalNow = Date.now, advanced = Date.now() + 5 * 60 * 1000 + 1;
  Date.now = () => advanced;
  t.after(() => { Date.now = originalNow; });
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  client.ctx.reply = async () => { entered.resolve(); await finish.promise; return success(100); };
  const resumed = client.ctx.uploadPhotos(input, { recoveryScope: a });
  await entered.promise;
  storage.use(storage.secondTab);
  await b.refresh();
  const [notice] = b.read();
  assert.equal(notice.active, true);
  assert.equal(await b.discard(new Set([notice.id])), false);
  storage.use(storage.firstTab);
  finish.resolve();
  assert.equal((await resumed).id, 100);
});
