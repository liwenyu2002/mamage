import { workspaceHeaders } from '../utils/workspaceHeaders.mjs';
import { request } from './request';
import { getToken, subscribeSessionChange, tabWorkspaceHeaders } from './sessionToken';

export const PROJECT_PREVIEW_LIMIT = 20;

const cache = new Map(), inFlight = new Map(), queue = [];
let active = 0, authToken, authWorkspace, epoch = 0;

function drain() {
  while (active < 3 && queue.length) {
    const next = queue.shift();
    active++;
    Promise.resolve().then(next.task).then(next.resolve, next.reject).finally(() => { active--; drain(); });
  }
}

function cancel(job, reason) {
  if (inFlight.get(job.key) === job) inFlight.delete(job.key);
  const index = queue.indexOf(job);
  if (index >= 0) {
    queue.splice(index, 1);
    job.reject(reason);
  }
  job.controller.abort(reason);
}

function refreshScope() {
  const token = getToken();
  const binding = tabWorkspaceHeaders(token);
  if (authToken !== token || authWorkspace !== binding) {
    const reason = new Error(authToken !== token ? 'PREVIEW_SESSION_CHANGED' : 'PREVIEW_WORKSPACE_CHANGED');
    authToken = token;
    authWorkspace = binding;
    epoch++;
    cache.clear();
    for (const job of inFlight.values()) cancel(job, reason);
  }
  return { token, binding };
}

subscribeSessionChange(refreshScope);

function subscribe(job, signal) {
  if (!signal) {
    job.keepAlive = true;
    return job.promise;
  }
  job.subscribers++;
  return new Promise((resolve, reject) => {
    const release = () => {
      signal.removeEventListener('abort', onAbort);
      job.subscribers--;
    };
    const onAbort = () => {
      release();
      reject(signal.reason);
      if (!job.subscribers && !job.keepAlive) cancel(job, signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    job.promise.then(value => {
      if (!signal.aborted) { release(); resolve(value); }
    }, error => {
      if (!signal.aborted) { release(); reject(error); }
    });
  });
}

export function fetchProjectPreviews(id, { scope, revision = '', allowLegacyFallback = true, signal } = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const { token, binding } = refreshScope();
  const currentEpoch = epoch;
  const headers = scope ? workspaceHeaders(scope.unitId) : binding;
  const unit = headers?.['x-mamage-unit-id'] || '';
  const key = `${epoch}:${scope?.userId || ''}:${scope?.organizationId || ''}:${unit}:${id}:${allowLegacyFallback}:${revision}`;
  const checkScope = () => {
    if (getToken() !== token) throw new Error('PREVIEW_SESSION_CHANGED');
    if (currentEpoch !== epoch || tabWorkspaceHeaders(token) !== binding) throw new Error('PREVIEW_WORKSPACE_CHANGED');
  };
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return Promise.resolve().then(() => {
    if (signal?.aborted) throw signal.reason;
    checkScope();
    return cached.list;
  });
  const existing = inFlight.get(key);
  if (existing) return subscribe(existing, signal);

  const controller = new AbortController();
  const check = () => {
    if (controller.signal.aborted) throw controller.signal.reason;
    checkScope();
  };
  const options = { timeoutMs: 8000, headers, signal: controller.signal };
  const job = { key, controller, subscribers: 0, keepAlive: false, async task() {
    check();
    try {
      return await request(`/api/projects/${encodeURIComponent(id)}/previews`, options);
    } catch (error) {
      check();
      if (!allowLegacyFallback || error.status !== 404) throw error;
      // Keep local frontends usable against a backend not yet upgraded.
      return request('/api/photos', { ...options,
        data: { projectId: id, limit: PROJECT_PREVIEW_LIMIT + 1, random: 1, mediaType: 'image' } });
    }
  } };
  job.promise = new Promise((resolve, reject) => {
    job.resolve = resolve;
    job.reject = reject;
  }).then(result => {
    check();
    const list = Array.isArray(result?.list) ? result.list : Array.isArray(result) ? result : [];
    cache.delete(key);
    cache.set(key, { list, expires: Date.now() + 30000 });
    while (cache.size > 120) cache.delete(cache.keys().next().value);
    return list;
  }).finally(() => { if (inFlight.get(key) === job) inFlight.delete(key); });
  inFlight.set(key, job);
  const subscription = subscribe(job, signal);
  queue.push(job);
  drain();
  return subscription;
}
