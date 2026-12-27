const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const dao = require('../lib/queries/upload');
const { validCreationKey } = require('../lib/queries/editor_creation');
const { attachVideoProcessingState } = require('../lib/video_processing_state');

const source = fs.readFileSync(require.resolve('../routes/upload'), 'utf8');
function section(start, end) {
  const offset = source.indexOf(start);
  assert.ok(offset >= 0);
  return source.slice(offset, source.indexOf(end, offset + 1));
}
function response() {
  return { code: 200, headers: {}, status(code) { this.code = code; return this; },
    set(name, value) { this.headers[name] = value; }, json(body) { this.body = body; return this; } };
}
class WorkspaceAccessError extends Error {
  constructor(code, status = 404) { super(code); this.code = code; this.status = status; }
}

function fixture() {
  const receipts = new Map(), photos = new Map(), objects = new Set(), writes = [];
  let serial = 0, nextPhotoId = 0, now = 0, permissions = true, disabled = false, put, failCommit;
  const pool = {
    query: (sql, params) => query(sql, params),
    async getConnection() {
      const commits = [];
      return {
        commits, async beginTransaction() {}, async rollback() { commits.length = 0; }, release() {},
        query(sql, params) { return query(sql, params, commits); },
        async commit() {
          if (failCommit === 'rollback') { failCommit = null; throw Error('before commit'); }
          for (const apply of commits.splice(0)) apply();
          if (failCommit === 'lost') { failCommit = null; throw Error('commit reply lost'); }
        },
      };
    },
  };
  async function query(sql, params, commits) {
    if (sql.startsWith('SELECT id, student_no FROM users')) {
      assert.ok(commits, 'the account lock must be part of the photo transaction');
      assert.match(sql, /FOR SHARE$/);
      return [[{ id: params[0], student_no: 'fixture' }]];
    }
    if (sql.startsWith('SELECT disabled FROM iam_user_state')) {
      assert.ok(commits, 'retirement state must be read on the locked connection');
      return [[{ disabled: Number(disabled) }]];
    }
    if (sql.includes('INSERT INTO photo_upload_receipts')) {
      const [key, requestHash] = params;
      if (!receipts.has(key)) receipts.set(key, { requestHash });
      return [{}];
    }
    if (sql.includes('SET lease_token = ?')) {
      const [leaseToken, key, hash] = params, row = receipts.get(key);
      const won = !row.photoId && row.requestHash === hash && (!row.leaseToken || row.until <= now);
      if (won) Object.assign(row, { leaseToken, until: now + 300000 });
      assert.match(sql, /lease_until <= CURRENT_TIMESTAMP/);
      return [{ affectedRows: Number(won) }];
    }
    if (sql.includes('SET photo_id = ?')) {
      const [id, key, leaseToken] = params, row = receipts.get(key);
      const won = row.leaseToken === leaseToken && !row.photoId;
      assert.ok(commits, 'the receipt must use the photo transaction');
      if (won) commits.push(() => Object.assign(row, { photoId: id, leaseToken: null }));
      return [{ affectedRows: Number(won) }];
    }
    if (sql.includes('SET lease_token = NULL')) {
      const [key, leaseToken] = params, row = receipts.get(key);
      if (row.leaseToken === leaseToken && !row.photoId) row.leaseToken = null;
      return [{}];
    }
    if (sql.includes('LEFT JOIN photos p')) {
      const [projectId, orgId, userId, key] = params, row = receipts.get(key);
      const photo = photos.get(row.photoId);
      const scoped = photo?.projectId === projectId && photo.orgId === orgId && photo.photographerId === userId;
      assert.match(sql, /p\.project_id <=> \? AND p\.organization_id <=> \? AND p\.photographer_id = \?/);
      return [[{ ...row, ...(scoped && photo) }]];
    }
    throw Error('Unexpected query ' + sql);
  }
  const context = {
    uploadDao: { ...dao,
      async findProjectUnitId() { return 3; }, async findUploadTimelineSection() { return { id: 8 }; },
      async insertPhotoFull(conn, row) {
        const id = ++nextPhotoId;
        conn.commits.push(() => photos.set(id, { ...row, id, url: row.relPath, thumbUrl: row.thumbRel }));
        return { insertId: id };
      },
      async findLivePhoto(_db, { photoId, url }) {
        const photo = photos.get(photoId);
        return photo?.url === url ? photo : null;
      },
    },
    pool, Buffer, AbortSignal, createHash, validCreationKey, WorkspaceAccessError, path,
    resolveWorkspace: async req => req.scope,
    requireProjectAccess: async () => {
      if (!permissions) throw new WorkspaceAccessError('PROJECT_NOT_FOUND');
      return { unit_id: 3 };
    },
    normalizeOriginalFilename: name => name, getOrgId: req => req.user.organization_id,
    inferImageMime: type => type, uuidv4: () => 'lease-or-key-' + ++serial,
    readPhotoMetadata: ({ projectId = 10, title = '', timelineSectionId = null }) => ({ projectId, title, timelineSectionId, type: 'normal' }),
    maybeTranscodeToJpeg: async () => false, createThumbBuffer: async () => Buffer.from('thumb'),
    getPhotographerName: async () => 'tester', setImmediate() {}, distributed: () => false,
    enqueuePostUploadJobs: async () => {},
    enqueuePublicDownloadDerivative() {}, UPLOAD_TIMING_LOGS: false, UPLOAD_CACHE_CONTROL: '',
    photoMediaFields: (photo, resolve) => ({ url: resolve(photo.url), thumbUrl: resolve(photo.thumbUrl) }),
    buildMediaUrl: value => value, nowMs: Date.now, process: { env: {} }, console: { error() {}, warn() {} },
    cosStorage: {
      isConfigured: () => true, extFromFilenameOrMime: () => '.jpg', imageThumbnailKey: key => key + '.thumb',
      async uploadBuffer(key, _data, { signal }) {
        writes.push(key);
        objects.add(key);
        await put?.(key, signal);
      },
      async deleteObjects(keys) { for (const key of keys) objects.delete(key); },
    },
  };
  vm.createContext(context);
  vm.runInContext([
    section('function buildObjectKeys(', 'async function appendPhotoIdToProject('),
    section('async function createPhotoRecord(', 'async function persistPhotoTasks('),
    section('function isRetryableDbWriteError(', 'async function appendPhotoIdToProjectBestEffort('),
    section('function makeResponsePayload(', 'function handleUploadMiddleware('),
    section('const uploadRequestBusy =', 'async function processVideoUpload('),
  ].join('\n'), context);
  return {
    photos, objects, writes,
    async upload({ requestId = 'capture1', id = 7, unitId = 3, orgId = 2,
      projectId = 10, title = 'title', timelineSectionId = null, bytes = 'original' } = {}) {
      return context.processUpload({ user: { id, organization_id: orgId },
        scope: { enabled: true, unitId },
        file: { buffer: Buffer.from(bytes), originalname: 'camera.jpg', mimetype: 'image/jpeg' },
        body: { clientRequestId: requestId === null ? undefined : requestId, projectId, title, timelineSectionId },
      }, response());
    },
    deny() { permissions = false; }, expire() { now += 300001; },
    disableAccount() { disabled = true; },
    onPut(fn) { put = fn; }, failCommit(mode) { failCommit = mode; },
  };
}

