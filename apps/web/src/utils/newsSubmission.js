import { createClientRequestId } from './clientRequestId';

const legacyKey = draftKey => `mamage.news-submission.v1:${draftKey}`;
const unavailable = () => new Error('无法保存 AI 请求回执，未提交新任务。请检查浏览器存储后重试。');
const isRequestId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(value);
const versionOf = value => Number.isSafeInteger(value) && value >= 0 ? { expectedRetryCount: value } : {};

function fingerprint(payload) {
  const json = JSON.stringify(payload, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
  if (json === undefined) throw new TypeError('Expected a JSON submission payload');

  // This is a local equality hint. The server still validates the actual request hash.
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(json)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

function readLegacy(key) {
  try {
    const record = JSON.parse(sessionStorage.getItem(legacyKey(key)));
    if (typeof record?.fingerprint === 'string' && /^[a-f0-9]{16}$/.test(record.fingerprint) && isRequestId(record.requestId)) {
      return { fingerprint: record.fingerprint, requestId: record.requestId, ...versionOf(record.expectedRetryCount) };
    }
  } catch { /* Only the shared receipt is required for new submissions. */ }
  return null;
}

// Read and update in one cross-tab transaction. Resolve only after commit, so
// the caller never issues a fresh POST on an uncommitted request ID.
function updateReceipt(key, update, signal) {
  if (!key || signal?.aborted) return Promise.reject(unavailable());
  return new Promise((resolve, reject) => {
    let db, transaction, result;
    let finished = false;

    const fail = () => finish(false);
    function finish(committed) {
      if (finished) return;
      finished = true;
      globalThis.removeEventListener?.('pagehide', fail);
      signal?.removeEventListener('abort', fail);
      if (!committed) {
        try { transaction?.abort(); } catch { /* Already committed or aborted. */ }
      }
      if (db) {
        db.onversionchange = db.onclose = null;
        db.close();
      }
      if (committed) resolve(result);
      else reject(unavailable());
    }

    globalThis.addEventListener?.('pagehide', fail);
    signal?.addEventListener('abort', fail, { once: true });
    try {
      const opening = globalThis.indexedDB.open('mamage-ai-submissions', 1);
      opening.onblocked = opening.onerror = fail;
      opening.onupgradeneeded = () => {
        if (finished) {
          // An open request cannot be cancelled. Abort a late schema upgrade.
          try { opening.transaction.abort(); } catch { /* Already inactive. */ }
          opening.result.close();
          return;
        }
        db = opening.result;
        transaction = opening.transaction;
        try { db.createObjectStore('receipts'); } catch { fail(); }
      };
      opening.onsuccess = () => {
        const connection = opening.result;
        if (finished) {
          connection.close();
          return;
        }
        db = connection;
        db.onversionchange = db.onclose = fail;
        try {
          transaction = db.transaction('receipts', 'readwrite', { durability: 'strict' });
          transaction.oncomplete = () => finish(true);
          transaction.onerror = transaction.onabort = fail;
          const store = transaction.objectStore('receipts');
          const reading = store.get(key);
          reading.onsuccess = () => {
            if (finished) return;
            try {
              const { record, value } = update(reading.result);
              result = value;
              if (record) store.put(record, key);
            } catch { fail(); }
          };
        } catch { fail(); }
      };
    } catch { fail(); }
  });
}

// A confirmation is tied to the request the user saw. A concurrent replacement
// must never be overwritten by a stale confirmation.
export async function prepareNewsSubmission(key, payload, { expectedRetryCount, knownReceipt, previousRequestId, replaceRequestId, confirmNew, signal } = {}) {
  if (signal?.aborted) throw unavailable();
  const mark = fingerprint(payload);
  const legacy = readLegacy(key);
  const prepare = confirmedId => updateReceipt(key, current => {
    const restored = isRequestId(previousRequestId) && { fingerprint: mark, requestId: previousRequestId };
    const previous = current || legacy || restored;
    if (replaceRequestId && previous?.requestId !== replaceRequestId) return { value: { changed: true } };
    if (previous && previous.requestId !== confirmedId) {
      const same = previous.fingerprint === mark;
      const knownComplete = previous.completed && knownReceipt != null &&
        String(previous.receipt) === String(knownReceipt);
      const nextRetry = previous.completed && Number.isSafeInteger(expectedRetryCount) &&
        expectedRetryCount > (previous.expectedRetryCount ?? -1);
      if (replaceRequestId || !same || knownComplete || nextRetry) {
        return { record: current ? null : previous, value: { confirm: previous.requestId } };
      }
      return { record: current ? null : previous, value: {
        clientRequestId: previous.requestId, replay: true, ...versionOf(previous.expectedRetryCount),
      } };
    }
    const requestId = createClientRequestId();
    const record = { fingerprint: mark, requestId, ...versionOf(expectedRetryCount) };
    return { record, value: { clientRequestId: requestId, replay: false, ...versionOf(expectedRetryCount) } };
  }, signal);

  let result = await prepare();
  if (result.confirm && confirmNew?.()) result = await prepare(result.confirm);
  if (result.changed) throw new Error('AI 任务已在其他页面变更，请重新打开草稿。');
  return result.confirm ? null : result;
}

// Keep the last ID after acknowledgement so an older tab can still replay it.
export function completeNewsSubmission(key, requestId, receipt, { signal } = {}) {
  const numericReceipt = Number.isSafeInteger(receipt) && receipt > 0 ||
    typeof receipt === 'string' && /^[1-9]\d{0,19}$/.test(receipt);
  if (!isRequestId(requestId) || (!numericReceipt && receipt !== requestId)) return Promise.reject(unavailable());
  return updateReceipt(key, previous => ({
    record: previous?.requestId === requestId ? { ...previous, completed: true, receipt } : null,
  }), signal);
}
