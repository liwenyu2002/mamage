import React from 'react';
import { articleKey, localArticleIds, readDraftSnapshot } from './utils/wechatDraftState';

export function readWechatDraftSnapshots(base, extraKey) {
  if (!base) return [];
  try {
    const articles = localArticleIds(base, localStorage).map(id => ({ ...readDraftSnapshot(articleKey(base, id)), id }));
    return [readDraftSnapshot(base), ...articles, readDraftSnapshot(extraKey)].filter(snapshot => snapshot.draft);
  } catch { return []; }
}

// Scope lists to the active account and workspace, including during a scope change.
export function useWechatDraftSnapshots(base, extraKey) {
  const [list, setList] = React.useState(null);
  const refresh = React.useCallback(() => {
    setList({ base, extraKey, snapshots: readWechatDraftSnapshots(base, extraKey) });
  }, [base, extraKey]);
  React.useEffect(() => {
    if (!base) return undefined;
    let timer;
    const changed = event => {
      if (event.key && event.key !== base && event.key !== extraKey && !event.key.startsWith(base + ':article:')) return;
      clearTimeout(timer);
      timer = setTimeout(refresh, 100);
    };
    window.addEventListener('storage', changed);
    refresh();
    return () => { clearTimeout(timer); window.removeEventListener('storage', changed); };
  }, [base, extraKey, refresh]);
  return { snapshots: base && list?.base === base && list.extraKey === extraKey ? list.snapshots : [], refresh };
}
