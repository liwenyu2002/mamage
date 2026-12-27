import React from 'react';
import { Button } from './ui';
import SearchFeedback, { SearchCriteria, SearchEmpty, PhotoSearchResult } from './SearchFeedback';
import { SearchFailure, SearchSkeleton } from './SearchStatus';

function mediaCountLabel(items, total) {
  const count = total || items.length;
  if (count > items.length && items.some(item => item.mediaType === 'video')) return count + ' 项影像';
  if (items.every(item => item.mediaType === 'video')) return count + ' 个视频';
  if (items.some(item => item.mediaType === 'video')) return count + ' 项影像';
  return count + ' 张照片';
}

export default function PhotoSearchResults({ state, query, scoped = false, demo, workspaceId, onPreview, onAlbum }) {
  const { list, loading, error, hasMore, total, search, phase, unconfirmed } = state;
  const photos = <div className={scoped ? 'scoped-search-grid' : 'app-photo-search-grid'}>
    {list.map((photo, index) => <PhotoSearchResult key={photo.id ?? index}
      photo={photo} index={index} previewInAlbum={scoped} demo={demo} workspaceId={workspaceId}
      onPreview={onPreview} onAlbum={onAlbum} />)}
  </div>;
  const more = hasMore && <div className={scoped ? 'scoped-search-more' : 'app-search-page__more'}>
    <Button disabled={loading} loading={loading} onClick={state.loadMore}>加载更多</Button>
  </div>;
  return <>
    {!loading && <SearchCriteria search={search} query={query} />}
    <SearchFeedback search={search} loading={loading} phase={phase} found={list.length}
      displayedTotal={scoped ? total : list.length} onRefresh={state.refresh}
      unconfirmed={unconfirmed} onUnconfirmed={() => state.setUnconfirmed(true)}
      onRelated={() => state.setRelated(true)} onStrict={() => state.setRelated(false)} />
    <SearchFailure error={error} onRetry={state.retry} />
    {loading && !list.length && <SearchSkeleton count={scoped ? 8 : 4} />}
    {!loading && !error && !list.length && <SearchEmpty search={search} unconfirmed={unconfirmed} scoped={scoped} />}
    {scoped ? <>{photos}{more}</> : list.length > 0 &&
      <section aria-labelledby={unconfirmed ? undefined : 'search-photos-title'}
        aria-label={unconfirmed ? '未确认照片列表' : undefined}>
        {!unconfirmed && <h2 id="search-photos-title">找到 {mediaCountLabel(list, total)}</h2>}
        {photos}{more}
      </section>}
  </>;
}
