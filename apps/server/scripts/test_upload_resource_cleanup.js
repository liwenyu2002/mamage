const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const uploadSource = fs.readFileSync(require.resolve('../routes/upload'), 'utf8');
const quiet = { log() {}, warn() {}, error() {} };
async function testLateUploadCleanup() {
  const objects = new Set(), deleted = [];
  let finishOriginal;
  const context = {
    console: quiet, Promise,
    req: { file: { buffer: Buffer.from('original') } },
    res: { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } },
    timings: {}, nowMs: Date.now, originalKey: 'original.jpg', thumbKey: 'thumb.jpg',
    mimeType: 'image/jpeg', UPLOAD_CACHE_CONTROL: '', uploadedKeys: [],
    cosStorage: {
      uploadBuffer: key => new Promise(resolve => {
        finishOriginal = () => { objects.add(key); resolve({}); };
      }),
      deleteObjects: async keys => { deleted.push(...keys); keys.forEach(key => objects.delete(key)); },
    },
    createThumbBuffer: async () => { throw new Error('thumbnail failed'); },
  };
  vm.createContext(context);
  const start = uploadSource.indexOf('    let thumbBuffer = null;');
  const end = uploadSource.indexOf('    let insertedId;', start);
  vm.runInContext(`async function run() { ${uploadSource.slice(start, end)} }`, context);
  const result = context.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(deleted.length, 0, 'cleanup must wait for the late original upload');
  finishOriginal();
  await result;
  assert.equal(context.res.statusCode, 502);
  assert.deepEqual(deleted, ['original.jpg']);
  assert.equal(objects.size, 0, 'late successful upload must not become an orphan');
}

async function testDeletedVideoCleanup() {
  const jobs = [], objects = new Set(), deleted = [], removedTemps = [];
  let previewCalls = 0;
  const context = {
    console: quiet, path, VIDEO_PREVIEW_ENABLED: true, VIDEO_PLAYBACK_ENABLED: true,
    VIDEO_UPLOAD_TMP_DIR: '/isolated-test', VIDEO_TMP_MIN_FREE_BYTES: 1, UPLOAD_CACHE_CONTROL: '',
    uuidv4: () => 'test', playbackJobsWaiting: jobs, backgroundStopping: false, drainPlaybackQueue() {}, distributed: () => false,
    tmpDirFreeBytes: async () => 100000,
    fs: { createWriteStream: () => ({}) }, pipeline: async () => {},
    prepareVideoForStreaming: async () => ({ fastStarted: true, filePath: '/isolated-test/fast.mp4', cleanupPath: '/isolated-test/fast.mp4', size: 10 }),
    createVideoPosterForPreview: async () => { previewCalls++; },
    enableVideoSemanticAnalysis: async () => { throw new Error('deleted video must not be analyzed'); },
    unlinkFileQuiet: file => removedTemps.push(file),
    pool: { query: async () => [[]] },
    uploadDao: require('../lib/queries/upload'),
    cosStorage: {
      headObject: async () => ({ ContentLength: 10 }), getObject: async () => ({ Body: {} }),
      uploadFile: async key => { objects.add(key); },
      deleteObjects: async keys => { deleted.push(...keys); keys.forEach(key => objects.delete(key)); },
    },
  };
  vm.createContext(context);
  vm.runInContext(uploadSource.slice(uploadSource.indexOf('function enqueueDirectVideoPostProcess('), uploadSource.indexOf('function parseProjectId(')), context);
  context.enqueueDirectVideoPostProcess({ insertedId: 1, sourceKey: 'video.mp4', mimeType: 'video/mp4', thumbKey: 'thumb.jpg', thumbRel: '/thumb.jpg' });
  await jobs[0]();
  assert.deepEqual(deleted, ['video.mp4']);
  assert.equal(objects.size, 0, 'faststart must not recreate a deleted original');
  assert.equal(previewCalls, 0);
  assert.equal(removedTemps.length, 2);
  context.tmpDirFreeBytes = async () => 25;
  context.enableVideoSemanticAnalysis = async () => {};
  context.cosStorage.getObject = async () => { throw Error('must not download a video when working space is insufficient'); };
  await assert.rejects(context.enqueueDirectVideoPostProcess({ insertedId: 2, sourceKey: 'too-large.mp4' }, true),
    /INSUFFICIENT_STORAGE_FOR_VIDEO_PROCESSING/);
  assert.equal(deleted.length, 1, 'capacity rejection cannot delete the uploaded original');
  context.backgroundStopping = true;
  assert.equal(context.enqueueDirectVideoPostProcess({ insertedId: 2, sourceKey: 'second.mp4' }), false);
  assert.equal(jobs.length, 1, 'shutdown must not accept another video processing task');
}

