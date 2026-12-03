import React from 'react';
import { addFavorite, listFavorites, removeFavorite } from '../services/favoritesService';
import usePagedItems from '../usePagedItems';
import { Toast } from '../ui';

export default function useComposerFavorites(headers, showSnippets) {
  const readLibrary = React.useCallback((_page, signal) => listFavorites('styleBlock,photo', headers, { signal }), [headers]);
  const readSnippets = React.useCallback((_page, signal, cursor) => listFavorites('snippet', headers, { signal, cursor, limit: 8 }), [headers]);
  const library = usePagedItems(readLibrary);
  const snippets = usePagedItems(readSnippets, { enabled: showSnippets });
  const { updateItems: updateLibrary } = library;
  const { updateItems: updateSnippets } = snippets;
  const byKind = React.useMemo(() => ({
    styleBlock: library.items.filter(row => row.kind === 'styleBlock'),
    photo: library.items.filter(row => row.kind === 'photo'),
  }), [library.items]);

  const active = React.useRef(null);
  const [pending, setPending] = React.useState(new Set());
  React.useEffect(() => {
    active.current = new Set();
    setPending(new Set());
    return () => { active.current = null; };
  }, [headers]);

  const change = React.useCallback(async ({ kind, refKey, payload, id }, message) => {
    const operations = active.current, key = kind + ':' + refKey;
    if (!operations || operations.has(key)) return;
    operations.add(key);
    setPending(new Set(operations));
    try {
      let saved;
      if (id != null) {
        try { await removeFavorite(id, headers); }
        catch (error) { if (error.details?.code !== 4041) throw error; }
      } else {
        const result = await addFavorite({ kind, refKey, payload }, headers);
        saved = result?.favorite;
        if (!saved?.id) throw Error('收藏结果不完整');
      }
      if (active.current !== operations) return;
      const update = kind === 'snippet' ? updateSnippets : updateLibrary;
      update(rows => {
        if (!saved) return rows.filter(row => row.id !== id);
        return [saved, ...rows.filter(row => row.kind !== kind || String(row.refKey) !== String(refKey))];
      });
      if (message) Toast.success(message);
    } catch (error) {
      if (active.current !== operations) return;
      Toast.error(error.details?.code === 4134 ? '此类收藏已满，请先移除一项。'
        : error.status === 413 ? '选中内容过大，无法收藏' : id != null ? '取消收藏失败，请重试' : '收藏失败，请重试');
    } finally {
      operations.delete(key);
      if (active.current === operations) setPending(new Set(operations));
    }
  }, [headers, updateLibrary, updateSnippets]);

  return { byKind, library, snippets, change, isPending: (kind, refKey) => pending.has(kind + ':' + refKey) };
}
