import React from 'react';
import { mergePhotoSearchPage, normalizeSearchPhoto, searchPhotos } from './services/photoQueryService';
import { describeSearchFailure } from './services/searchFailure';

const idle = { list: [], phase: 'idle', page: 1, loading: false, total: null, hasMore: false, search: null, error: null };

// The caller memoizes the options for a submitted query and its workspace. Null suspends the search.
export default function usePhotoSearchResults(options) {
  const [result, setResult] = React.useState(idle);
  const active = React.useRef(null);
  const currentQuery = React.useRef(options);

  const load = React.useCallback(async (mode = 'strict', page = 1, previousPages = []) => {
    if (!options || currentQuery.current !== options) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const initial = { ...idle, owner: options, signal: controller.signal, list: previousPages, previousPages, mode, page };
    setResult({ ...initial, hasMore: page > 1, loading: true, phase: 'starting' });
    // Stream snapshots reuse row objects, even when completion adds only metadata.
    // A new object with the same photo ID can carry updated evidence.
    let rawPage = [], normalizedPage = [], list = previousPages;
    const accept = (response, complete) => {
      if (controller.signal.aborted) return;
      const rows = response.list;
      if (rows.length !== rawPage.length || rows.some((row, index) => row !== rawPage[index])) {
        normalizedPage = rows.map((row, index) => row === rawPage[index] ? normalizedPage[index] : normalizeSearchPhoto(row));
        rawPage = rows;
        list = mergePhotoSearchPage(previousPages, normalizedPage);
      }
      const next = { ...initial, list, total: response.total ?? null, hasMore: complete ? Boolean(response.hasMore) : page > 1,
        search: response.search || null, phase: complete ? 'complete' : 'receiving', loading: !complete };
      setResult(next);
      return next;
    };
    try {
      const response = await searchPhotos({ pageSize: 24, ...options, page, related: mode === 'related',
        unconfirmed: mode === 'unconfirmed', signal: controller.signal,
        onProgress: event => {
          if (controller.signal.aborted) return;
          if (event.type === 'results') accept(event.data, false);
          else if (event.type === 'status') setResult(old => ({ ...old, phase: event.phase, search: event.search || old.search }));
        } });
      return accept(response, true);
    } catch (cause) {
      if (controller.signal.aborted) return;
      const error = describeSearchFailure(cause);
      setResult(old => ({ ...(error.scopeChanged ? { ...initial, list: [], previousPages: [], page: 1 } : old),
        loading: false, phase: 'error', hasMore: false, error }));
    }
  }, [options]);

  React.useEffect(() => {
    currentQuery.current = options;
    if (!options) setResult(idle);
    else void load();
    return () => { currentQuery.current = null; active.current?.abort(); };
  }, [options, load]);

  const state = options && result.owner === options ? result : idle;
  const refresh = React.useCallback(async ({ keepLoadedPages = false } = {}) => {
    let result = await load(state.mode);
    for (let page = 2; keepLoadedPages && page <= state.page && result?.hasMore && !result.signal.aborted; page++) {
      result = await load(state.mode, page, result.list);
    }
  }, [load, state.mode, state.page]);
  return { ...state, loading: Boolean(options) && (state === idle || state.loading),
    refresh, unconfirmed: state.mode === 'unconfirmed',
    setRelated: value => load(value ? 'related' : 'strict'),
    setUnconfirmed: value => load(value ? 'unconfirmed' : 'strict'),
    retry: () => load(state.mode, state.page, state.previousPages),
    loadMore: () => {
      if (!state.loading && state.hasMore && !state.signal.aborted) void load(state.mode, state.page + 1, state.list);
    } };
}
