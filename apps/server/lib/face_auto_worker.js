const { envBool } = require('./face_settings');
const { detectAndClusterPhoto } = require('./face_auto_pipeline');
const { coordinator, distributed } = require('./distributed_runtime');
async function runFaceJob(options) {
  let result = await detectAndClusterPhoto(options);
  if (result?.reason === 'photo_media_changed') {
    result = await detectAndClusterPhoto(options);
    if (result?.reason === 'photo_media_changed') throw new Error('Face detection source changed again during retry');
  }
  if (result?.ok && process.env.PHOTO_PERSON_OBSERVATIONS_ENABLED === '1') {
    await require('./search_visual_worker').enqueuePhoto(options.photoId);
  }
  return result;
}
coordinator.register('face', 'face', job => runFaceJob({
  photoId: job.photoId, uploaderId: job.uploaderId || null, force: Boolean(job.force),
}));

const queue = [];
const pendingPhotoIds = new Set();
let running = 0;
let bullQueue = null;
let bullWorker = null;
let bullConnection = null;
let stopping = false;

function getConcurrency() {
  const raw = Number(process.env.FACE_AUTO_WORKER_CONCURRENCY || 1);
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  return Math.min(8, Math.floor(raw));
}

function initBullQueue() {
  if (bullQueue || bullWorker) return true;
  const redisUrl = String(process.env.REDIS_URL || '').trim();
  const shouldUseBull = envBool('FACE_AUTO_USE_BULLMQ', false) || !!redisUrl;
  if (!shouldUseBull || !redisUrl) return false;
  try {
    // Lazy-load so non-redis deployments keep working without extra deps.
    const { Queue, Worker } = require('bullmq');
    const IORedis = require('ioredis');
    const connection = new IORedis(redisUrl, {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });
    bullConnection = connection;
    const queueName = process.env.FACE_AUTO_QUEUE_NAME || 'face-auto-jobs';

    bullQueue = new Queue(queueName, { connection });
    if (envBool('FACE_AUTO_WORKER_ENABLE', true)) {
      bullWorker = new Worker(
        queueName,
        async (job) => {
          const photoId = Number(job && job.data ? job.data.photoId : null);
          if (!Number.isFinite(photoId) || photoId <= 0) return;
          const res = await runFaceJob({
            photoId,
            uploaderId: job && job.data ? (job.data.uploaderId || null) : null,
            force: true,
          });
          console.log('[face_auto_worker][bullmq] done', photoId, res);
          return res;
        },
        { connection, concurrency: getConcurrency() }
      );
      bullWorker.on('failed', (job, err) => {
        console.error('[face_auto_worker][bullmq] failed', job && job.id, err && err.stack ? err.stack : err);
      });
    }
    console.log('[face_auto_worker] bullmq mode enabled');
    return true;
  } catch (err) {
    console.warn('[face_auto_worker] bullmq init failed, fallback to memory queue:', err && err.message ? err.message : err);
    bullQueue = null;
    bullWorker = null;
    bullConnection?.disconnect();
    bullConnection = null;
    return false;
  }
}

function processNext() {
  const concurrency = getConcurrency();
  while (!stopping && running < concurrency && queue.length > 0) {
    const job = queue.shift();
    running += 1;
    Promise.resolve()
      .then(async () => {
        const photoId = Number(job.photoId);
        if (!Number.isFinite(photoId) || photoId <= 0) return;
        const res = await runFaceJob({
          photoId,
          uploaderId: job.uploaderId || null,
          force: true,
        });
        console.log('[face_auto_worker] done', photoId, res);
      })
      .catch((err) => {
        console.error('[face_auto_worker] failed', job && job.photoId, err && err.stack ? err.stack : err);
      })
      .finally(() => {
        running -= 1;
        pendingPhotoIds.delete(String(job.photoId));
        processNext();
      });
  }
}

function enqueueFaceAutoJob(job, { connection } = {}) {
  const photoId = Number(job && job.photoId);
  if (!Number.isFinite(photoId) || photoId <= 0) return false;
  if (distributed()) return coordinator.enqueue('face', photoId, { photoId, uploaderId: job.uploaderId || null },
    { connection, priority: job.priority === 'low' ? 10 : 0 });
  if (stopping) return false;

  const key = String(photoId);
  if (pendingPhotoIds.has(key)) return false;
  pendingPhotoIds.add(key);
  if (initBullQueue() && bullQueue) {
    const payload = {
      photoId,
      uploaderId: job && job.uploaderId ? Number(job.uploaderId) : null,
    };
    bullQueue.add('detect-cluster', payload, {
      jobId: `photo-${photoId}`,
      priority: job?.priority === 'low' ? 10 : 1,
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 1000 },
    }).catch((err) => {
      // Dedupe conflict or transient redis errors should not crash upload flow.
      console.warn('[face_auto_worker][bullmq] enqueue failed:', err && err.message ? err.message : err);
    }).finally(() => pendingPhotoIds.delete(key));
    return true;
  }

  const queued = {
    photoId,
    uploaderId: job && job.uploaderId ? Number(job.uploaderId) : null,
    priority: job?.priority === 'low' ? 'low' : 'normal',
  };
  const firstLow = queue.findIndex((entry) => entry.priority === 'low');
  if (queued.priority === 'normal' && firstLow >= 0) queue.splice(firstLow, 0, queued);
  else queue.push(queued);
  processNext();
  return true;
}

// The source row is locked by the copy. Bound queue inspection so a reconnecting
// Redis cannot hold the album transaction open. On uncertainty schedule the
// destination independently; callers have already excluded reviewed source rows.
async function pendingFaceIds(ids) {
  if (!ids.length || !bullQueue) return new Set(ids.filter(id => pendingPhotoIds.has(String(id))));
  if (bullConnection.status !== 'ready') return new Set(ids);
  const activeStates = new Set(['waiting', 'waiting-children', 'delayed', 'prioritized', 'active']);
  let timer;
  try {
    const checking = Promise.all(ids.map(async id =>
      pendingPhotoIds.has(String(id)) || activeStates.has(await bullQueue.getJobState('photo-' + id))));
    const states = await Promise.race([checking, new Promise(resolve => { timer = setTimeout(resolve, 1000); })]);
    return new Set(states ? ids.filter((id, index) => states[index]) : ids);
  } catch {
    return new Set(ids);
  } finally { clearTimeout(timer); }
}

function queueLength() {
  if (bullQueue) return -1;
  return queue.length + running;
}

module.exports = {
  start: () => { if (!stopping && !distributed()) initBullQueue(); },
  enqueueFaceAutoJob,
  pendingFaceIds,
  queueLength,
  async stop() {
    stopping = true;
    if (bullWorker) await bullWorker.close();
    await require('./runtime_lifecycle').waitForIdle(() => running === 0);
    if (bullQueue) await bullQueue.close();
    if (bullConnection) await bullConnection.quit();
  },
};
