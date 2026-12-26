const { readThumbnail } = require('./read_thumbnail');
const crypto = require('node:crypto');
const { coordinator, distributed } = require('./distributed_runtime');
const { loadFaces, readEvidence, writeEvidence } = require('./search_visual_index');
const { evidenceKey, normalizeEvidence, modelVersion } = require('./person_visual_evidence');
const { analyzePeople } = require('./person_visual_inference');
const { waitForIdle } = require('./runtime_lifecycle');
const queue = []; const pending = new Set();
let running = 0; let stopping = false;
const shutdown = new AbortController();

async function processProfile(job) {
  const profiles = require('./photo_person_observations');
  const current = await profiles.loadPhotoFaces([job.photoId]);
  const cached = await profiles.readObservations(current);
  const faces = current.filter(face => job.keys?.includes(profiles.sourceKey(face)) && !cached.has(Number(face.id))).slice(0,4);
  if (!faces.length) return;
  const signal = AbortSignal.any([shutdown.signal,AbortSignal.timeout(90000)]);
  const buffer = await readThumbnail(faces[0],signal);
  const values = await analyzePeople(buffer,faces,{ signal, profile:true });
  const latest = await profiles.loadPhotoFaces([job.photoId]);
  const valid = new Set(latest.map(face => profiles.sourceKey(face)));
  for (const face of faces) {
    signal.throwIfAborted();
    if (valid.has(profiles.sourceKey(face))) await profiles.saveObservation(face,values.get(Number(face.id)));
  }
}

async function processJob(job) {
  if (stopping || (job.profile ? !require('./photo_person_observations').enabled() : process.env.SEARCH_VISUAL_ENABLED !== '1')) return;
  running++;
  let faces = [];
  let cached = new Map();
  try {
    if (job.profile) return await processProfile(job);
    const current = await loadFaces([job.photoId],job.personId);
    const candidates = current.filter(face => job.keys?.includes(evidenceKey(face))).slice(0,4);
    cached = await readEvidence(candidates);
    faces = candidates.filter(face => !cached.get(evidenceKey(face)) || cached.get(evidenceKey(face)).state === 'failed'
      || (job.assertions||[]).some(item=>!cached.get(evidenceKey(face)).assertions?.[item.key]));
    if (!faces.length) return;
    const signal = AbortSignal.any([shutdown.signal,AbortSignal.timeout(60000)]);
    const buffer = await readThumbnail(faces[0],signal);
    const evidence = await analyzePeople(buffer,faces,{ signal, assertions:job.assertions||[] });
    const latest = await loadFaces([job.photoId],job.personId);
    const valid = new Set(latest.map(face => evidenceKey(face)));
    for (const face of faces) {
      if (valid.has(evidenceKey(face))) {
        const next = evidence.get(Number(face.id));
        const assertions = Object.fromEntries(Object.entries({...cached.get(evidenceKey(face))?.assertions,...next.assertions}).slice(-32));
        await writeEvidence(face,{ ...next, assertions, state: 'done', model: modelVersion(), analyzedAt: new Date().toISOString() });
      }
    }
  } catch (error) {
    for (const face of faces) {
      if (cached.get(evidenceKey(face))?.state === 'done') continue;
      await writeEvidence(face,{ ...normalizeEvidence(null), state: 'failed',
        observation: '视觉核验暂不可用', model: modelVersion() }).catch(() => {});
    }
    const reason = String(error.code || error.message || '');
    const safeReason = /^(?:HUB_|VISUAL_)[A-Z0-9_]{1,64}$/.test(reason) ? reason
      : ['AbortError','TimeoutError'].includes(error.name) ? 'VISUAL_ABORTED' : 'VISUAL_PROCESSING_FAILED';
    throw new Error(`PERSON_VISUAL_ANALYSIS_FAILED:${safeReason}`,{cause:error});
  } finally { running--; }
}

function drain() {
  if (stopping || running || !queue.length) return;
  if (require('./ai_tags_worker').queueLength() > 0) {
    const timer = setTimeout(drain,1000); timer.unref(); return;
  }
  const item = queue.shift();
  processJob(item.job).catch(() => {}).finally(() => { pending.delete(item.key); setImmediate(drain); });
}

