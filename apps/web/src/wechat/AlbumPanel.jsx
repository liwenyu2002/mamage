import React from 'react';
import useAlbumPages from '../useAlbumPages';
import { pickerPhoto } from './pickerPhoto';
import usePagedItems from '../usePagedItems';
import { fetchAlbumMediaPage } from '../services/albumMediaPage';
import { searchPhotos } from '../services/photoQueryService';
import { resolveAssetUrl } from '../services/request';
import { beginDrag } from './pointerDrag';
import './albumPanel.css';

const ALBUM_PAGE_SIZE = 20;
const PHOTO_PAGE_SIZE = 60;
const SEARCH_DEBOUNCE_MS = 300;

// 相册列表项：兼容 fetchProjectList 返回的 projectName/coverThumbUrl/coverUrl（见 mamage-server routes/projects.js GET /list）。
function normalizeAlbum(raw) {
  if (!raw) return null;
  const id = raw.id !== undefined && raw.id !== null ? String(raw.id) : '';
  if (!id) return null;
  const cover = raw.coverThumbUrl || raw.coverUrl || '';
  return {
    id,
    name: raw.projectName || raw.title || raw.name || '未命名相册',
    eventDate: raw.eventDate || '',
    coverThumbUrl: cover ? resolveAssetUrl(cover) : '',
  };
}

function formatEventDate(d) {
  if (!d) return '';
  const s = String(d);
  return s.length >= 10 ? s.slice(0, 10) : s;
}

function PageControls({ pages, emptyText }) {
  if (pages.busy) return <div className="wxc-alb-state" role="status">加载中…</div>;
  if (pages.error) return <div className="wxc-alb-state wxc-alb-state--error" role="alert">
    {pages.error}<button type="button" className="wxc-alb-retry-btn" onClick={pages.loadNext}>重试</button>
  </div>;
  if (pages.hasMore) return <button type="button" className="wxc-alb-loadmore" onClick={pages.loadNext}>加载更多</button>;
  return pages.items.length ? null : <div className="wxc-alb-state">{emptyText}</div>;
}

export default function AlbumPanel({ headers, onInsertPhoto, onToggleFavorite, favoritePhotoKeys }) {
  const [keyword, setKeyword] = React.useState('');
  const albumPages = useAlbumPages(keyword, { pageSize: ALBUM_PAGE_SIZE, headers });
  const albums = React.useMemo(() => albumPages.items.map(normalizeAlbum).filter(Boolean), [albumPages.items]);
  const [currentAlbum, setCurrentAlbum] = React.useState(null);
  const [photoQuery, setPhotoQuery] = React.useState('');
  const query = photoQuery.trim();
  const loadPhotos = React.useCallback(async (page, signal, cursor) => {
    const response = query
      ? await searchPhotos({ q: query, projectId: currentAlbum.id, mediaType: 'image', page, pageSize: PHOTO_PAGE_SIZE, signal, headers })
      : await fetchAlbumMediaPage(currentAlbum.id, { mediaType: 'image', limit: PHOTO_PAGE_SIZE, cursor, signal, headers });
    return { ...response, list: response.list.map(photo => pickerPhoto(photo, currentAlbum)).filter(Boolean) };
  }, [currentAlbum, query, headers]);
  const photoPages = usePagedItems(loadPhotos, { enabled: Boolean(currentAlbum), delay: query ? SEARCH_DEBOUNCE_MS : 0 });

  const openAlbum = album => {
    setPhotoQuery('');
    setCurrentAlbum(album);
  };

  const isFavPhoto = React.useCallback((photoId) => {
    if (!favoritePhotoKeys || typeof favoritePhotoKeys.has !== 'function') return false;
    return favoritePhotoKeys.has(String(photoId));
  }, [favoritePhotoKeys]);

  const handleStarClick = React.useCallback((e, photo) => {
    e.stopPropagation();
    onToggleFavorite(photo, !isFavPhoto(photo.id));
  }, [onToggleFavorite, isFavPhoto]);

  return (
    <div className="wxc-alb-panel">
      {!currentAlbum ? (
        <React.Fragment>
          <div className="wxc-alb-search">
            <input
              className="wxc-alb-search-input"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索相册名…"
            />
          </div>
          <div className="wxc-alb-list">
            {albums.map((album) => (
              <button type="button"
                key={album.id}
                className="wxc-alb-item"
                onClick={() => openAlbum(album)}
              >
                <div className={`wxc-alb-item-cover${album.coverThumbUrl ? '' : ' wxc-alb-item-cover--empty'}`}>
                  {album.coverThumbUrl ? (
                    <img src={album.coverThumbUrl} alt="" loading="lazy" draggable={false} />
                  ) : null}
                </div>
                <div className="wxc-alb-item-meta">
                  <div className="wxc-alb-item-name">{album.name}</div>
                  <div className="wxc-alb-item-date">{formatEventDate(album.eventDate)}</div>
                </div>
              </button>
            ))}
            <PageControls pages={albumPages} emptyText="没有找到相册" />
          </div>
        </React.Fragment>
      ) : (
        <React.Fragment>
          <div className="wxc-alb-toolbar">
            <button type="button" className="wxc-alb-back-btn" onClick={() => setCurrentAlbum(null)}>‹ 返回</button>
            <div className="wxc-alb-toolbar-title">{currentAlbum ? currentAlbum.name : ''}</div>
          </div>
          <div className="wxc-alb-photo-search">
            <input
              className="wxc-alb-photo-search-input"
              value={photoQuery}
              onChange={(e) => setPhotoQuery(e.target.value)}
              placeholder="相册内搜索…"
            />
          </div>
          <div className="wxc-alb-grid">
            {photoPages.items.map((photo) => {
              const fav = isFavPhoto(photo.id);
              return (
                <div key={photo.id} className="wxc-alb-photo">
                  <button type="button" className="wxc-alb-pick" aria-label={photo.description || `选择照片 ${photo.id}`}
                    onClick={() => onInsertPhoto(photo)}
                    onPointerDown={onToggleFavorite && (event => beginDrag(event, { kind: 'photo-item', data: photo, ghostLabel: photo.description || '照片' }))}
                    onDragStart={event => event.preventDefault()}>
                    <img className="wxc-alb-photo-img" src={photo.thumbUrl || photo.url}
                      alt="" loading="lazy" draggable={false} />
                  </button>
                  {onToggleFavorite && <button
                    type="button"
                    className={`wxc-alb-star${fav ? ' is-active' : ''}`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => handleStarClick(e, photo)}
                    aria-label={fav ? '取消收藏' : '收藏'}
                    title={fav ? '取消收藏' : '收藏'}
                  >
                    {fav ? '★' : '☆'}
                  </button>}
                </div>
              );
            })}
            <PageControls pages={photoPages} emptyText={query ? '没有找到匹配的照片' : '这个相册还没有照片'} />
          </div>
        </React.Fragment>
      )}
    </div>
  );
}
