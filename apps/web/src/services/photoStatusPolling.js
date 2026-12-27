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
  // A result only ever fans out to the few kinds for this id. Never scan
  // the album's other pending uploads (including dormant watches).
  const kinds = Object.keys(policies);
  let attached = false;

  function finishAttempt(job, photo, error, denied, now) {
    if (job.ended || jobs.get(job.key) !== job) return;
    clearTimeout(job.timer);
    // A faster sibling refreshes this snapshot too. Charge at most one
    // attempt per interval so a 1.8s check cannot exhaust a 5s watch.
    if (job.budgetAt == null || now >= job.budgetAt) {
      job.attempts++;
      job.budgetAt = now + job.policy.interval;
    }
    let done = false;
    if (!error) {
      try { done = job.apply(photo); }
      catch (cause) { console.warn('[photoStatusPolling] Unable to apply photo status', job.key, cause); }
    }
    if (done || denied || job.attempts >= job.policy.attempts) {
      // Keep a denied/exhausted watch dormant: another photo updating the list must not restart it.
      job.ended = true;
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
      const now = Date.now();
      const denied = error?.code === 'AUTH_SESSION_CHANGED' || [401, 403, 404].includes(Number(error?.status ?? error?.statusCode));
      // Even watches whose initial delay has not elapsed see fresh data
      // or an access loss. A transient failure affects only due checks.
      for (const kind of kinds) {
        const job = jobs.get(kind + ':' + id);
        if (job && (!error || denied || batch.jobs.has(job))) finishAttempt(job, photo, error, denied, now);
      }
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
    if (job.ended || jobs.get(job.key) !== job) return;
    // This watch's own timer fired. Only sibling results need the interval
    // guard, since Date.now() can still be just short of the deadline.
    job.budgetAt = null;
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
