const storageKey = 'mamage:photo-upload-recovery:v1';
const lifetime = 2 * 60 * 60 * 1000;
const maxEntries = 256;
const maxFileSize = 30 * 1024 * 1024;
const fingerprints = new WeakMap();
let digestQueue = Promise.resolve();
let digestWorker, workerIdleTimer;
let workerUnavailable = false;

const fullDigest = value => typeof value === 'string' && /^[\da-f]{64}$/i.test(value);
export const canReplayPhotoUpload = record => record?.version === 2 && fullDigest(record.fingerprint);
const canFingerprint = file => file?.size > 0 && file.size <= maxFileSize && (typeof globalThis.crypto?.subtle?.digest === 'function' || (!workerUnavailable && typeof Worker === 'function'));

const positiveId = value => /^[1-9]\d{0,15}$/.test(String(value));
const validSection = value => value === '' || positiveId(value);

export function photoUploadRecoveryScope(userId, organizationId, unitId, projectId, token) {
  if (![userId, organizationId, projectId].every(positiveId) || !token) return null;
  const workspace = String(unitId || 'legacy');
  if (workspace !== 'legacy' && !positiveId(workspace)) return null;
  const scope = { key: [userId, organizationId, workspace, projectId].join(':'), workspace, token };
  return {
    ...scope,
    canFingerprint,
    fingerprint: photoRecoveryFingerprint,
    completeFingerprint: (id, fingerprint) => completeFingerprint(scope, id, fingerprint),
    read: () => readPhotoUploadRecovery(scope),
    remember: (id, fingerprint, section) => rememberPhotoUpload(scope, id, fingerprint, section),
    forget: ids => forgetPhotoUploads(scope, ids),
  };
}

function journal() {
  const storage = globalThis.sessionStorage;
  const raw = storage.getItem(storageKey);
  const entries = raw === null ? [] : JSON.parse(raw);
  const now = Date.now();
  return { storage, raw, entries: (Array.isArray(entries) ? entries : []).filter(item =>
    typeof item?.scope === 'string' && /^[\da-f-]{32,36}$/i.test(item.id) &&
    (fullDigest(item.fingerprint) || (item.version === 2 && item.fingerprint === null)) && validSection(item.section) &&
    item.expires > now && item.expires <= now + lifetime).slice(-maxEntries) };
}

function writeJournal(storage, entries) {
  if (entries.length) storage.setItem(storageKey, JSON.stringify(entries));
  else storage.removeItem(storageKey);
}

function readPhotoUploadRecovery(scope) {
  if (!scope) return [];
  try {
    const { storage, raw, entries } = journal();
    if (raw !== null && (entries.length ? JSON.stringify(entries) !== raw : true)) {
      writeJournal(storage, entries);
    }
    return entries.filter(item => item.scope === scope.key);
  } catch { return null; }
}

function rememberPhotoUpload(scope, id, fingerprint, section) {
  if (!scope || (fingerprint !== null && !fullDigest(fingerprint)) || !validSection(section) || !/^[\da-f-]{32,36}$/i.test(id)) return false;
  try {
    const { storage, entries } = journal();
    if (entries.some(item => item.scope === scope.key && item.id === id)) return true;
    if (entries.length >= maxEntries) return false;
    writeJournal(storage, [...entries, { scope: scope.key, id, fingerprint, section, version: 2, expires: Date.now() + lifetime }]);
    return true;
  } catch { return false; }
}

function forgetPhotoUploads(scope, ids) {
  if (!scope) return false;
  try {
    const { storage, entries } = journal();
    writeJournal(storage, entries.filter(item => item.scope !== scope.key || (ids && !ids.has(item.id))));
    return true;
  } catch { return false; }
}

function completeFingerprint(scope, id, fingerprint) {
  if (!fullDigest(fingerprint)) return;
  try {
    const { storage, entries } = journal();
    const entry = entries.find(item => item.scope === scope.key && item.id === id && item.version === 2);
    if (entry?.fingerprint !== null) return;
    entry.fingerprint = fingerprint;
    writeJournal(storage, entries);
  } catch { /* The unfinished record remains for manual review when storage allows it. */ }
}

function releaseDigestWorker() {
  digestWorker?.terminate();
  digestWorker = undefined;
}

function digestWithWorker(payload) {
  clearTimeout(workerIdleTimer);
  if (workerUnavailable || typeof Worker !== 'function') return Promise.resolve('');
  try {
    digestWorker ??= new Worker(new URL('../utils/photoUploadDigest.worker.js', import.meta.url), { type: 'module' });
  } catch {
    workerUnavailable = true;
    return Promise.resolve('');
  }
  const worker = digestWorker;
  return new Promise(resolve => {
    const finish = digest => {
      clearTimeout(deadline);
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      if (digestWorker) workerIdleTimer = setTimeout(releaseDigestWorker, 10000);
      resolve(fullDigest(digest) ? digest : '');
    };
    const fail = () => {
      releaseDigestWorker();
      finish('');
    };
    const deadline = setTimeout(fail, 30000);
    worker.onmessage = ({ data }) => finish(data);
    worker.onmessageerror = fail;
    worker.onerror = event => {
      event.preventDefault();
      workerUnavailable = true;
      fail();
    };
    try { worker.postMessage(payload); } catch { fail(); }
  });
}

function photoRecoveryFingerprint(file) {
  if (!canFingerprint(file)) return Promise.resolve('');
  if (!fingerprints.has(file)) {
    // Serialize hashing across upload and reselection in this tab. The Worker reads
    // bounded slices, and the native path uses at most one ordinary-photo buffer.
    const job = digestQueue.then(async () => {
      const payload = new Blob([JSON.stringify([file.name, file.size]) + '\n', file]);
      const subtle = globalThis.crypto?.subtle;
      if (typeof subtle?.digest !== 'function') return digestWithWorker(payload);
      const digest = await subtle.digest('SHA-256', await payload.arrayBuffer());
      return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    }).catch(() => '').then(digest => {
      if (!digest) fingerprints.delete(file);
      return digest;
    });
    fingerprints.set(file, job);
    digestQueue = job.then(() => {});
  }
  return fingerprints.get(file);
}

export async function matchPhotoUploadFiles(files, records, usedIds = new Set()) {
  const used = new Set(usedIds);
  const matched = [];
  const available = records.filter(canReplayPhotoUpload);
  if (!available.length) return matched;
  for (const file of files) {
    const fingerprint = await photoRecoveryFingerprint(file);
    const candidates = available.filter(item => item.fingerprint === fingerprint);
    if (candidates.length !== 1 || used.has(candidates[0].id)) continue;
    used.add(candidates[0].id);
    matched.push({ file, record: candidates[0] });
  }
  return matched;
}
