import sha256 from 'hash.js/lib/hash/sha/256.js';
import { updatePhotoUploadAdmission } from './photoUploadAdmission.js';

const storageKey = 'mamage:photo-upload-recovery:v1';
const pendingKey = 'mamage:photo-upload-pending:v1:';
const activeLifetime = 5 * 60 * 1000;
const renewInterval = 60 * 1000;
const lifetime = 2 * 60 * 60 * 1000;
const maxEntries = 256;
const maxFileSize = 30 * 1024 * 1024;
const fingerprints = new WeakMap();
let digestQueue = Promise.resolve();
let digestWorker, workerIdleTimer;
let workerUnavailable = false;
let admissionChannel;

const validRequestId = value => typeof value === 'string' && /^[\da-f-]{32,36}$/i.test(value);
const pendingId = id => sha256().update(id).digest('hex');
const fullDigest = value => typeof value === 'string' && /^[\da-f]{64}$/i.test(value);
const markerFor = id => fullDigest(id) ? id : pendingId(id);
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
  const scope = { key, workspace, token, storageScope,
    pendingPrefix: pendingKey + storageScope + ':', localOnlyReceipts: new Map(), admitted: new Map(), ownsAdmission: new Set() };
  return {
    ...scope,
    canFingerprint,
    fingerprint: photoRecoveryFingerprint,
    completeFingerprint: (id, fingerprint) => completeFingerprint(scope, id, fingerprint),
    read: () => readPhotoUploadRecovery(scope),
    watch: onChange => watchPhotoUploadRecovery(scope, onChange),
    readReceipt: id => readPhotoUploadReceipt(scope, id),
    track: id => trackPhotoUpload(scope, id),
    reserve: (id, section, replayable = true) => reservePhotoUpload(scope, id, section, replayable),
    resume: id => resumePhotoAdmission(scope, id),
    refresh: () => coordinate(scope, () => {}),
    finish: id => clearPhotoAdmission(scope, new Set([id]), true),
    discard: ids => clearPhotoAdmission(scope, ids),

    assertNewUpload() {
      if (readPhotoUploadRecovery(scope)?.some(item => item.manualOnly &&
          !(scope.localOnlyReceipts.get(item.id) > Date.now()))) {
        const message = '有其他标签页或已过期的上传待核对，请重新打开上传面板核对';
        throw Object.assign(new Error(message), { userMessage: message });
      }
    },
    remember: (id, fingerprint, section, inFlight) => rememberPhotoUpload(scope, id, fingerprint, section, inFlight),
    forget: ids => forgetPhotoUploads(scope, ids),
  };
}

function photoAdmissionEvents() {
  if (typeof window === 'undefined' || typeof globalThis.BroadcastChannel !== 'function') return undefined;
  try { return admissionChannel ??= new globalThis.BroadcastChannel('mamage-photo-upload-admission'); }
  catch { return undefined; }
}

async function coordinate(scope, change) {
  const { records, result, changed } = await updatePhotoUploadAdmission(scope.storageScope, change);
  scope.admitted = records;
  if (changed) {
    try { photoAdmissionEvents()?.postMessage(scope.storageScope); } catch { /* The database remains authoritative. */ }
  }
  return result;
}

async function reservePhotoUpload(scope, id, section, replayable) {
  const marker = pendingId(id);
  scope.ownsAdmission.add(marker);
  try {
    const allowed = await coordinate(scope, records => {
      if ([...records.keys()].some(key => !scope.ownsAdmission.has(key))) return { result: false };
      const old = openPendingMarkers(scope);
      if (old?.size) {
        const own = new Set(scope.ownsAdmission);
        try {
          for (const entry of journal().entries) {
            if (inScope(entry, scope) && entry.expires > Date.now()) own.add(pendingId(entry.id));
          }
        } catch { /* Only this scope's in-memory admissions are known. */ }
        if ([...old.keys()].some(key => !own.has(key))) return { result: false };
      }
      if (records.size >= maxEntries) return { result: false };
      records.set(marker, Date.now() + activeLifetime);
      return { result: true, changed: true };
    });
    if (!allowed) {
      const message = '有其他标签页或已过期的上传待核对，请重新打开上传面板核对';
      throw Object.assign(new Error(message), { userMessage: message });
    }
    if (!replayable || !rememberPhotoUpload(scope, id, null, section, true)) {
      scope.localOnlyReceipts.set(marker, Date.now() + lifetime);
      sharePendingMarker(scope, marker, String(Date.now() + activeLifetime));
    }
    return true;
  } catch (error) { scope.ownsAdmission.delete(marker); throw error; }
}