async function testExpiredVideoCleanup() {
  const { createSharedStore } = require('../lib/shared_runtime_state');
  const sessions = createSharedStore('video-upload-test', { enabled: false });
  const registered = new Set(['/saved', '/saved-parts']), objects = new Set();
  const multipart = new Set(['saved-parts', 'abandoned-parts']), queried = [];
  let failDelete = true, failLookup = true;
  for (const [key, props] of [
    ['saved', {}], ['saved-parts', { storageUploadId: 'saved-id' }],
    ['pending-db', {}], ['retry-storage', {}], ['abandoned', {}],
    ['abandoned-parts', { storageUploadId: 'unused-id' }],
    ['finished-parts', { storageUploadId: 'finished-id' }],
    ['done', { status: 'done' }], ['active', { expiresAt: Date.now() + 60000 }],
  ]) {
    if (key !== 'abandoned-parts') objects.add(key);
    await sessions.set(key, { id: key, status: 'uploading', originalKey: key, relPath: '/' + key, expiresAt: 1, ...props });
  }
  const context = {
    sessions,
    db: { async query(sql, [url]) {
      assert.equal(sql, 'SELECT id FROM photos WHERE url = ? LIMIT 1');
      queried.push(url);
      if (url === '/pending-db' && failLookup) throw Error('database temporarily unavailable');
      return [registered.has(url) ? [{ id: 42 }] : []];
    } },
    storage: {
      async deleteObjects([key]) {
        if (key === 'retry-storage' && failDelete) return { deleted: [], errors: [{ Key: key }], skipped: [] };
        objects.delete(key); return { deleted: [key], errors: [], skipped: [] };
      },
      async abortMultipartUpload(key) {
        if (!multipart.delete(key)) throw Object.assign(Error('upload already completed'), { name: 'NoSuchUpload' });
        return {};
      },
    },
  };
  const { cleanupExpiredVideoUploads } = require('../lib/direct_video_cleanup');
  await assert.rejects(cleanupExpiredVideoUploads(context), /2 个过期视频任务/);
  assert.ok(objects.has('saved'), 'loss of a completion receipt cannot delete a registered video');
  assert.deepEqual([...objects].sort(), ['active','done','pending-db','retry-storage','saved','saved-parts']);
  assert.deepEqual([...multipart], ['saved-parts']);
  assert.deepEqual((await sessions.entries()).map(([id]) => id).sort(), ['active','pending-db','retry-storage']);
  assert.ok(!queried.includes('/done') && !queried.includes('/active'));
  failDelete = failLookup = false;
  await cleanupExpiredVideoUploads(context);
  assert.deepEqual((await sessions.entries()).map(([id]) => id), ['active']);
  assert.deepEqual([...objects].sort(), ['active','done','saved','saved-parts']);
}

(async () => {
  await testLateUploadCleanup();
  await testDeletedVideoCleanup();
  await testExpiredVideoCleanup();
  console.log('PASS: late upload, faststart and expired direct video cleanup');
})().catch(error => { console.error(error); process.exitCode = 1; });