test('retirement during object transfer rolls back keyed and unkeyed photo registration', async () => {
  for (const requestId of ['retired-upload', null]) {
    const f = fixture();
    f.onPut(() => f.disableAccount());
    const result = await f.upload({ requestId });
    assert.equal(result.code, 401);
    assert.equal(result.body.error, 'ACCOUNT_SESSION_REVOKED');
    assert.equal(f.photos.size, 0);
    assert.equal(f.objects.size, 0);
  }
});

test('lost HTTP or DB commit acknowledgement replays the receipt, while a changed request conflicts', async () => {
  const f = fixture();
  f.failCommit('lost');
  const first = await f.upload();
  const retry = await f.upload();
  assert.equal(first.code, 200);
  assert.equal(retry.body.id, first.body.id);
  assert.equal(retry.body.url, first.body.url);
  for (const changed of [{ bytes: 'different' }, { title: 'other' }, { timelineSectionId: 8 }]) {
    const response = await f.upload(changed);
    assert.equal(response.code, 409);
    assert.equal(response.body.error, 'UPLOAD_REQUEST_CHANGED');
  }
  assert.equal(f.writes.length, 2);
  assert.equal(f.photos.size, 1);
});

test('same ID is isolated by user, organization, workspace and project, and remains opt-in', async () => {
  const f = fixture();
  for (const options of [{}, { id: 8 }, { orgId: 4 }, { unitId: 4 }, { projectId: 11 },
    { requestId: null }, { requestId: null }]) assert.equal((await f.upload(options)).code, 200);
  assert.equal((await f.upload({ requestId: ['duplicate', 'field'] })).code, 400);
  assert.equal(f.photos.size, 7);
  assert.equal(f.writes.length, 14);
});

