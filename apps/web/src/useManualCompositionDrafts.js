import { useWechatDraftSnapshots } from './useWechatDraftSnapshots';
import { articleKey, hasWechatDraft, newArticleId, readDraftSnapshot, removeDraftSnapshot } from './utils/wechatDraftState';

function recoverable({ draft }) {
  return draft?.dirty || (hasWechatDraft(draft) && (!draft.openId || draft.v < 5));
}

// Each mounted editor writes its own recovery file, even if a tab was duplicated.
// A shared server file can have several independently recoverable local edits.
export function createManualDraftEditor(base) {
  if (!base) return null;
  const bookmark = base + ':active-manual';
  let initialId;
  try { initialId = sessionStorage.getItem(bookmark); } catch { /* The library can still list local drafts. */ }
  const initial = initialId && /^[a-z0-9-]+$/.test(initialId) ? readDraftSnapshot(articleKey(base, initialId)) : null;
  const candidate = initial && recoverable(initial) ? initial : readDraftSnapshot(base);
  let source = recoverable(candidate) ? candidate : null;
  let id = newArticleId();
  const remove = snapshot => {
    if (!removeDraftSnapshot(snapshot)) return false;
    if (snapshot.key !== base) {
      try { localStorage.removeItem(snapshot.key + ':history'); } catch { /* The draft itself was removed. */ }
    }
    return true;
  };
  return {
    base,
    get initial() { return source; },
    get historyKey() { return articleKey(base, id) + ':history'; },
    remove,
    select(snapshot) { source = snapshot; id = newArticleId(); },
    save(draft) {
      if (!draft.dirty) return;
      localStorage.setItem(articleKey(base, id), JSON.stringify({ ...draft, savedAt: Date.now() }));
      try { sessionStorage.setItem(bookmark, id); } catch { /* The draft is already in the library. */ }
      if (source) remove(source);
      source = null;
    },
    clear() {
      localStorage.removeItem(articleKey(base, id));
      try { localStorage.removeItem(articleKey(base, id) + ':history'); } catch { /* The draft itself was removed. */ }
      if (source) remove(source);
      try { sessionStorage.removeItem(bookmark); } catch { /* May be disabled. */ }
      source = null;
      id = newArticleId();
    },
  };
}

export function useManualCompositionDrafts(editor, visible) {
  const { snapshots, refresh } = useWechatDraftSnapshots(visible ? editor?.base : null);
  const drafts = snapshots.filter(recoverable).map(snapshot => ({
    key: snapshot.key, manual: snapshot, recovery: true, status: '本机排版草稿',
    name: snapshot.draft.title || snapshot.draft.openName || '未命名排版草稿', updatedAt: snapshot.draft.savedAt,
  }));
  return { drafts, refresh };
}
