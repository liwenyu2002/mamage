export { videoCutFingerprint } from '../../../server/lib/editor_shared/videoCut.mjs';

export function videoRenderHistoryKey(userId, workspaceId, projectId) {
  if (userId == null || userId === '' || !projectId) return null;
  return 'mamage_video_renders_v1:' + JSON.stringify([String(userId), String(workspaceId || 'legacy'), String(projectId)]);
}

export function isActiveVideoRender(job) {
  return job?.status === 'queued' || job?.status === 'running';
}

// A pointer only. The scoped job endpoint must confirm ownership and status.
export function readActiveVideoRender(key) {
  if (!key) return null;
  try {
    const id = localStorage.getItem(key + ':active');
    return /^[1-9]\d{0,19}$/.test(id) ? id : null;
  } catch { return null; }
}

export function rememberActiveVideoRender(key, job) {
  if (!key || !isActiveVideoRender(job) || !/^[1-9]\d{0,19}$/.test(job.id)) return;
  try { localStorage.setItem(key + ':active', String(job.id)); } catch { /* Continue polling in this editor. */ }
}

export function forgetActiveVideoRender(key, id) {
  // Another tab may already have submitted the next export.
  if (readActiveVideoRender(key) !== String(id)) return;
  try { localStorage.removeItem(key + ':active'); } catch { /* Revalidate on reopen. */ }
}

export function readVideoRenderHistory(key) {
  if (!key) return [];
  try {
    const history = JSON.parse(localStorage.getItem(key));
    return Array.isArray(history) ? history.filter(entry => entry?.id && entry?.version && entry?.fingerprint) : [];
  } catch {
    return [];
  }
}

export function rememberVideoRender(key, entry, current) {
  const entries = new Map([...readVideoRenderHistory(key), ...current, entry].map(item => [item.id, item]));
  const history = [...entries.values()];
  if (key) {
    try { localStorage.setItem(key, JSON.stringify(history)); } catch { /* Keep the history available in this editor. */ }
  }
  return history;
}
