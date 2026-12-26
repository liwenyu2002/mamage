import { createClientRequestId } from './clientRequestId';

const memory = new Map();
const storageKey = draftKey => `mamage.news-submission.v1:${draftKey}`;
const hasScope = draftKey => typeof draftKey === 'string' && draftKey.length > 0;

function fingerprint(payload) {
  const json = JSON.stringify(payload, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
  if (json === undefined) throw new TypeError('Expected a JSON submission payload');

  // FNV-1a is only a local equality hint. The backend checks the actual request hash.
  // Use the same fingerprint on HTTP and HTTPS, without relying on WebCrypto.
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(json)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

function persist(key, record) {
  const entry = { record, dirty: true };
  memory.set(key, entry);
  try {
    if (record) globalThis.sessionStorage.setItem(key, JSON.stringify(record));
    else globalThis.sessionStorage.removeItem(key);
    if (record) entry.dirty = false;
    else memory.delete(key);
  } catch { /* Retain the current record, or deletion, for this page. */ }
}

const versionOf = value => Number.isSafeInteger(value) && value >= 0 ? { expectedRetryCount: value } : {};

function read(key) {
  const entry = memory.get(key);
  if (entry?.dirty) {
    persist(key, entry.record);
    return entry.record;
  }
  let raw;
  try { raw = globalThis.sessionStorage.getItem(key); }
  catch { return entry?.record ?? null; }
  let record = null;
  try {
    const value = JSON.parse(raw);
    if (typeof value?.fingerprint === 'string' && /^[a-f0-9]{16}$/.test(value.fingerprint) &&
        typeof value.requestId === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(value.requestId)) {
      record = { fingerprint: value.fingerprint, requestId: value.requestId, ...versionOf(value.expectedRetryCount) };
    }
  } catch { /* Treat a malformed record as absent. */ }
  if (record) memory.set(key, { record, dirty: false });
  else memory.delete(key);
  return record;
}

// Pass the JSON request body before attaching clientRequestId.
export function prepareNewsSubmission(draftKey, payload, expectedRetryCount) {
  const version = versionOf(expectedRetryCount);
  if (!hasScope(draftKey)) return { clientRequestId: createClientRequestId(), replay: false, ...version };
  const key = storageKey(draftKey);
  const mark = fingerprint(payload);
  const previous = read(key);
  if (previous?.fingerprint === mark) {
    // Reproduce the original POST after a lost response, even if a fresh GET
    // already observed another failure. Older receipts had no version field.
    return { clientRequestId: previous.requestId, replay: true, ...versionOf(previous.expectedRetryCount) };
  }
  const requestId = createClientRequestId();
  persist(key, { fingerprint: mark, requestId, ...version });
  return { clientRequestId: requestId, replay: false, ...version };
}

// Call after a confirmed successful response. A late receipt cannot clear a newer request.
export function completeNewsSubmission(draftKey, requestId) {
  if (!hasScope(draftKey) || !requestId) return;
  const key = storageKey(draftKey);
  if (read(key)?.requestId === requestId) persist(key, null);
}
