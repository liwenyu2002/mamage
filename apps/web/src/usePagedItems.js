import React from 'react';
import { mergePage } from './utils/mergePage';

const EMPTY = { items: [], page: 0, total: 0, hasMore: false, busy: false, error: '' };

// loadPage identifies the current query. Never expose another query's rows during an input change.
export default function usePagedItems(loadPage, { enabled = true, delay = 0, keyOf } = {}) {
  const [result, setResult] = React.useState(EMPTY);
  const active = React.useRef(null);
  const load = React.useCallback(async (page, cursor) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setResult(previous => ({ ...(page === 1 ? EMPTY : previous), owner: loadPage, busy: true, error: '',
      base: page === 1 ? [] : previous.items, edits: [] }));
    try {
      const response = await loadPage(page, controller.signal, cursor);
      if (controller.signal.aborted) return;
      setResult(previous => {
        if (controller.signal.aborted || previous.owner !== loadPage) return previous;
        const incoming = mergePage(previous.base, response.list, keyOf);
        const items = previous.edits.reduce((list, edit) => edit(list), incoming);
        return { owner: loadPage, items, page, total: response.total ?? items.length,
          nextCursor: response.nextCursor, hasMore: Boolean(response.hasMore), busy: false, error: '' };
      });
    } catch (error) {
      if (!controller.signal.aborted) setResult(previous => ({ ...previous, base: undefined, edits: undefined, busy: false, error: error.message || '加载失败，请重试' }));
    }
  }, [loadPage, keyOf]);

  React.useEffect(() => {
    if (!enabled) { setResult(EMPTY); return undefined; }
    if (!delay) load(1);
    const timer = delay ? setTimeout(() => load(1), delay) : undefined;
    return () => { clearTimeout(timer); active.current?.abort(); };
  }, [enabled, delay, load]);

  const current = enabled && result.owner === loadPage ? result : { ...EMPTY, busy: enabled };
  const updateItems = React.useCallback(transform => setResult(previous => previous.owner === loadPage
    ? { ...previous, items: transform(previous.items),
      ...(previous.busy ? { edits: [...previous.edits, transform] } : {}) } : previous), [loadPage]);
  return { ...current, updateItems, refresh: () => load(1), loadNext: () => load(current.page + 1, current.nextCursor) };
}
