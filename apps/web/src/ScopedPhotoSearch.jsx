import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import React from 'react';
import { Button } from './ui';
import SearchFeedback, { SearchScopeHeading, SearchCriteria, SearchEmpty, SearchFailure, PhotoSearchResult, SearchSkeleton } from './SearchFeedback';
import usePhotoSearchResults from './usePhotoSearchResults';
import { navigate } from './utils/navigation';
import './scopedPhotoSearch.css';

export default function ScopedPhotoSearch({ query, folder, scopeName, unitId, onOpen, children }) {
  const folderId = folder?.id;
  const options = React.useMemo(() => ({ q: query, folderId, headers: workspaceHeaders(unitId) }), [query, folderId, unitId]);
  const state = usePhotoSearchResults(options);

  return <section className="scoped-search" aria-label={folderId ? '文件夹智能检索结果' : '小组空间智能检索结果'} aria-busy={state.loading}>
    <SearchScopeHeading title={folder?.name || scopeName || '小组空间'} total={state.total}
      description={folder?.kind === 'smart' ? '符合智能文件夹规则的相册' : folderId ? '本文件夹及子文件夹' : '当前小组'} />
    {children}
    {!state.loading && <SearchCriteria search={state.search} />}
    <SearchFeedback search={state.search} loading={state.loading} phase={state.phase} found={state.list.length} displayedTotal={state.total}
      unconfirmed={state.unconfirmed} onUnconfirmed={() => state.setUnconfirmed(true)}
      onRefresh={state.refresh} onRelated={() => state.setRelated(true)} onStrict={() => state.setRelated(false)} />
    <SearchFailure error={state.error} onRetry={state.retry} />
    {state.loading && !state.list.length && <SearchSkeleton />}
    {!state.loading && !state.error && !state.list.length && <SearchEmpty search={state.search} unconfirmed={state.unconfirmed} scoped />}
    <div className="scoped-search-grid">{state.list.map((photo, index) =>
      <PhotoSearchResult key={photo.id} photo={photo} index={index} previewInAlbum workspaceId={unitId} onAlbum={navigate}
        onPreview={item => onOpen({ id:item.projectId }, { photoId:item.id, src:item.thumbUrl })} />
    )}</div>
    {state.hasMore && <div className="scoped-search-more"><Button disabled={state.loading} loading={state.loading}
      onClick={state.loadMore}>加载更多</Button></div>}
  </section>;
}
