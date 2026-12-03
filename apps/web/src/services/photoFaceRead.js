// Overlay and tone readers share a request, but can leave independently.
export function createPhotoFaceRead(load) {
  const pending = new Map();
  const changed = new Set();
  let allChanged = false;

  function invalidate(ids) {
    if (!ids) {
      allChanged = true;
      changed.clear();
      for (const job of pending.values()) job.controller.abort();
      pending.clear();
      return;
    }
    for (const id of ids) {
      if (!allChanged) changed.add(id);
      pending.get(id)?.controller.abort();
      pending.delete(id);
    }
  }

  async function read(id, signal, embedded) {
    if (signal?.aborted) throw signal.reason;
    if (!allChanged && !changed.has(id)) {
      const faces = embedded?.(id);
      if (faces) return faces;
    }
    let job = pending.get(id);
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      const promise = load(id, controller.signal).finally(() => {
        if (pending.get(id)?.controller === controller) pending.delete(id);
      });
      job = { controller, promise, readers: 0 };
      pending.set(id, job);
    }
    job.readers++;
    return new Promise((resolve, reject) => {
      const shared = job.controller.signal;
      const obsolete = () => reject(shared.reason);
      const cancel = () => {
        reject(signal.reason);
        if (--job.readers === 0) job.controller.abort();
      };
      shared.addEventListener('abort', obsolete, { once: true });
      signal?.addEventListener('abort', cancel, { once: true });
      job.promise.then(resolve, reject).finally(() => {
        shared.removeEventListener('abort', obsolete);
        signal?.removeEventListener('abort', cancel);
      });
    });
  }
  return { invalidate, read };
}
