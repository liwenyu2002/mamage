import { createClientRequestId } from './clientRequestId';

const legacyKey = draftKey => `mamage.news-submission.v1:${draftKey}`;
const unavailable = () => new Error('无法保存 AI 请求回执，未提交新任务。请检查浏览器存储后重试。');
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
    if (/^[a-f0-9]{16}$/.test(record?.fingerprint) && /^[a-zA-Z0-9_-]{8,100}$/.test(record?.requestId)) {
      return { fingerprint: record.fingerprint, requestId: record.requestId, ...versionOf(record.expectedRetryCount) };
    }
  } catch { /* Only the shared receipt is required for new submissions. */ }
  return null;
}

// Read and update in one cross-tab transaction. Resolve only after commit, so
// the caller never issues a fresh POST on an uncommitted request ID.
function updateReceipt(key, update) {
  if (!key) return Promise.reject(unavailable());
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open('mamage-ai-submissions', 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore('receipts');
    opening.onerror = opening.onblocked = () => reject(unavailable());
    opening.onsuccess = () => {
      const db = opening.result;
      const transaction = db.transaction('receipts', 'readwrite', { durability: 'strict' });
      transaction.oncomplete = () => { db.close(); resolve(result); };
      transaction.onabort = () => { db.close(); reject(unavailable()); };
      const store = transaction.objectStore('receipts');
      const reading = store.get(key);
      let result;
      reading.onsuccess = () => {
        try {
          const { record, value } = update(reading.result);
          result = value;
          if (record) store.put(record, key);
        } catch { transaction.abort(); }
      };
    };
  }).catch(() => { throw unavailable(); });
}

// A confirmation is tied to the request the user saw. A concurrent replacement
// must never be overwritten by a stale confirmation.
export async function prepareNewsSubmission(key, payload, { expectedRetryCount, knownReceipt, previousRequestId, replaceRequestId, confirmNew } = {}) {
  const mark = fingerprint(payload);
  const legacy = readLegacy(key);
  const prepare = confirmedId => updateReceipt(key, current => {
    const restored = previousRequestId && { fingerprint: mark, requestId: previousRequestId };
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
  });

  let result = await prepare();
  if (result.confirm && confirmNew?.()) result = await prepare(result.confirm);
  if (result.changed) throw new Error('AI 任务已在其他页面变更，请重新打开草稿。');
  return result.confirm ? null : result;
}

// Keep the last ID after acknowledgement so an older tab can still replay it.
export function completeNewsSubmission(key, requestId, receipt) {
  return updateReceipt(key, previous => ({
    record: previous?.requestId === requestId ? { ...previous, completed: true, receipt } : null,
  }));
}