test('an in-flight retry returns busy before storage and can recover the same receipt', async () => {
  const f = fixture(), entered = Promise.withResolvers(), resume = Promise.withResolvers();
  f.onPut(async key => { if (!key.endsWith('.thumb')) { entered.resolve(); await resume.promise; } });
  const first = f.upload();
  await entered.promise;
  const busy = await f.upload();
  assert.equal(busy.code, 409);
  assert.equal(busy.body.error, 'UPLOAD_REQUEST_BUSY');
  assert.equal(busy.headers['Retry-After'], '2');
  resume.resolve();
  const committed = await first;
  assert.equal(committed.code, 200);
  assert.equal((await f.upload()).body.id, committed.body.id);
  assert.equal(f.writes.length, 2);
});

test('failed storage cleans both attempt keys and known failed commit preserves the request binding', async () => {
  const f = fixture();
  f.onPut(async (key, signal) => {
    assert.ok(signal);
    if (key.endsWith('.thumb')) throw Error('lost object-store response');
  });
  assert.equal((await f.upload()).code, 502);
  assert.equal(f.objects.size, 0);
  f.onPut(null);
  f.failCommit('rollback');
  assert.equal((await f.upload()).code, 500);
  assert.equal(f.photos.size, 0);
  assert.equal((await f.upload({ bytes: 'changed' })).code, 409);
  assert.equal((await f.upload()).code, 200);
  assert.equal(f.photos.size, 1);
});

