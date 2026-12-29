import React from 'react';
import { mergePage } from './utils/mergePage';
import { isSearchScopeFailure } from './services/searchFailure';

const EMPTY = { items: [], page: 0, total: 0, hasMore: false, busy: false, error: '' };

export default function usePagedItems(loadPage, { enabled = true, delay = 0, keyOf } = {}) {
  // Reopening the same picker can reuse loadPage, but must invalidate the old callbacks.
  const query = React.useMemo(() => ({ loadPage, keyOf, enabled, delay }), [loadPage, keyOf, enabled, delay]);
  const [result, setResult] = React.useState(EMPTY);
  const active = React.useRef(null);
  const currentQuery = React.useRef(null);
  const load = React.useCallback(async (page, cursor) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    // Keep this query's rows visible until a successful first page replaces them.
    const request = { signal, page, cursor };
    setResult(previous => ({ ...(previous.owner === query ? previous : EMPTY), owner: query, request, busy: true, error: '',
      base: page === 1 ? [] : previous.items, edits: [] }));
    try {
      const response = await query.loadPage(page, signal, cursor);
      if (signal.aborted) return;
      setResult(previous => {
        if (signal.aborted || previous.request !== request) return previous;
        const incoming = mergePage(previous.base, response.list, query.keyOf);
        const items = previous.edits.reduce((list, edit) => edit(list), incoming);
        // Page-number queries need no cursor. Cursor queries must keep advancing.
        const cursors = cursor == null ? [] : [...previous.cursors, cursor];
        const { nextCursor } = response;
        const hasMore = Boolean(response.hasMore) && (cursor == null || (nextCursor != null && !cursors.includes(nextCursor)));
        return { owner: query, request, cursors, items, page, total: response.total ?? items.length,
          nextCursor, hasMore, busy: false, error: '' };
      });
    } catch (error) {
      if (signal.aborted) return;
      const message = error?.message || '加载失败，请重试';
      setResult(previous => {
        if (previous.request !== request) return previous;
        if (isSearchScopeFailure(error)) {
          return { ...EMPTY, owner: query, request: { signal, page: 1 }, error: message };
        }
        return { ...previous, base: undefined, edits: undefined, busy: false, error: message };
      });
    }
  }, [query]);

  React.useEffect(() => {
    if (!enabled) { setResult(EMPTY); return undefined; }
    const timer = delay ? setTimeout(() => load(1), delay) : undefined;
    currentQuery.current = { load, timer };
    if (!delay) load(1);
    return () => { clearTimeout(timer); currentQuery.current = null; active.current?.abort(); };
  }, [enabled, delay, load]);

  const { request, cursors, owner, ...current } = enabled && result.owner === query ? result : { ...EMPTY, busy: enabled };
  const loadNext = async () => {
    // A new read or query cleanup invalidates this cursor synchronously, before React renders busy.
    if (!request || request.signal.aborted || current.busy) return;
    if (current.error) return load(request.page, request.cursor);
    if (current.hasMore) return load(current.page + 1, current.nextCursor);
  };
  const updateItems = React.useCallback(transform => setResult(previous => previous.owner === query
    ? { ...previous, items: transform(previous.items),
      ...(previous.busy ? { edits: [...previous.edits, transform] } : {}) } : previous), [query]);
  // Async edits may finish after the user has already switched albums.
  const refresh = () => {
    if (currentQuery.current?.load !== load) return;
    clearTimeout(currentQuery.current.timer);
    return load(1);
  };
  return { ...current, updateItems, refresh, loadNext };
}
