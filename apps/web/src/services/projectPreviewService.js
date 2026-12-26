import { workspaceHeaders } from '../utils/workspaceHeaders.mjs';
import { request } from './request';
import { getToken, tabWorkspaceHeaders } from './sessionToken';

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

export function fetchProjectPreviews(id, { scope, revision = '', allowLegacyFallback = true } = {}) {
  const token = getToken();
  const binding = tabWorkspaceHeaders(token);
  if (authToken !== token || authWorkspace !== binding) {
    authToken = token;
    authWorkspace = binding;
    epoch++;
    cache.clear();
    inFlight.clear();
  }
  const currentEpoch = epoch;
  const checkScope = () => {
    if (getToken() !== token) throw new Error('PREVIEW_SESSION_CHANGED');
    if (currentEpoch !== epoch || tabWorkspaceHeaders(token) !== binding) throw new Error('PREVIEW_WORKSPACE_CHANGED');
  };
  const headers = scope ? workspaceHeaders(scope.unitId) : binding;
  const unit = headers?.['x-mamage-unit-id'] || '';
  const key = `${epoch}:${scope?.userId || ''}:${scope?.organizationId || ''}:${unit}:${id}:${allowLegacyFallback}:${revision}`;
  const cached = cache.get(key);
  if (cached && cached.expires > Date.now()) return Promise.resolve().then(() => {
    checkScope();
    return cached.list;
  });
  if (inFlight.has(key)) return inFlight.get(key);
  const promise = new Promise((resolve, reject) => {
    queue.push({ resolve, reject, task: () => {
      checkScope();
      return request(`/api/projects/${encodeURIComponent(id)}/previews`, {
        timeoutMs: 8000, headers,
      }).catch(error => {
        checkScope();
        if (!allowLegacyFallback || error.status !== 404) throw error;
        // Keep local frontends usable against a backend not yet upgraded.
        return request('/api/photos', { data: { projectId: id, limit: PROJECT_PREVIEW_LIMIT + 1, random: 1, mediaType: 'image' }, timeoutMs: 8000,
          headers });
      });
    } });
    drain();
  }).then(result => {
    checkScope();
    const list = Array.isArray(result?.list) ? result.list : Array.isArray(result) ? result : [];
    cache.delete(key);
    cache.set(key, { list, expires: Date.now() + 30000 });
    while (cache.size > 120) cache.delete(cache.keys().next().value);
    return list;
  }).finally(() => { if (inFlight.get(key) === promise) inFlight.delete(key); });
  inFlight.set(key, promise);
  return promise;
}