async function resumePhotoAdmission(scope, id) {
  const marker = pendingId(id);
  try {
    const allowed = await coordinate(scope, records => {
      if (!records.has(marker) && [...records.keys()].some(key => !scope.ownsAdmission.has(key))) {
        return { result: false };
      }
      records.set(marker, Date.now() + activeLifetime);
      return { result: true, changed: true };
    });
    if (!allowed) throw new Error('原恢复记录已变更，请先核对相册');
    scope.ownsAdmission.add(marker);
  } catch (error) {
    // An exact replay is still protected by the server's existing request key.
    if (error.code !== 'PHOTO_UPLOAD_COORDINATION_UNAVAILABLE') throw error;
  }
}

async function clearPhotoAdmission(scope, ids, finished = false) {
  const markers = [...ids].map(markerFor);
  const local = !finished && openPendingMarkers(scope);
  if (!finished && markers.some(id => activeMarkerUntil(local?.get(id)))) return false;
  try {
    const removed = await coordinate(scope, records => {
      if (!finished && markers.some(id => activeMarkerUntil(records.get(id)))) return { result: false };
      let changed = false;
      for (const id of markers) if (records.delete(id)) changed = true;
      return { result: true, changed };
    });
    if (!removed) return false;
  } catch {
    if (!finished) return false;
    // The committed upload remains safe. Its unresolved marker can be reviewed later.
  }
  for (const marker of markers) scope.ownsAdmission.delete(marker);
  forgetPhotoUploads(scope, ids, finished);
  return true;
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

function pendingStorage() {
  try { return globalThis.localStorage; } catch { return null; }
}

function activeMarkerUntil(value) {
  const until = Number(value);
  const now = Date.now();
  return until > now && until <= now + activeLifetime ? until : 0;
}

function activeMarker(value) {
  const activeUntil = activeMarkerUntil(value);
  return activeUntil ? { active: true, activeUntil } : {};
}

function openPendingMarkers(scope) {
  const storage = pendingStorage();
  if (!storage) return null;
  try {
    const markers = new Map();
    const length = storage.length;
    for (let i = 0; i < length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(scope.pendingPrefix)) continue;
      const id = key.slice(scope.pendingPrefix.length);
      if (!fullDigest(id)) continue;
      const value = storage.getItem(key);
      if (value !== null) markers.set(id, value);
    }
    return markers;
  } catch { return null; }
}

function sharePendingMarker(scope, id, initialValue = '1') {
  try {
    const storage = pendingStorage();
    const key = scope.pendingPrefix + id;
    if (!storage) return false;
    if (storage.getItem(key) === null) storage.setItem(key, initialValue);
    return true;
  } catch { return false; }
}

// An abandoned tab leaves a bounded lease. Active uploads renew on progress;
// other tabs can check a receipt or wait, but cannot remove an in-flight marker.
function trackPhotoUpload(scope, id) {
  const storage = pendingStorage();
  const key = scope.pendingPrefix + pendingId(id);
  let lastTouch = 0;
  return () => {
    const now = Date.now();
    if (now - lastTouch < renewInterval) return;
    lastTouch = now;
    const marker = pendingId(id);
    if (scope.admitted.get(marker) <= now + activeLifetime - renewInterval) {
      void coordinate(scope, records => {
        if (!records.has(marker)) return;
        records.set(marker, now + activeLifetime);
        return { changed: true };
      }).catch(() => {});
    }
    try {
      const value = storage?.getItem(key);
      if (value && activeMarkerUntil(value) <= now + activeLifetime - renewInterval) {
        storage.setItem(key, String(now + activeLifetime));
      }
    } catch { /* The pending marker can still be reviewed. */ }
  };
}