function visualTask(faces, assertions, profile, window = Math.floor(Date.now()/900000)) {
  const keys = faces.map(face => profile ? require('./photo_person_observations').sourceKey(face) : evidenceKey(face)).sort();
  const key = (profile ? 'profile:' : '')+crypto.createHash('sha256').update(keys.join(':')+assertions.map(item=>item.key).sort().join(':')).digest('hex')+':'+window;
  const job = { photoId: Number(faces[0].photoId), personId: Number(faces[0].personId), keys, assertions, profile };
  return { key, job };
}

const isActive = status => status === 'queued' || status === 'running';

async function enqueueMissingSearchTask(db, { key, job }, signal) {
  const { countActiveVisualTasks } = require('./queries/search_visual_tasks');
  if (await countActiveVisualTasks(db) >= 128) return false;
  signal?.throwIfAborted();
  return !stopping && coordinator.enqueue('person-visual', key, job, { priority: 50 });
}

async function enqueue(faces, assertions = [], { profile = false } = {}) {
  if (stopping || !faces.length || (profile ? !require('./photo_person_observations').enabled() : process.env.SEARCH_VISUAL_ENABLED !== '1')) return false;
  const { key, job } = visualTask(faces, assertions, profile);
  if (distributed()) {
    if (profile) return coordinator.enqueue('person-visual',key,job,{ priority: 75 });
    const db = require('../db').pool;
    const { readVisualTaskStatuses } = require('./queries/search_visual_tasks');
    const statuses = await readVisualTaskStatuses(db, [key]);
    return statuses.has(key) ? isActive(statuses.get(key)) : enqueueMissingSearchTask(db, { key, job });
  }
  if (pending.has(key)) return !profile;
  if (queue.length+running >= 128) return false;
  pending.add(key); queue.push({ key,job }); setImmediate(drain); return true;
}

// One status read for the photo groups from one authorized search request.
async function enqueueSearchBatch(faceGroups, assertions = [], { signal } = {}) {
  signal?.throwIfAborted();
  let queued = 0, unavailable = false;
  if (stopping || process.env.SEARCH_VISUAL_ENABLED !== '1') return { queued, unavailable };
  const groups = faceGroups.filter(faces => faces.length);
  if (!groups.length) return { queued, unavailable };
  if (!distributed()) {
    for (const faces of groups) {
      signal?.throwIfAborted();
      try { if (await enqueue(faces.slice(0, 4), assertions)) queued++; }
      catch { unavailable = true; }
    }
    return { queued, unavailable };
  }

  const db = require('../db').pool;
  const { readVisualTaskStatuses } = require('./queries/search_visual_tasks');
  const window = Math.floor(Date.now()/900000);
  const tasks = groups.map(faces => visualTask(faces.slice(0, 4), assertions, false, window));
  let statuses;
  try { statuses = await readVisualTaskStatuses(db, [...new Set(tasks.map(task => task.key))]); }
  catch { signal?.throwIfAborted(); return { queued, unavailable: true }; }
  for (const task of tasks) {
    signal?.throwIfAborted();
    if (stopping) break;
    if (statuses.has(task.key)) {
      if (isActive(statuses.get(task.key))) queued++;
      continue;
    }
    try {
      if (await enqueueMissingSearchTask(db, task, signal)) {
        statuses.set(task.key, 'queued');
        queued++;
      }
    } catch { unavailable = true; }
  }
  signal?.throwIfAborted();
  return { queued, unavailable };
}

async function enqueuePhoto(photoId) {
  if (stopping || process.env.PHOTO_PERSON_OBSERVATIONS_ENABLED !== '1') return 0;
  const profiles = require('./photo_person_observations');
  const faces = await profiles.loadPhotoFaces([photoId]);
  const cached = await profiles.readObservations(faces);
  const missing = faces.filter(face => !cached.has(Number(face.id)));
  let accepted = 0;
  for (let index = 0; index < missing.length; index += 4) {
    if (await enqueue(missing.slice(index,index+4),[],{profile:true})) accepted += Math.min(4,missing.length-index);
  }
  return accepted;
}

async function stop() {
  stopping = true; queue.length = 0; shutdown.abort();
  await waitForIdle(() => running === 0);
}

coordinator.register('person-visual','vision',processJob);
module.exports = { enqueue, enqueueSearchBatch, enqueuePhoto, processJob, readThumbnail, stop };
