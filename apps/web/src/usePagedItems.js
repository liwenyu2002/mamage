import React from 'react';
import { mergePage } from './utils/mergePage';

const EMPTY = { items: [], page: 0, total: 0, hasMore: false, busy: false, error: '' };

// loadPage identifies the current query. Never expose another query's rows during an input change.
export default function usePagedItems(loadPage, { enabled = true, delay = 0, keyOf } = {}) {
  const [result, setResult] = React.useState(EMPTY);
  const active = React.useRef(null);
  const currentQuery = React.useRef(null);
  const load = React.useCallback(async (page, cursor) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setResult(previous => ({ ...(page === 1 ? EMPTY : previous), owner: loadPage, signal, busy: true, error: '',
      base: page === 1 ? [] : previous.items, edits: [] }));
    try {
      const response = await loadPage(page, signal, cursor);
      if (signal.aborted) return;
      setResult(previous => {
        if (signal.aborted || previous.owner !== loadPage) return previous;
        const incoming = mergePage(previous.base, response.list, keyOf);
        const items = previous.edits.reduce((list, edit) => edit(list), incoming);
        return { owner: loadPage, signal, items, page, total: response.total ?? items.length,
          nextCursor: response.nextCursor, hasMore: Boolean(response.hasMore), busy: false, error: '' };
      });
    } catch (error) {
      if (!signal.aborted) setResult(previous => ({ ...previous, base: undefined, edits: undefined, busy: false, error: error.message || '加载失败，请重试' }));
    }
  }, [loadPage, keyOf]);

  React.useEffect(() => {
    if (!enabled) { setResult(EMPTY); return undefined; }
    const timer = delay ? setTimeout(() => load(1), delay) : undefined;
    currentQuery.current = { load, timer };
    if (!delay) load(1);
    return () => { clearTimeout(timer); currentQuery.current = null; active.current?.abort(); };
  }, [enabled, delay, load]);

  const { signal, ...current } = enabled && result.owner === loadPage ? result : { ...EMPTY, busy: enabled };
  const loadNext = async () => {
    // A new read or query cleanup invalidates this cursor synchronously, before React renders busy.
    if (!signal || signal.aborted || current.busy || (!current.hasMore && !current.error)) return;
    return load(current.page + 1, current.nextCursor);
  };
  const updateItems = React.useCallback(transform => setResult(previous => previous.owner === loadPage
    ? { ...previous, items: transform(previous.items),
      ...(previous.busy ? { edits: [...previous.edits, transform] } : {}) } : previous), [loadPage]);
  // Async edits may finish after the user has already switched albums.
  const refresh = () => {
    if (currentQuery.current?.load !== load) return;
    clearTimeout(currentQuery.current.timer);
    return load(1);
  };
  return { ...current, updateItems, refresh, loadNext };
}
