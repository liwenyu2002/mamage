// A readwrite transaction is the admission boundary across tabs, including on
// HTTP where Web Locks may not exist. Store only opaque scope and request IDs.
const unavailable = () => Object.assign(new Error('无法核对其他标签页的上传，请启用浏览器存储后重试'), {
  code: 'PHOTO_UPLOAD_COORDINATION_UNAVAILABLE',
});

export function updatePhotoUploadAdmission(key, update) {
  return new Promise((resolve, reject) => {
    let database, transaction, records, retired, result, changed;
    let settled = false;
    const timeout = setTimeout(() => finish(false), 4000);
    function finish(committed) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (!committed) {
        try { transaction?.abort(); } catch { /* It may already have aborted. */ }
      }
      database?.close();
      if (committed) resolve({ records, retired, result, changed });
      else reject(unavailable());
    }
    try {
      const opening = globalThis.indexedDB.open('mamage-photo-upload-admission', 1);
      opening.onerror = opening.onblocked = () => finish(false);
      opening.onupgradeneeded = () => {
        if (settled) { opening.transaction.abort(); opening.result.close(); return; }
        database = opening.result;
        transaction = opening.transaction;
        database.createObjectStore('pending');
      };
      opening.onsuccess = () => {
        database = opening.result;
        if (settled) { database.close(); return; }
        try {
          transaction = database.transaction('pending', 'readwrite');
          transaction.onabort = transaction.onerror = () => finish(false);
          transaction.oncomplete = () => finish(true);
          const store = transaction.objectStore('pending');
          const retiredKey = key + ':retired';
          const read = store.get(key);
          const readRetired = store.get(retiredKey);
          readRetired.onsuccess = () => {
            if (settled) return;
            try {
              records = new Map(read.result);
              retired = new Map(readRetired.result);
              const outcome = update(records, retired);
              result = outcome?.result;
              changed = Boolean(outcome?.changed || outcome?.retiredChanged);
              // Replace even an empty registry. Some webviews allow record writes
              // but deny delete. Pending removals and terminal marks commit together.
              if (outcome?.changed) store.put([...records], key);
              if (outcome?.retiredChanged) store.put([...retired], retiredKey);
            } catch { finish(false); }
          };
        } catch { finish(false); }
      };
    } catch { finish(false); }
  });
}
