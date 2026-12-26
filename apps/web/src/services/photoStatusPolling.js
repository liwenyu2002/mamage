// The three background checks read the same photo detail. Keep their lifetimes album-local.
export const PHOTO_STATUS_POLICIES = {
  analysis: { initial: 900, interval: 1800, attempts: 45 },
  playback: { initial: 2500, interval: 4000, attempts: 450 },
  transcript: { initial: 350, interval: 5000, attempts: 360 },
};

export function createPhotoStatusPolling(loadPhoto, policies = PHOTO_STATUS_POLICIES) {
  const jobs = new Map();
  const waiting = new Map();
  const reading = new Map();
  let attached = false;

  function finishAttempt(job, photo, error) {
    if (jobs.get(job.key) !== job) return;
    const denied = error?.code === 'AUTH_SESSION_CHANGED' || [401, 403, 404].includes(Number(error?.status ?? error?.statusCode));
    let done = false;
    if (!error) {
      try { done = job.apply(photo); }
      catch (cause) { console.warn('[photoStatusPolling] Unable to apply photo status', job.key, cause); }
    }
    if (done || denied || job.attempts >= job.policy.attempts) {
      // Keep a denied/exhausted watch dormant: another photo updating the list must not restart it.
      if (done) jobs.delete(job.key);
      job.onEnd?.();
      return;
    }
    job.timer = setTimeout(() => enqueue(job), job.policy.interval);
  }

  async function read(id, batch) {
    const controller = new AbortController();
    batch.controller = controller;
    let photo, error;
    try {
      photo = await loadPhoto(id, { signal: controller.signal, timeoutMs: 12000 });
    } catch (cause) {
      error = cause;
    } finally {
      if (reading.get(id) === batch) reading.delete(id);
    }
    if (!controller.signal.aborted) {
      for (const job of batch.jobs) finishAttempt(job, photo, error);
    }
    drain();
  }

  function drain() {
    while (reading.size < 4 && waiting.size) {
      const [id, batch] = waiting.entries().next().value;
      waiting.delete(id);
      reading.set(id, batch);
      void read(id, batch);
    }
  }

  function enqueue(job) {
    if (jobs.get(job.key) !== job) return;
    job.attempts++;
    let batch = reading.get(job.id) || waiting.get(job.id);
    if (!batch) {
      batch = { jobs: new Set() };
      waiting.set(job.id, batch);
    }
    batch.jobs.add(job);
    drain();
  }

  function cancel(kind, id) {
    const key = kind + ':' + id;
    const job = jobs.get(key);
    if (!job) return;
    jobs.delete(key);
    clearTimeout(job.timer);
    const batch = reading.get(job.id) || waiting.get(job.id);
    if (!batch?.jobs.delete(job) || batch.jobs.size) return;
    waiting.delete(job.id);
    reading.delete(job.id);
    batch.controller?.abort();
    drain();
  }

  return {
    attach() {
      attached = true;
      return () => {
        attached = false;
        for (const job of jobs.values()) clearTimeout(job.timer);
        jobs.clear();
        waiting.clear();
        for (const batch of reading.values()) batch.controller.abort();
        reading.clear();
      };
    },
    start(kind, photoId, apply, onEnd) {
      const id = String(photoId ?? '').trim();
      const key = kind + ':' + id;
      if (!attached || !id || jobs.has(key)) return false;
      const job = { id, key, apply, onEnd, attempts: 0, policy: policies[kind] };
      jobs.set(key, job);
      job.timer = setTimeout(() => enqueue(job), job.policy.initial);
      return true;
    },
    cancel,
  };
}
