import React from 'react';
import { mergePhotoSearchPage, normalizeSearchPhoto, searchPhotos } from './services/photoQueryService';
import { describeSearchFailure } from './services/searchFailure';

const idle = { list: [], phase: 'idle', page: 1, loading: false, total: null, hasMore: false, search: null, error: null };

// The caller memoizes the options for a submitted query and its workspace. Null suspends the search.
export default function usePhotoSearchResults(options) {
  const [result, setResult] = React.useState(idle);
  const active = React.useRef(null);
  const currentQuery = React.useRef(options);

  const load = React.useCallback(async function load(mode = 'strict', page = 1, previousPages = [], targetPage = page) {
    if (!options || currentQuery.current !== options) return;
    active.current?.controller.abort();
    const controller = new AbortController();
    const request = { controller, mode, targetPage };
    active.current = request;
    const initial = { ...idle, owner: options, signal: controller.signal, list: previousPages, previousPages, mode, page };
    setResult({ ...initial, hasMore: page > 1, loading: true, phase: 'starting' });
    // Stream snapshots reuse row objects, even when completion adds only metadata.
    // A new object with the same photo ID can carry updated evidence.
    let rawPage = [], normalizedPage = [], list = previousPages;
    const accept = (response, complete) => {
      if (controller.signal.aborted) return;
      if (complete && !response.hasMore) request.targetPage = page;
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
      const result = accept(response, true);
      if (page < targetPage && result?.hasMore && !result.signal.aborted) {
        return load(mode, page + 1, result.list, targetPage);
      }
      return result;
    } catch (cause) {
      if (controller.signal.aborted) return;
      const error = describeSearchFailure(cause);
      if (error.scopeChanged) request.targetPage = 1;
      setResult(old => ({ ...(error.scopeChanged ? { ...initial, list: [], previousPages: [], page: 1 } : old),
        loading: false, phase: 'error', hasMore: false, error }));
    }
  }, [options]);

  React.useEffect(() => {
    currentQuery.current = options;
    if (!options) setResult(idle);
    else void load();
    return () => { currentQuery.current = null; active.current?.controller.abort(); };
  }, [options, load]);

  const state = options && result.owner === options ? result : idle;
  const mode = state.mode ?? 'strict';
  const refresh = React.useCallback(async ({ keepLoadedPages = false } = {}) => {
    if (active.current && active.current.mode !== mode) return;
    // A second refresh can arrive while the first is still rebuilding page one.
    const targetPage = keepLoadedPages ? active.current?.targetPage ?? 1 : 1;
    await load(mode, 1, [], targetPage);
  }, [load, mode]);
  return { ...state, loading: Boolean(options) && (state === idle || state.loading),
    refresh, unconfirmed: state.mode === 'unconfirmed',
    setRelated: value => load(value ? 'related' : 'strict'),
    setUnconfirmed: value => load(value ? 'unconfirmed' : 'strict'),
    retry: () => {
      if (state.signal && !state.signal.aborted) {
        return load(mode, state.page, state.previousPages, active.current?.targetPage);
      }
    },
    loadMore: () => {
      if (!state.loading && state.hasMore && !state.signal.aborted) void load(state.mode, state.page + 1, state.list);
    } };
}
