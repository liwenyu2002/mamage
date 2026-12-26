export function videoCutFingerprint({ aspectRatio, clips, audioClips, captions, sources }) {
  const usedIds = new Set([...clips, ...audioClips].map(clip => clip.sourceId));
  const usedSources = sources.filter(source => usedIds.has(source.id))
    .map(({ id, assetId, productionPhotoId, name }) => ({ id, assetId, productionPhotoId, name }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const json = JSON.stringify([aspectRatio, clips, audioClips, captions, usedSources], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value);
  // Local comparison only. The render endpoint still checks the real project version.
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(json)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return hash.toString(16);
}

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