function watchPhotoUploadRecovery(scope, onChange) {
  let expiryTimer;
  const notify = () => {
    clearTimeout(expiryTimer);
    const records = readPhotoUploadRecovery(scope);
    onChange(records);
    const now = Date.now();
    const deadlines = (records || []).flatMap(record => [record.activeUntil, record.expires])
      .filter(deadline => deadline > now);
    const nextExpiry = Math.min(...deadlines);
    if (Number.isFinite(nextExpiry)) expiryTimer = setTimeout(notify, nextExpiry - now);
  };
  const onStorage = event => {
    if (event.storageArea !== pendingStorage()) return;
    if (event.key === null || (event.key?.startsWith(scope.pendingPrefix) &&
        (event.oldValue === null || event.newValue === null || Boolean(activeMarkerUntil(event.oldValue)) !== Boolean(activeMarkerUntil(event.newValue))))) {
      notify();
      refresh();
    }
  };
  let stopped = false;
  const refresh = () => {
    void coordinate(scope, () => {}).then(() => { if (!stopped) notify(); }).catch(() => {});
  };
  const channel = photoAdmissionEvents();
  const onAdmission = event => { if (event.data === scope.storageScope) refresh(); };
  channel?.addEventListener('message', onAdmission);
  window.addEventListener('storage', onStorage);
  window.addEventListener('focus', refresh);
  notify();
  refresh();
  return () => {
    stopped = true;
    clearTimeout(expiryTimer);
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('focus', refresh);
    channel?.removeEventListener('message', onAdmission);
  };
}

function readPhotoUploadRecovery(scope) {
  const local = openPendingMarkers(scope);
  const pending = new Map([...scope.admitted, ...(local || [])]);
  const manual = (id, value) => ({ id, manualOnly: true, ...activeMarker(value) });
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
      if (entry.shared && local && !pending.has(marker)) continue;
      if (!entry.shared && sharePendingMarker(scope, marker)) {
        entry = { ...entry, shared: true };
        if (!pending?.has(marker)) pending?.set(marker, '1');
      }
      if (entry.expires <= Date.now()) {
        // Keep the warning, and retire the digest once exact replay expires.
        if (!entry.shared || !local) retained.push({ ...entry, fingerprint: null, section: '' });
        visible.set(marker, manual(entry.id, pending?.get(marker)));
        continue;
      }
      retained.push(entry);
      visible.set(marker, { ...entry, ...activeMarker(pending?.get(marker)) });
    }
    if (raw !== null && (retained.length ? JSON.stringify(retained) !== raw : true)) writeJournal(storage, retained);
    for (const [id, value] of pending || []) if (!visible.has(id)) visible.set(id, manual(id, value));
    return [...visible.values()];
  } catch {
    return pending?.size ? [...pending].map(([id, value]) => manual(id, value)) : null;
  }
}

function readPhotoUploadReceipt(scope, id) {
  try {
    const entry = journal().entries.find(item => inScope(item, scope) && item.id === id);
    if (!canReplayPhotoUpload(entry)) return undefined;
    const marker = pendingId(id);
    if (entry.shared && !scope.admitted.has(marker) && pendingStorage()?.getItem(scope.pendingPrefix + marker) === null) return undefined;
    return entry;
  } catch { return undefined; }
}

function rememberPhotoUpload(scope, id, fingerprint, section, inFlight = false) {
  if ((fingerprint !== null && !fullDigest(fingerprint)) || !validSection(section) || !validRequestId(id)) return false;
  const marker = pendingId(id);
  const shared = sharePendingMarker(scope, marker, inFlight ? String(Date.now() + activeLifetime) : '1');
  try {
    const { storage, entries } = journal();
    if (entries.some(item => inScope(item, scope) && item.id === id)) return true;
    if (entries.length < maxEntries) {
      const entry = {
        scope: scope.storageScope, id, fingerprint, section, version: 2, expires: Date.now() + lifetime, shared,
      };
      writeJournal(storage, [...entries, entry]);
      return true;
    }
  } catch { /* The shared marker still warns when session storage is full or unavailable. */ }
  if (shared) scope.localOnlyReceipts.set(marker, Date.now() + lifetime);
  return shared;
}

function forgetPhotoUploads(scope, ids, finished = false) {
  const targets = ids ? [...new Set([...ids].map(markerFor))]
    : [...(openPendingMarkers(scope)?.keys() || [])];
  const storage = pendingStorage();
  let removedShared = false;
  try {
    if (storage) {
      const keys = targets.filter(fullDigest).map(id => scope.pendingPrefix + id);
      if (!finished && keys.some(key => activeMarkerUntil(storage.getItem(key)))) return false;
      for (const key of keys) {
        if (!finished && activeMarkerUntil(storage.getItem(key))) return false;
        if (storage.getItem(key) !== null) {
          storage.removeItem(key);
          removedShared = true;
        }
      }
    }
    for (const id of targets) scope.localOnlyReceipts.delete(id);
    const { storage: session, entries } = journal();
    const markers = new Set(targets);
    const retained = entries.filter(item => !inScope(item, scope) || (ids && !markers.has(pendingId(item.id))));
    if (retained.length !== entries.length) writeJournal(session, retained);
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
