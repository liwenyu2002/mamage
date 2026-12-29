const assert = require('node:assert/strict');
const { test } = require('node:test');
const { cleanupExpiredVideoUploads } = require('../lib/direct_video_cleanup');

function fixture(overrides = {}) {
  const session = {
    id: 'clip', originalKey: 'clip.mp4', relPath: '/clip.mp4', storageUploadId: 'mpu',
    status: 'cancelled', expiresAt: Date.now() + 3 * 60 * 60 * 1000, ...overrides,
  };
  const sessions = new Map([[session.id, session]]);
  sessions.withLock = async (_id, run) => run();
  const aborted = [];
  const storage = {
    async abortMultipartUpload(key, uploadId) {
      aborted.push([key, uploadId]);
      return true;
    },
  };
  const db = { query: async () => [[]] };
  const sweep = () => cleanupExpiredVideoUploads({ sessions, storage, db });
  return { session, sessions, storage, db, aborted, sweep };
}

test('cancellation during a proxy PUT reclaims multipart on the first sweep after lease release', async () => {
  const { session, sessions, aborted, sweep } = fixture({ partLeases: { part: Date.now() + 60000 } });
  await sweep();
  assert.equal(sessions.size, 1);
  assert.deepEqual(aborted, []);
  delete session.partLeases.part;
  await sweep();
  await sweep();
  assert.deepEqual(aborted, [['clip.mp4', 'mpu']]);
  assert.equal(sessions.size, 0);
});

test('a crashed PUT with a stale lease retries an unconfirmed abort before session expiry', async () => {
  const { sessions, storage, aborted, sweep } = fixture({ partLeases: { part: Date.now() - 1 } });
  const abort = storage.abortMultipartUpload;
  storage.abortMultipartUpload = async () => false;
  await assert.rejects(sweep(), /下轮重试/);
  assert.equal(sessions.size, 1);
  storage.abortMultipartUpload = abort;
  await sweep();
  assert.deepEqual(aborted, [['clip.mp4', 'mpu']]);
  assert.equal(sessions.size, 0);
});

test('early cleanup preserves live uploads, signed POST cancellation tracking and committed objects', async () => {
  for (const overrides of [{ status: 'uploading' }, { storageUploadId: null }]) {
    const { sessions, aborted, sweep } = fixture(overrides);
    await sweep();
    assert.equal(sessions.size, 1);
    assert.deepEqual(aborted, []);
  }
  const { sessions, db, aborted, sweep } = fixture();
  db.query = async () => [[{ id: 42 }]];
  await sweep();
  assert.deepEqual(aborted, []);
  assert.equal(sessions.size, 0);
});

test('the locked session supersedes a stale cancellation snapshot and still expires normally', async () => {
  const { session, sessions, aborted, sweep } = fixture();
  const current = { ...session, status: 'uploading' };
  sessions.withLock = async (id, run) => {
    sessions.set(id, current);
    return run();
  };
  await sweep();
  assert.deepEqual(aborted, []);
  assert.equal(sessions.size, 1);
  current.expiresAt = Date.now() - 1;
  await sweep();
  assert.deepEqual(aborted, [['clip.mp4', 'mpu']]);
  assert.equal(sessions.size, 0);
});
