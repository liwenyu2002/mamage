export { videoCutFingerprint } from '../../../server/lib/editor_shared/videoCut.mjs';

export function videoRenderHistoryKey(userId, workspaceId, projectId) {
  if (userId == null || userId === '' || !projectId) return null;
  return 'mamage_video_renders_v1:' + JSON.stringify([String(userId), String(workspaceId || 'legacy'), String(projectId)]);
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
