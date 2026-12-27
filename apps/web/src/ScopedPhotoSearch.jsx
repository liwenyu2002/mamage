import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import React from 'react';
import { PhotoSearchResults } from './SearchStatus';
import usePhotoSearchResults from './usePhotoSearchResults';
import { navigate } from './utils/navigation';
import './scopedPhotoSearch.css';

function SearchScopeHeading({ title, description, total }) {
  return <div className="scoped-search-heading">
    <div><strong>{title}</strong>{description && <span>{description}</span>}</div>
    {Number.isFinite(total) && <span role="status">{total} 张结果</span>}
  </div>;
}

export default function ScopedPhotoSearch({ query, folder, scopeName, unitId, onOpen, children }) {
  const folderId = folder?.id;
  const options = React.useMemo(() => ({ q: query, folderId, headers: workspaceHeaders(unitId) }), [query, folderId, unitId]);
  const state = usePhotoSearchResults(options);

  return <section className="scoped-search" aria-label={folderId ? '文件夹智能检索结果' : '小组空间智能检索结果'} aria-busy={state.loading}>
    <SearchScopeHeading title={folder?.name || scopeName || '小组空间'} total={state.total}
      description={folder?.kind === 'smart' ? '符合智能文件夹规则的相册' : folderId ? '本文件夹及子文件夹' : '当前小组'} />
    {children}
    <PhotoSearchResults state={state} scoped workspaceId={unitId} onAlbum={navigate}
      onPreview={item => onOpen({ id: item.projectId }, { photoId: item.id, src: item.thumbUrl })} />
  </section>;
}
