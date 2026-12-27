import React from 'react';
import { Images } from 'lucide-react';
import SearchMatchText from './SearchMatchText';
import PhotoImage from './PhotoImage';
import { request, resolveAssetUrl } from './services/request';
import { isSearchScopeFailure } from './services/searchFailure';
import { Button } from './ui';
import useFocusAfterRender from './ui/useFocusAfterRender';
import useMaxWidth from './useMaxWidth';
import { useNavigationState } from './useNavigation';
import usePagedItems from './usePagedItems';
import { eventDateKey } from './utils/projectCalendar';
import ProjectCards from './ProjectCards';
import { pickProjectPreviewSrc, normalizeProjectCards } from './utils/projectPreviewPhotos';
import { parseRecordId } from './utils/recordId';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import './RelatedAlbums.css';

const LIMIT = 6;
const MAX_QUERY_LENGTH = 160;

function AlbumButton({ album, query, onOpenAlbum }) {
  const { id, coverUrl, eventDate, photoCount, matchLabel, snippet } = album;
  const descriptionId = React.useId();
  const name = album.name?.trim() || '未命名相册';
  const date = eventDateKey(eventDate);
  // Keep the actual hit in view even when the description is ellipsized.
  const text = snippet && snippet !== name ? snippet : '';
  const term = query.split(/[\s，、,]+/).find(word => word && text.toLowerCase().includes(word.toLowerCase()));
  const index = term ? text.toLowerCase().indexOf(term.toLowerCase()) : 0;
  const excerpt = index > 3 ? '…' + Array.from(text.slice(0, index)).slice(-2).join('') + text.slice(index) : text;
  const reason = [matchLabel, excerpt].filter(Boolean).join(' · ');
  const count = photoCount != null ? `共 ${photoCount} 张` : '';

  return <button type="button" className="related-albums__item" onClick={() => onOpenAlbum(id)}
    aria-label={name} aria-describedby={descriptionId} title={[name, date, snippet].filter(Boolean).join(' · ')}>
    <span className="related-albums__cover" aria-hidden="true">
      <PhotoImage src={resolveAssetUrl(pickProjectPreviewSrc(coverUrl))} alt="" loading="lazy" decoding="async"
        referrerPolicy="no-referrer" unavailable={<Images size={17} />} />
    </span>
    <span className="related-albums__copy">
      <strong>{name}</strong>
      <small id={descriptionId}>
        {reason && <span><SearchMatchText text={reason} term={term} /></span>}
        <span className="related-albums__meta">{[date, count].filter(Boolean).join('  ·  ')}</span>
      </small>
    </span>
  </button>;
}

function useRelatedAlbums(query, unitId) {
  const [denied, setDenied] = React.useState(false);
  const loadPage = React.useCallback(async (page, signal, offset) => {
    try {
      const data = await request('/api/projects/search', {
        data: { q: query, limit: LIMIT, offset }, headers: workspaceHeaders(unitId), signal, cache: 'no-store',
      });
      if (!Array.isArray(data?.albums)) throw new Error('未收到相册列表');
      const list = data.albums.filter(album => parseRecordId(album?.id));
      // Advance by rows read, even when usePagedItems merges overlapping album IDs.
      return { list, hasMore: list.length > 0 && data.hasMore, nextCursor: (offset ?? 0) + data.albums.length };
    } catch (error) {
      if (!signal.aborted && isSearchScopeFailure(error)) setDenied(true);
      throw error;
    }
  }, [query, unitId]);
  return usePagedItems(loadPage, { enabled: !denied });
}

function AlbumResults({ query, scope, onOpenAlbum, onHoverIntent }) {
  const [showGrid, setPreview] = useNavigationState('albumSearchPreview', false);
  const listId = React.useId();
  const focusAfterRender = useFocusAfterRender();
  const [expanded, setExpanded] = React.useState(false);
  const mobile = useMaxWidth(660);
  const compact = useMaxWidth(960);
  const columns = mobile ? 1 : compact ? 2 : 3;
  const { items: albums, hasMore, busy, error, loadNext, refresh } = useRelatedAlbums(query, scope.unitId);
  const cards = React.useMemo(() => showGrid ? normalizeProjectCards({ list: albums }, resolveAssetUrl) : [],
    [showGrid, albums]);

  async function loadMore(event) {
    if (busy) return;
    const button = event.currentTarget;
    await loadNext();
    if (document.activeElement === button) {
      focusAfterRender(() => {
        const next = document.getElementById(listId)?.children[albums.length];
        return showGrid ? next?.querySelector('button') : next;
      });
    }
  }

  if (!albums.length && !error) return null;
  if (!albums.length) return <div className="related-albums__more" role="alert">
    <span>相册暂时无法加载</span><Button size="small" onClick={refresh}>重试</Button>
  </div>;
  const visible = expanded || showGrid ? albums : albums.slice(0, columns);
  return <section className="related-albums" aria-label="相关相册" data-single={!showGrid && albums.length === 1 && !hasMore}>
    <div className="related-albums__heading">
      <h2><Images size={15} aria-hidden="true" />相关相册</h2>
      <small>{albums.length}{hasMore && '+'}</small>
      <Button theme="borderless" size="small" aria-pressed={showGrid}
        aria-controls={listId} onClick={() => setPreview(!showGrid)}>{showGrid ? '紧凑显示' : '预览相册'}</Button>
      {!showGrid && (albums.length > columns || hasMore) && <Button theme="borderless" size="small"
        aria-expanded={expanded} aria-controls={listId} aria-label={expanded ? '收起相关相册' : '展开更多相关相册'}
        onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '展开更多'}</Button>}
    </div>
    {showGrid ? <div className="app-search-project-results project-grid" id={listId} aria-busy={busy}>
      <ProjectCards items={cards} previewScope={scope} onOpen={onOpenAlbum} onHoverIntent={onHoverIntent} />
    </div> : <div className="related-albums__list" id={listId} aria-busy={busy}
      style={{ '--album-columns': columns }}>
      {visible.map(album => <AlbumButton key={album.id} album={album} query={query} onOpenAlbum={onOpenAlbum} />)}
    </div>}
    {(expanded || showGrid) && hasMore && <div className="related-albums__more">
      {error && <span role="alert">相册加载失败</span>}
      <Button theme="borderless" size="small" aria-controls={listId} aria-disabled={busy} onClick={loadMore}>
        {busy ? '加载中…' : error ? '重试加载更多相册' : '加载更多相册'}
      </Button>
    </div>}
  </section>;
}

export default function RelatedAlbums({ query, scope, onOpenAlbum, onHoverIntent }) {
  const q = query?.trim();
  if (!q || q.length > MAX_QUERY_LENGTH || !scope?.userId || scope.unitId === undefined) return null;
  // Remount before paint so neither results nor expansion cross a query or workspace change.
  const key = JSON.stringify([q, scope.userId, scope.organizationId, scope.unitId]);
  return <AlbumResults key={key} query={q} scope={scope} onOpenAlbum={onOpenAlbum} onHoverIntent={onHoverIntent} />;
}
