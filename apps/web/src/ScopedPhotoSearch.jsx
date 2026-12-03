import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import React from 'react';
import { Button } from './ui';
import SearchFeedback, { SearchScopeHeading, SearchCriteria, SearchEmpty, SearchFailure, describeSearchFailure, SearchMatchEvidence, SearchResultThumbnail, SearchSkeleton } from './SearchFeedback';
import { mergePhotoSearchPage, normalizeSearchPhoto, searchPhotos } from './services/photoQueryService';
import './scopedPhotoSearch.css';

export default function ScopedPhotoSearch({ query, folder, scopeName, unitId, onOpen, children }) {
  const folderId = folder?.id;
  const [state, setState] = React.useState({ list: [], loading: true, phase: 'starting' });
  const [revision, refresh] = React.useReducer(value => value + 1, 0);
  const [related, setRelated] = React.useState(false);
  const requestRef = React.useRef(null);
  const evidenceId = React.useId();
  const load = React.useCallback(async (page = 1, base = []) => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const current = () => !controller.signal.aborted && requestRef.current === controller;
    setState({ list: base, previousPages: base, loading: true, phase: 'starting', page, search: null });
    const accept = response => {
      if (!current()) return;
      const list = mergePhotoSearchPage(base, response.list.map(normalizeSearchPhoto));
      setState(old => ({ ...old, list, total: response.total, hasMore: response.hasMore, search: response.search }));
    };
    try {
      const response = await searchPhotos({ q: query, folderId, page, pageSize: 24, smart: true, related,
        headers: workspaceHeaders(unitId), signal: controller.signal,
        onProgress: event => {
          if (!current()) return;
          if (event.type === 'results') { accept(event.data); setState(old => ({ ...old, phase: 'receiving' })); }
          else if (event.type === 'status') setState(old => ({ ...old, phase: event.phase, search: event.search || old.search }));
        } });
      if (!current()) return;
      accept(response);
      setState(old => ({ ...old, loading: false, phase: 'complete' }));
    } catch (error) {
      if (!current()) return;
      const failure = describeSearchFailure(error);
      setState(old => ({ ...old, ...(failure.scopeChanged ? { list: [], previousPages: [], page: 1, search: null, total: null } : {}), loading: false, phase: 'error', hasMore: false,
        error: failure }));
    }
  }, [query, folderId, unitId, related]);

  React.useEffect(() => {
    void load();
    return () => requestRef.current?.abort();
  }, [load, revision]);

  return <section className="scoped-search" aria-label={folderId ? '文件夹智能检索结果' : '小组空间智能检索结果'} aria-busy={state.loading}>
    <SearchScopeHeading title={folder?.name || scopeName || '小组空间'} total={state.total}
      description={folder?.kind === 'smart' ? '符合智能文件夹规则的相册' : folderId ? '本文件夹及子文件夹' : '当前小组'} />
    {children}
    <SearchCriteria search={state.search} />
    <SearchFeedback search={state.search} loading={state.loading} phase={state.phase} found={state.list.length} displayedTotal={state.total}
      onRefresh={refresh} onRelated={() => setRelated(true)} onStrict={() => setRelated(false)} />
    <SearchFailure error={state.error} onRetry={() => load(state.page, state.previousPages)} />
    {state.loading && !state.list.length && <SearchSkeleton />}
    {!state.loading && !state.error && !state.list.length && <SearchEmpty search={state.search} scoped />}
    <div className="scoped-search-grid">{state.list.map((photo, index) => <button type="button" key={photo.id}
      className="scoped-search-photo search-result-enter" style={{ '--search-order': index % 8 }}
      onClick={() => onOpen({ id: photo.projectId }, { photoId: photo.id, src: photo.thumbUrl })}
      aria-describedby={photo.matchEvidence ? `${evidenceId}-${photo.id}` : undefined}
      aria-label={`打开${photo.mediaType === 'video' ? '视频' : '照片'} ${photo.title || photo.id}`}>
      <div className="scoped-search-image"><SearchResultThumbnail photo={photo} /></div>
      <span className="scoped-search-photo-meta"><strong>{photo.projectName || '相册'}</strong>
        {photo.matchEvidence ? <SearchMatchEvidence id={`${evidenceId}-${photo.id}`} evidence={photo.matchEvidence} /> :
          <span>{photo.timelineSectionName || photo.photographerName || (photo.mediaType === 'video' ? '视频' : '照片')}</span>}</span>
    </button>)}</div>
    {state.hasMore && <div className="scoped-search-more"><Button disabled={state.loading} loading={state.loading}
      onClick={() => load((state.page || 1) + 1, state.list)}>加载更多</Button></div>}
  </section>;
}
