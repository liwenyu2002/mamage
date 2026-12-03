import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import React from 'react';
import { Button } from './ui';
import SearchFeedback, { SearchScopeHeading, SearchCriteria, SearchEmpty, SearchFailure, SearchMatchEvidence, SearchResultThumbnail, SearchSkeleton } from './SearchFeedback';
import usePhotoSearchResults from './usePhotoSearchResults';
import './scopedPhotoSearch.css';

export default function ScopedPhotoSearch({ query, folder, scopeName, unitId, onOpen, children }) {
  const folderId = folder?.id;
  const options = React.useMemo(() => ({ q: query, folderId, headers: workspaceHeaders(unitId) }), [query, folderId, unitId]);
  const state = usePhotoSearchResults(options);
  const evidenceId = React.useId();

  return <section className="scoped-search" aria-label={folderId ? '文件夹智能检索结果' : '小组空间智能检索结果'} aria-busy={state.loading}>
    <SearchScopeHeading title={folder?.name || scopeName || '小组空间'} total={state.total}
      description={folder?.kind === 'smart' ? '符合智能文件夹规则的相册' : folderId ? '本文件夹及子文件夹' : '当前小组'} />
    {children}
    <SearchCriteria search={state.search} />
    <SearchFeedback search={state.search} loading={state.loading} phase={state.phase} found={state.list.length} displayedTotal={state.total}
      onRefresh={state.refresh} onRelated={() => state.setRelated(true)} onStrict={() => state.setRelated(false)} />
    <SearchFailure error={state.error} onRetry={state.retry} />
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
      onClick={state.loadMore}>加载更多</Button></div>}
  </section>;
}
