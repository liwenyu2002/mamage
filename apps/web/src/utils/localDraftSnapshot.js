export function readDraftSnapshot(key) {
  try {
    const raw = key ? localStorage.getItem(key) : null;
    return { key, raw, draft: raw ? JSON.parse(raw) : null };
  } catch { return { key, raw: null, draft: null }; }
}

export function removeDraftSnapshot(snapshot) {
  if (!snapshot?.raw || localStorage.getItem(snapshot.key) !== snapshot.raw) return false;
  localStorage.removeItem(snapshot.key);
  return true;
}