test('a timed-out upload releases its lease and the same ID can retry', async t => {
  const controller = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  const f = fixture(), entered = Promise.withResolvers();
  f.onPut(async (_key, signal) => {
    entered.resolve();
    await new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const first = f.upload();
  await entered.promise;
  controller.abort();
  assert.equal((await first).code, 502);
  assert.equal(f.objects.size, 0);
  assert.equal(timeout.mock.calls[0].arguments[0], 120000);
  timeout.mock.restore();
  f.onPut(null);
  assert.equal((await f.upload()).code, 200);
  assert.equal(f.photos.size, 1);
});

test('expired lease cannot commit or clean the takeover objects', async () => {
  const f = fixture(), entered = Promise.withResolvers(), resume = Promise.withResolvers();
  f.onPut(async key => { if (!key.endsWith('.thumb')) { entered.resolve(); await resume.promise; } });
  const abandoned = f.upload();
  await entered.promise;
  f.expire();
  f.onPut(null);
  const takeover = await f.upload();
  assert.equal(takeover.code, 200);
  resume.resolve();
  assert.equal((await abandoned).code, 409);
  assert.equal(f.photos.size, 1);
  assert.equal(f.objects.size, 2);
  assert.equal((await f.upload()).body.id, takeover.body.id);
});

test('a process crash that never releases its lease can recover the same request after expiry', { timeout: 1000 }, async () => {
  const f = fixture(), staged = Promise.withResolvers();
  let originalAttemptReturned = false;
  f.onPut(async key => {
    if (!key.endsWith('.thumb')) return;
    staged.resolve();
    // Model a worker that disappears after both objects reached storage.
    await new Promise(() => {});
  });
  void f.upload().then(() => { originalAttemptReturned = true; });
  await staged.promise;
  assert.equal(f.photos.size, 0);
  assert.equal(f.objects.size, 2);
  assert.equal((await f.upload()).body.error, 'UPLOAD_REQUEST_BUSY');
  assert.equal(f.writes.length, 2);

  f.expire();
  assert.equal((await f.upload({ bytes: 'different' })).body.error, 'UPLOAD_REQUEST_CHANGED');
  f.onPut(null);
  const takeover = await f.upload();
  assert.equal(takeover.code, 200);
  assert.equal((await f.upload()).body.id, takeover.body.id);
  assert.equal(originalAttemptReturned, false, 'the abandoned attempt did not run its cleanup');
  assert.equal(f.photos.size, 1);
  assert.equal(f.writes.length, 4);
  assert.equal(f.objects.size, 4, 'takeover must not assume unknown staged keys can be reclaimed');
});

test('replays recheck access, deleted photos stay deleted, and a mid-upload revocation rolls back', async () => {
  const f = fixture();
  const first = await f.upload();
  f.photos.delete(first.body.id);
  assert.equal((await f.upload()).code, 410);
  f.deny();
  assert.equal((await f.upload()).code, 404);
  assert.equal(f.writes.length, 2);

  const mid = fixture();
  mid.onPut(() => mid.deny());
  assert.equal((await mid.upload()).code, 404);
  assert.equal(mid.photos.size, 0);
  assert.equal(mid.objects.size, 0);
});

test('video replay reports queued and failed work, and completed preview-only has no processing flag', async () => {
  let task;
  const db = { query: async () => [[...(task ? [{ dedupe_key: '42', status: task }] : [])]] };
  const ctx = vm.createContext({
    pool: db, directVideoPostprocessing: new Set(), playbackJobsWaiting: [],
    distributed: () => true, normalizeOriginalFilename: name => name,
    photoMediaFields: photo => photo, attachVideoProcessingState,
    getDirectVideoSession: async () => ({ id: 's', orgId: 2, userId: 7, status: 'done', relPath: '/video.mp4', metadata: { projectId: 1 } }),
    uploadDao: { findCommittedVideoByUrl: async () => ({ id: 42, thumb_url: '/poster.jpg', playback_url: null, ai_status: 'done' }) },
    ensureProjectInScope: async () => {}, getPhotographerName: async () => null, directVideoUploads: { set: async () => {} },
  });
  vm.runInContext(section('function makeResponsePayload(', 'function handleUploadMiddleware(') +
    section('async function completeDirectVideo(', "router.post('/video/direct/abort'"), ctx);
  for (const [status, expected] of [['queued', 'transcoding'], ['failed', 'failed'], [null, null]]) {
    task = status;
    const replay = await ctx.completeDirectVideo({}, response());
    assert.equal(replay.body.processingStatus, expected);
    assert.equal(replay.body.aiStatus, 'done');
  }
});

function projectIndexFixture({ value, live, oldServer = false }) {
  const { parseProjectPhotoIds, updateProjectPhotoIds } = require('../lib/queries/photos');
  const commands = [];
  const conn = {
    async beginTransaction() { commands.push('begin'); },
    async commit() { commands.push('commit'); },
    async rollback() {},
    release() {},
    async query(sql, params) {
      if (sql.includes('JSON_ARRAY_APPEND')) {
        commands.push('atomic');
        assert.match(sql, /JOIN photos ph ON ph.project_id = p.id AND ph.id = \?/);
        assert.deepEqual(params, [params[0], String(params[0]), params[0], 7]);
        if (oldServer) throw Object.assign(Error('function unavailable'), { errno: 1305 });
        if (!live.has(params[0])) return [{ affectedRows: 0 }];
        let ids;
        try { ids = value === null ? [] : JSON.parse(value); } catch { return [{ affectedRows: 0 }]; }
        if (!Array.isArray(ids) || !ids.every(Number.isSafeInteger)) return [{ affectedRows: 0 }];
        if (!ids.includes(params[0])) value = JSON.stringify([...ids, params[0]]);
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('FOR UPDATE')) {
        commands.push('legacy-read');
        return [live.has(params[0]) ? [{ photo_ids: value }] : []];
      }
      assert.match(sql, /^UPDATE projects SET photo_ids/);
      commands.push('legacy-write');
      value = params[0];
      return [{}];
    },
  };
  const append = vm.runInNewContext(section('async function appendPhotoIdToProject(', 'async function createPhotoRecord(')
    + section('async function appendPhotoIdToProjectBestEffort(', 'function nowMs(')
    + '\nappendPhotoIdToProjectBestEffort;', { pool: { getConnection: async () => conn },
    uploadDao: dao, parseProjectPhotoIds, updateProjectPhotoIds, process: { env: {} }, console });
  return { append, commands, value: () => value };
}

test('54 project index additions use one small parameterized statement each without fetching the array', async t => {
  const original = Array.from({ length: 4000 }, (_, i) => 100001 + i);
  const added = Array.from({ length: 54 }, (_, i) => 104001 + i);
  const fixture = projectIndexFixture({ value: JSON.stringify(original), live: new Set(added) });
  await Promise.all(added.map(id => fixture.append(7, id)));
  assert.deepEqual(JSON.parse(fixture.value()), [...original, ...added]);
  assert.deepEqual(fixture.commands, Array(54).fill('atomic'));
  t.diagnostic('54 statements, 0 explicit index transactions, 0 ID arrays returned');
  await fixture.append(7, added[0]);
  assert.equal(JSON.parse(fixture.value()).length, 4054);
});

test('mixed ID arrays and older MySQL use the locked parser, and moved photos stay out', async () => {
  for (const [value, oldServer] of [['["1","2"]', false], ['1,2', false], ['1,2', true]]) {
    const fixture = projectIndexFixture({ value, live: new Set([3]), oldServer });
    await fixture.append(7, 3);
    await fixture.append(7, 6);
    assert.deepEqual(JSON.parse(fixture.value()), [1, 2, 3]);
    assert.deepEqual(fixture.commands, ['atomic', 'begin', 'legacy-read', 'legacy-write', 'commit',
      'atomic', 'begin', 'legacy-read', 'commit']);
  }
});
