import sha256 from 'hash.js/lib/hash/sha/256.js';

const storageKey = 'mamage:photo-upload-recovery:v1';
const pendingKey = 'mamage:photo-upload-pending:v1:';
const lifetime = 2 * 60 * 60 * 1000;
const maxEntries = 256;
const maxFileSize = 30 * 1024 * 1024;
const fingerprints = new WeakMap();
let digestQueue = Promise.resolve();
let digestWorker, workerIdleTimer;
let workerUnavailable = false;

const validRequestId = value => typeof value === 'string' && /^[\da-f-]{32,36}$/i.test(value);
const pendingId = id => sha256().update(id).digest('hex');
const fullDigest = value => typeof value === 'string' && /^[\da-f]{64}$/i.test(value);
export const canReplayPhotoUpload = record => record?.version === 2 && fullDigest(record.fingerprint) && record.expires > Date.now();
const canFingerprint = file => file?.size > 0 && file.size <= maxFileSize && (typeof globalThis.crypto?.subtle?.digest === 'function' || (!workerUnavailable && typeof Worker === 'function'));

const positiveId = value => /^[1-9]\d{0,15}$/.test(String(value));
const validSection = value => value === '' || positiveId(value);

export function photoUploadRecoveryScope(userId, organizationId, unitId, projectId, token) {
  if (![userId, organizationId, projectId].every(positiveId) || !token) return null;
  const workspace = String(unitId || 'legacy');
  if (workspace !== 'legacy' && !positiveId(workspace)) return null;
  const key = [userId, organizationId, workspace, projectId].join(':');
  const storageScope = pendingId(key);
  const scope = { key, workspace, token, storageScope, pendingPrefix: pendingKey + storageScope + ':' };
  return {
    ...scope,
    canFingerprint,
    fingerprint: photoRecoveryFingerprint,
    completeFingerprint: (id, fingerprint) => completeFingerprint(scope, id, fingerprint),
    read: () => readPhotoUploadRecovery(scope),
    assertNewUpload() {
      if (readPhotoUploadRecovery(scope)?.some(item => item.manualOnly)) {
        const message = '有其他标签页或已过期的上传待核对，请重新打开上传面板核对';
        throw Object.assign(new Error(message), { userMessage: message });
      }
    },
    remember: (id, fingerprint, section) => rememberPhotoUpload(scope, id, fingerprint, section),
    forget: ids => forgetPhotoUploads(scope, ids),
  };
}

function inScope(entry, scope) {
  return entry.scope === scope.storageScope || entry.scope === scope.key;
}

function journal() {
  const storage = globalThis.sessionStorage;
  const raw = storage.getItem(storageKey);
  const entries = raw === null ? [] : JSON.parse(raw);
  return { storage, raw, entries: (Array.isArray(entries) ? entries : []).filter(item =>
    typeof item?.scope === 'string' && validRequestId(item.id) &&
    (fullDigest(item.fingerprint) || item.fingerprint === null) && validSection(item.section) &&
    Number.isFinite(item.expires) && item.expires <= Date.now() + lifetime).slice(-maxEntries) };
}

function writeJournal(storage, entries) {
  if (entries.length) storage.setItem(storageKey, JSON.stringify(entries));
  else storage.removeItem(storageKey);
}

function openPendingMarkers(scope) {
  try {
    const storage = globalThis.localStorage;
    const ids = new Set();
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(scope.pendingPrefix)) continue;
      const id = key.slice(scope.pendingPrefix.length);
      if (fullDigest(id)) ids.add(id);
    }
    return { storage, ids };
  } catch { return null; }
}

function sharePendingMarker(scope, pending, id) {
  if (!pending) return false;
  try {
    // One key per request avoids replacing another tab's journal. There is no
    // file data, digest, destination section or token in the shared marker.
    pending.storage.setItem(scope.pendingPrefix + id, '1');
    pending.ids.add(id);
    return true;
  } catch { return false; }
}

function readPhotoUploadRecovery(scope) {
  const pending = openPendingMarkers(scope);
  const manual = id => ({ id, manualOnly: true });
  try {
    const { storage, raw, entries } = journal();
    const retained = [];
    const visible = new Map();
    for (let entry of entries) {
      if (!inScope(entry, scope)) {
        retained.push(entry);
        continue;
      }
      // An acknowledgement or explicit discard may have happened in another tab.
      const marker = pendingId(entry.id);
      if (entry.scope !== scope.storageScope) entry = { ...entry, scope: scope.storageScope };
      if (entry.shared && pending && !pending.ids.has(marker)) continue;
      if (!entry.shared && sharePendingMarker(scope, pending, marker)) entry = { ...entry, shared: true };
      if (entry.expires <= Date.now()) {
        // Keep the warning, and retire the digest once exact replay expires.
        if (!entry.shared || !pending) retained.push({ ...entry, fingerprint: null, section: '' });
        visible.set(marker, manual(entry.id));
        continue;
      }
      retained.push(entry);
      visible.set(marker, entry);
    }
    if (raw !== null && (retained.length ? JSON.stringify(retained) !== raw : true)) writeJournal(storage, retained);
    for (const id of pending?.ids || []) if (!visible.has(id)) visible.set(id, manual(id));
    return [...visible.values()];
  } catch {
    return pending?.ids.size ? [...pending.ids].map(manual) : null;
  }
}

function rememberPhotoUpload(scope, id, fingerprint, section) {
  if ((fingerprint !== null && !fullDigest(fingerprint)) || !validSection(section) || !validRequestId(id)) return false;
  try {
    const { storage, entries } = journal();
    if (entries.some(item => inScope(item, scope) && item.id === id)) return true;
    if (entries.length >= maxEntries) return false;
    const pending = openPendingMarkers(scope);
    const marker = pendingId(id);
    const shared = sharePendingMarker(scope, pending, marker);
    const entry = {
      scope: scope.storageScope, id, fingerprint, section, version: 2, expires: Date.now() + lifetime, shared,
    };
    try {
      writeJournal(storage, [...entries, entry]);
    } catch (error) {
      if (shared) pending.storage.removeItem(scope.pendingPrefix + marker);
      throw error;
    }
    return true;
  } catch { return false; }
}

function forgetPhotoUploads(scope, ids) {
  let removedShared = false;
  const markers = ids && new Set([...ids].map(id => validRequestId(id) ? pendingId(id) : id));
  try {
    const pending = openPendingMarkers(scope);
    if (pending) {
      for (const id of pending.ids) {
        if (!markers || markers.has(id)) {
          pending.storage.removeItem(scope.pendingPrefix + id);
          removedShared = true;
        }
      }
    }
    const { storage, entries } = journal();
    writeJournal(storage, entries.filter(item => !inScope(item, scope) || (markers && !markers.has(pendingId(item.id)))));
    return true;
  } catch { return removedShared; }
}

function completeFingerprint(scope, id, fingerprint) {
  if (!fullDigest(fingerprint)) return;
  try {
    const { storage, entries } = journal();
    const entry = entries.find(item => inScope(item, scope) && item.id === id && item.version === 2);
    if (entry?.fingerprint !== null || entry.expires <= Date.now()) return;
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
