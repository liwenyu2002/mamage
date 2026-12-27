import { normalizeTimelineSections, getPhotoTimelineSectionId, getPhotoTimelineSectionLabel } from './utils/albumTimeline';
import { getMediaKind, isImageUrl, mergePhotoPage, parsePhotoId } from './utils/photoMedia';
import React from 'react';
import { resolveAssetUrl, rewriteMediaUrlsDeep } from './services/request';
import {
  fetchPublicShare, preparePublicShareDownload, publicShareUnavailableMessage,
  PUBLIC_SHARE_DOWNLOAD_LIMIT_MESSAGE, PUBLIC_SHARE_DOWNLOAD_MAX_ITEMS,
} from './services/shareService';
import { Checkbox } from './components/liquid-glass/controls/Checkbox';
import { GlassButton } from './components/liquid-glass/glass-button';
import { GlassButtonGroup, GlassButtonGroupItem, GlassButtonGroupText } from './components/liquid-glass/glass-button-group';
import { GlassCard } from './components/liquid-glass/glass-card';
import { GlassTabs } from './components/liquid-glass/glass-tabs';
import {
  IconChevronLeft, IconChevronRight, IconClose, IconDownload,
  IconFaceScan, IconGridView, IconMasonryView,
} from './ui/icons';
import './ShareView.css';
import { loadPublicShare, usePublicShare } from './usePublicShare';
import useNavigation from './useNavigation';
import useMediaViewerDialog from './useMediaViewerDialog';
import { navigate, goBack, withoutParams, openMediaRoute, closeMediaRoute } from './utils/navigation';

const FindMeModal = React.lazy(() => import('./FindMeModal'));
const FolderShareBrowser = React.lazy(() => import('./SharedFolderView').then(module => ({ default: module.FolderShareBrowser })));
const galleryLayouts = [
  { value: 'grid', label: '', 'aria-label': '宫格视图', icon: <IconGridView aria-hidden="true" /> },
  { value: 'masonry', label: '', 'aria-label': '瀑布流视图', icon: <IconMasonryView aria-hidden="true" /> },
];

function ShareNavigation({ onBack, backLabel = '返回图库', onFindMe }) {
  const brand = <span className="share-brand">MaMage <span>公开分享</span></span>;
  return <nav className="share-nav" aria-label="公开分享导航">
    {onBack || onFindMe ? <GlassButtonGroup className="share-nav-content" aria-label="分享操作" size="lg" material="clear">
      {onBack ? <GlassButtonGroupItem className="share-back" onClick={onBack} aria-label={backLabel}>
        <IconChevronLeft aria-hidden="true" /><span>{backLabel}</span>
      </GlassButtonGroupItem> : <span />}
      {brand}
      {onFindMe ? <GlassButtonGroupItem className="share-findme" onClick={onFindMe}>
        <IconFaceScan aria-hidden="true" />拍照找我
      </GlassButtonGroupItem> : <span />}
    </GlassButtonGroup> : <GlassCard className="share-nav-brand-only">{brand}</GlassCard>}
  </nav>;
}

function formatDate(v) {
  const date = new Date(v);
  if (Number.isNaN(date.getTime())) return String(v || '');
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' }).format(date);
}

export default function ShareView(props) {
  return props.share?.folder ? <PublicFolderView {...props} /> : <AlbumShareView {...props} />;
}

function PublicFolderView({ share, onBack }) {
  const route = useNavigation();
  const projectId = new URL(route.url, window.location.origin).searchParams.get('projectId');
  const code = share.shareCode || share.code;
  const [folder, setFolder] = React.useState(share.folder);
  const [unavailableMessage, setUnavailableMessage] = React.useState('');
  const [refreshFailed, setRefreshFailed] = React.useState(false);
  const refreshFolder = React.useRef(null);
  React.useEffect(() => {
    if (projectId || unavailableMessage) return undefined;
    let controller;
    const refresh = async () => {
      if (document.hidden || controller) return;
      const current = new AbortController();
      controller = current;
      try {
        const next = await loadPublicShare(code, null, current.signal);
        if (current.signal.aborted) return;
        if (next.folder) { setFolder(next.folder); setRefreshFailed(false); }
        else if (next.error === 'LOAD_FAILED' || !next.error) setRefreshFailed(true);
        else setUnavailableMessage(next.message || publicShareUnavailableMessage(next.error));
      } catch { if (!current.signal.aborted) setRefreshFailed(true); }
      finally { controller = undefined; }
    };
    refreshFolder.current = refresh;
    const timer = setInterval(refresh, 30000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      refreshFolder.current = null;
      controller?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [code, projectId, unavailableMessage]);
  if (unavailableMessage) return <main className="share-page"><div className="desktop-load-state" role="alert">
    <p>{unavailableMessage}</p><GlassButton onClick={onBack} pull={false}>返回图库</GlassButton>
  </div></main>;
  if (projectId) return <PublicFolderAlbum key={projectId} code={code} projectId={projectId}
    onShareUnavailable={setUnavailableMessage} />;
  return <main className="share-page"><div className="share-page-inner"><ShareNavigation />
    {refreshFailed && <p className="share-refresh-status" role="status"><span>暂时无法刷新，正在显示上次加载的文件夹。</span>
      <GlassButton size="sm" pull={false} onClick={() => refreshFolder.current?.()}>重新加载</GlassButton></p>}
    <React.Suspense fallback={<p role="status">正在打开共享文件夹…</p>}><FolderShareBrowser data={folder} onOpen={item => {
      const url = new URL(window.location.href); url.searchParams.set('projectId', String(item.id)); navigate(url);
    }} onBack={onBack || (() => { window.location.href = '/'; })} /></React.Suspense>
  </div></main>;
}

function PublicFolderAlbum({ code, projectId, onShareUnavailable }) {
  const { result, reload } = usePublicShare(code, projectId);
  const back = () => goBack(withoutParams(window.location.href, ['projectId', 'previewId']));
  const error = result?.error;
  React.useLayoutEffect(() => {
    if (error === 'REVOKED' || error === 'EXPIRED') onShareUnavailable(publicShareUnavailableMessage(error));
  }, [error, onShareUnavailable]);
  if (!result) return <main className="share-page"><p className="share-page-loading" role="status">正在加载相册…</p></main>;
  return <AlbumShareView share={result} onRetry={reload} onBack={back} backLabel="返回文件夹"
    onShareUnavailable={onShareUnavailable} />;
}

const photoKey = (photo, index) => String(photo?.id || photo?.photoId || photo?.photo_id || `index-${index}`);

const thumbFor = photo => {
  if (!photo || typeof photo === 'string') return resolveAssetUrl(photo);
  return resolveAssetUrl(photo.thumbUrl || photo.thumb || photo.thumbnail || photo.url || photo.imageUrl || photo.src || photo.fileUrl || photo);
};

const originalFor = photo => {
  if (!photo || typeof photo === 'string') return resolveAssetUrl(photo);
  return resolveAssetUrl(photo.url || photo.originalUrl || photo.original || photo.full || photo.large || photo.imageUrl || photo.src || photo.fileUrl || photo);
};

// 旧分享数据没有原图时，保留高清副本作为下载回退。
const publicDownloadFor = photo => resolveAssetUrl(photo?.publicDownloadUrl || photo?.public_download_url || photo?.webDownloadUrl || '');
const posterFor = photo => {
  const poster = photo?.thumbUrl || photo?.thumb || photo?.thumbnail;
  return poster && getMediaKind(poster) !== 'video' ? resolveAssetUrl(poster) : null;
};
const playbackFor = photo => {
  const source = photo?.playbackUrl || photo?.playback_url || originalFor(photo);
  if (!source || isImageUrl(source)) return null;
  const url = resolveAssetUrl(source);
  return url === posterFor(photo) ? null : url;
};
function canDownloadPhoto(photo) {
  if (typeof photo?.downloadAvailable === 'boolean') return photo.downloadAvailable;
  if (getMediaKind(photo) === 'video') return Boolean(playbackFor(photo));
  const preview = posterFor(photo);
  const original = originalFor(photo);
  const rendition = publicDownloadFor(photo);
  return Boolean(original && original !== preview || rendition && rendition !== preview);
}

async function recheckDownloadPhotos(code, projectId, ids, signal) {
  const checked = new Map();
  let index = 0;
  let failed = false;
  async function checkNext() {
    while (index < ids.length && !failed && !signal.aborted) {
      const photoId = ids[index++];
      try {
        const response = await fetchPublicShare(code, { projectId, photoId, limit: 1, signal });
        if (response.status === 404 && response.data?.error === 'PHOTO_NOT_FOUND') {
          checked.set(String(photoId), null);
          continue;
        }
        const rows = response.data?.photos;
        if (!response.ok || !Array.isArray(rows) || rows.some(photo => photoKey(photo) !== String(photoId))) {
          throw Object.assign(new Error('无法核对所选作品'), { status: response.status, code: response.data?.error });
        }
        checked.set(String(photoId), rows.length ? rewriteMediaUrlsDeep(rows[0]) : null);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, ids.length) }, checkNext));
  return checked;
}

const SharePhotoCard = React.memo(function SharePhotoCard({
  item, masonry, single, timelineSections, selecting, checked, disabled, onSelect, onOpen,
}) {
  const { photo, idx, id } = item;
  const sectionLabel = timelineSections ? getPhotoTimelineSectionLabel(photo, timelineSections) : '';
  const isVideo = getMediaKind(photo) === 'video';
  const image = isVideo ? posterFor(photo) : thumbFor(photo);
  const itemName = `第 ${idx + 1} 张${isVideo ? '视频' : '照片'}`;
  const Tag = selecting ? 'div' : 'button';
  return (
    <Tag className={`share-photo${masonry ? ' is-masonry' : ''}${single ? ' is-single' : ''}${checked ? ' is-selected' : ''}`}
      {...(selecting ? { onClick: event => {
        if (!disabled && !event.target.closest('[role="checkbox"]')) onSelect(id, !checked);
      } } : { type: 'button', onClick: () => onOpen(id), 'aria-label': `查看${itemName}` })}>
      {image ? (
        <img src={image} alt={photo?.title || photo?.description || ''}
          loading={idx < 4 ? 'eager' : 'lazy'} decoding="async" />
      ) : <span className="share-photo-placeholder">{isVideo ? '视频暂无封面' : '照片暂不可用'}</span>}
      {isVideo && <span className="share-photo-play" aria-hidden="true">▶</span>}
      {sectionLabel && <span className="share-photo-section">{sectionLabel}</span>}
      {selecting && <Checkbox className="share-photo-check" ariaLabel={`选择${itemName}`}
        checked={checked} disabled={disabled} size="lg" onChange={next => onSelect(id, next)} />}
    </Tag>
  );
});

function downloadFile(url, filename = '') {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function useSharedPhotoDetail(code, projectId, photoId, onUnavailable) {
  const [detail, setDetail] = React.useState(null);
  const [attempt, retry] = React.useReducer(value => value + 1, 0);
  React.useEffect(() => {
    setDetail(null);
    if (!code || !parsePhotoId(photoId)) return undefined;
    const controller = new AbortController();
    (async () => {
      try {
        const response = await fetchPublicShare(code, { projectId, photoId, limit: 1, signal: controller.signal });
        if (controller.signal.aborted) return;
        if ([404, 410].includes(response.status)) { onUnavailable(response.status, response.data?.error); return; }
        if (!response.ok) throw new Error();
        const photo = response.data?.photos?.find(item => photoKey(item) === photoId);
        setDetail({ id: photoId, photo: photo && rewriteMediaUrlsDeep(photo) });
      } catch {
        if (!controller.signal.aborted) setDetail({ id: photoId, failed: true });
      }
    })();
    return () => controller.abort();
  }, [code, projectId, photoId, attempt, onUnavailable]);
  return { detail: detail?.id === photoId ? detail : null, retry };
}

function AlbumShareView({ share = {}, onBack, onRetry, backLabel = '返回图库', onShareUnavailable }) {
  const route = useNavigation();
  const [viewMode, setViewMode] = React.useState('grid');
  const shareCode = share.shareCode || share.code || '';
  const [photos, setPhotos] = React.useState(() => (
    Array.isArray(share.photos) ? share.photos : (Array.isArray(share.images) ? share.images : [])
  ));
  const pageSize = Number(share.limit) || 100;
  const [hasMore, setHasMore] = React.useState(() => Boolean(shareCode && (share.hasMore ?? photos.length >= pageSize)));
  const pageLocation = React.useRef({ cursor: share.nextCursor, offset: photos.length });
  const [moreLoading, setMoreLoading] = React.useState(false);
  const [moreError, setMoreError] = React.useState('');
  const [selectedIds, setSelectedIds] = React.useState(null);
  const [downloadPending, setDownloadPending] = React.useState(false);
  const [downloadError, setDownloadError] = React.useState('');
  const [downloadQuality, setDownloadQuality] = React.useState('');
  const selectionButton = React.useRef(null);
  const selectAllButton = React.useRef(null);
  const downloadRequest = React.useRef(null);
  const selecting = selectedIds !== null;
  const cancelPendingDownload = React.useCallback(() => {
    const pending = downloadRequest.current;
    if (!pending) return;
    downloadRequest.current = null;
    pending.abort();
    setDownloadPending(false);
  }, []);
  React.useLayoutEffect(() => {
    window.addEventListener('pagehide', cancelPendingDownload);
    return () => {
      window.removeEventListener('pagehide', cancelPendingDownload);
      downloadRequest.current?.abort();
      downloadRequest.current = null;
    };
  }, [cancelPendingDownload]);

  const creatorName = share.creatorName
    || share.sharedBy
    || share.owner
    || share.creator
    || share.shareBy
    || (share.photos && share.photos[0] && share.photos[0].photographerName)
    || '分享者';
  const expiresAtField = share.expiresAt;
  const remainingSec = share.remainingSeconds;
  const [linkUnavailable, setLinkUnavailable] = React.useState('');
  const markLinkUnavailable = React.useCallback((status, code) => {
    const message = publicShareUnavailableMessage(code || (status === 404 ? 'NOT_FOUND' : null));
    if (status === 410 && onShareUnavailable) onShareUnavailable(message);
    else setLinkUnavailable(message);
  }, [onShareUnavailable]);
  const isUnavailable = !!(linkUnavailable || share && (
    share.error
    || (typeof share.message === 'string' && /过期/.test(share.message))
  ));
  React.useLayoutEffect(() => {
    if (isUnavailable) cancelPendingDownload();
  }, [isUnavailable, cancelPendingDownload]);
  const unavailableTitle = share.error === 'LOAD_FAILED' ? '暂时无法打开分享'
    : share.error === 'NOT_FOUND' ? '分享链接不存在' : share.error === 'FORBIDDEN' ? '分享链接不可访问' : '分享链接已失效';
  const title = share.title || share.projectName
    || (share.project && (share.project.title || share.project.name)) || '照片分享';

  const loadMore = async () => {
    if (!shareCode || !hasMore || moreLoading || downloadRequest.current) return;
    setMoreLoading(true);
    setMoreError('');
    try {
      const response = await fetchPublicShare(shareCode, {
        limit: pageSize, ...pageLocation.current, projectId: share.projectId, includeTimeline: false,
      });
      if ([404, 410].includes(response.status)) { markLinkUnavailable(response.status, response.data?.error); return; }
      if (!response.ok) throw new Error('加载失败，请重试');
      const data = rewriteMediaUrlsDeep(response.data);
      const next = Array.isArray(data.photos) ? data.photos : [];
      pageLocation.current = { cursor: data.nextCursor, offset: pageLocation.current.offset + next.length };
      setPhotos(current => mergePhotoPage(current, next, photoKey));
      setHasMore(data.hasMore ?? next.length >= pageSize);
    } catch (err) {
      setMoreError(err?.message || '加载失败，请重试');
    } finally {
      setMoreLoading(false);
    }
  };

  const { galleryItems, galleryIds, selectableIds } = React.useMemo(() => {
    const galleryIds = [];
    const selectableIds = new Set();
    const galleryItems = photos.map((photo, idx) => {
      const id = photoKey(photo, idx);
      galleryIds.push(id);
      if (parsePhotoId(id) && canDownloadPhoto(photo)) selectableIds.add(id);
      return { photo, idx, id };
    });
    return { galleryItems, galleryIds, selectableIds };
  }, [photos]);
  // 分页可能更新已加载的作品，在绘制前清掉失效勾选。
  React.useLayoutEffect(() => {
    setSelectedIds(current => {
      if (!current?.size) return current;
      let next = current;
      for (const id of current) {
        if (selectableIds.has(id)) continue;
        if (next === current) next = new Set(current);
        next.delete(id);
      }
      return next;
    });
  }, [selectableIds]);
  const allSelected = selectableIds.size > 0 && selectedIds?.size === selectableIds.size;
  const overDownloadLimit = selectedIds?.size > PUBLIC_SHARE_DOWNLOAD_MAX_ITEMS;
  const downloadNotice = overDownloadLimit ? PUBLIC_SHARE_DOWNLOAD_LIMIT_MESSAGE : downloadError;

  const sectionData = share.timelineSections || share.timeline_sections;
  const timelineSections = React.useMemo(() => normalizeTimelineSections(sectionData), [sectionData]);
  const timelineGroups = React.useMemo(() => {
    if (!timelineSections.length && !galleryItems.some(({ photo }) =>
      getPhotoTimelineSectionId(photo) || getPhotoTimelineSectionLabel(photo, timelineSections))) return [];
    const groups = timelineSections.map((section) => ({ ...section, items: [] }));
    const byId = new Map(groups.filter((section) => section.id).map((section) => [String(section.id), section]));
    const byName = new Map(groups.map((section) => [String(section.name), section]));
    const dynamicGroups = [];
    const ungrouped = { id: '', key: '__uncategorized__', name: '未归类', sectionTime: '', sortOrder: 999999, items: [] };
    galleryItems.forEach(item => {
      const { photo } = item;
      const sectionId = getPhotoTimelineSectionId(photo);
      const label = getPhotoTimelineSectionLabel(photo, timelineSections);
      let group = sectionId ? byId.get(sectionId) : null;
      if (!group && label) group = byName.get(label);
      if (!group && label) {
        group = { id: '', key: `dynamic:${label}`, name: label, sectionTime: '', sortOrder: dynamicGroups.length, items: [] };
        dynamicGroups.push(group);
        byName.set(label, group);
      }
      (group || ungrouped).items.push(item);
    });
    return [
      ...groups.filter((group) => group.items.length),
      ...dynamicGroups.filter((group) => group.items.length),
      ...(ungrouped.items.length ? [ungrouped] : []),
    ];
  }, [galleryItems, timelineSections]);

  const previewId = new URL(route.url, window.location.origin).searchParams.get('previewId');
  React.useEffect(() => {
    setDownloadError('');
    setDownloadQuality('');
  }, [previewId]);
  const galleryIndex = previewId ? galleryIds.indexOf(previewId) : -1;
  const viewerVisible = Boolean(previewId) && !isUnavailable;
  const { detail, retry } = useSharedPhotoDetail(shareCode, share.projectId,
    viewerVisible && galleryIndex < 0 ? previewId : null, markLinkUnavailable);
  const viewerPhoto = galleryIndex >= 0 ? photos[galleryIndex] : detail?.photo;
  const [matchIds, setMatchIds] = React.useState(null);
  const fromMatches = Boolean(matchIds?.includes(previewId));
  const sequence = fromMatches ? matchIds : galleryIndex >= 0 ? galleryIds : [previewId];
  const navPos = sequence.indexOf(previewId);
  const navTotal = sequence.length;
  React.useEffect(() => {
    if (viewerVisible) openMediaRoute(previewId, 'previewId');
    else setMatchIds(null);
  }, [previewId, viewerVisible]);
  const [viewerShowOriginalMap, setViewerShowOriginalMap] = React.useState({});
  const [videoErrorMap, setVideoErrorMap] = React.useState({});

  // 沉浸式查看器的手机交互：滑动翻页 + 轻点切换顶/底栏
  const [svChrome, setSvChrome] = React.useState(true);
  const openViewer = React.useCallback(id => {
    setMatchIds(null); setSvChrome(true);
    openMediaRoute(id, 'previewId');
  }, []);
  const svTouchRef = React.useRef(null);
  const svSwipedRef = React.useRef(false);
  const svTouchStart = (e) => {
    const t = e.touches && e.touches[0];
    if (t) svTouchRef.current = { x: t.clientX, y: t.clientY };
  };
  const svTouchEnd = (e) => {
    const s = svTouchRef.current;
    svTouchRef.current = null;
    const t = e.changedTouches && e.changedTouches[0];
    if (!s || !t) return;
    const dx = t.clientX - s.x;
    const dy = t.clientY - s.y;
    if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      svSwipedRef.current = true;
      window.setTimeout(() => { svSwipedRef.current = false; }, 400);
      if (dx < 0) viewerNext(); else viewerPrev();
    }
  };
  const setPhotoSelected = React.useCallback((id, checked) => {
    setDownloadError('');
    setDownloadQuality('');
    setSelectedIds(current => {
      if (!current || current.has(id) === checked) return current;
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const startSelection = () => {
    setDownloadPending(false);
    setSelectedIds(new Set());
    requestAnimationFrame(() => selectAllButton.current?.focus());
  };
  const endSelection = () => {
    cancelPendingDownload();
    setSelectedIds(null);
    setDownloadError('');
    setDownloadQuality('');
    requestAnimationFrame(() => selectionButton.current?.focus());
  };
  const downloadPhotos = async (ids, recoverSelection = false) => {
    if (isUnavailable || !shareCode || !ids.length || downloadRequest.current) return;
    const controller = new AbortController();
    downloadRequest.current = controller;
    setDownloadPending(true);
    setDownloadError('');
    setDownloadQuality('');
    try {
      const { url, highQualityCount } = await preparePublicShareDownload(shareCode, ids, share.projectId, controller.signal);
      if (!controller.signal.aborted) {
        if (highQualityCount) setDownloadQuality(ids.length === 1 ? '原图缺失，本次下载高清版。'
          : `${highQualityCount} 项原图缺失，压缩包中已标记为高清版。`);
        downloadFile(url);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error?.status === 410 || error?.status === 404 && error?.code === 'NOT_FOUND') {
          markLinkUnavailable(error.status, error.code);
        } else if (recoverSelection && error?.code === 'PHOTO_NOT_FOUND') {
          try {
            const checked = await recheckDownloadPhotos(shareCode, share.projectId, ids, controller.signal);
            if (controller.signal.aborted) return;
            const removed = new Set([...checked].filter(([, photo]) => !photo || !canDownloadPhoto(photo)).map(([id]) => id));
            setPhotos(current => current.flatMap((photo, index) => {
              const id = photoKey(photo, index);
              return checked.has(id) ? checked.get(id) || [] : photo;
            }));
            setSelectedIds(current => current && new Set([...current].filter(id => !removed.has(id))));
            const remaining = ids.length - removed.size;
            if (!removed.size) setDownloadError('已重新核对所选作品，请再次点击下载。');
            else if (remaining) setDownloadError(`部分作品已移出分享或不可下载（${removed.size} 项）。已保留其余 ${remaining} 项，请核对后再次点击下载。`);
            else setDownloadError(`所选 ${removed.size} 项作品已移出分享或不可下载，请重新选择。`);
          } catch (cause) {
            if (controller.signal.aborted) return;
            if (cause?.status === 410 || cause?.status === 404 && cause?.code === 'NOT_FOUND') {
              markLinkUnavailable(cause.status, cause.code);
            } else {
              setDownloadError('暂时无法核对所选作品，已保留原选择，请重试。');
            }
          }
        } else {
          setDownloadError(error?.status === 408 ? '准备下载超时，请重试。' : error?.message || '暂时无法下载，请重试。');
        }
      }
    } finally {
      if (downloadRequest.current === controller) {
        downloadRequest.current = null;
        controller.abort();
        setDownloadPending(false);
      }
    }
  };
  const downloadSelection = () => {
    if (!selectedIds?.size || overDownloadLimit || moreLoading) return;
    void downloadPhotos(galleryIds.filter(id => selectedIds.has(id) && selectableIds.has(id)).map(parsePhotoId), true);
  };

  // 拍照找我（公开分享页,分享码鉴权）：命中照片 → 打开查看器,且翻页限定在命中集合内(按相似度顺序)
  const [findMeOpen, setFindMeOpen] = React.useState(false);
  const handleFindMePick = (match, allMatches) => {
    if (!match?.photoId) return;
    setMatchIds(allMatches.map(item => String(item.photoId)));
    setFindMeOpen(false); setSvChrome(true);
    openMediaRoute(match.photoId, 'previewId');
  };
  const closeViewer = React.useCallback(() => closeMediaRoute('previewId'), []);
  const moveViewer = step => {
    const id = sequence[navPos + step];
    if (id != null) openMediaRoute(id, 'previewId');
  };
  const viewerPrev = () => moveViewer(-1);
  const viewerNext = () => moveViewer(1);

  const { dialogRef, closeButtonRef } = useMediaViewerDialog(viewerVisible, closeViewer, moveViewer);

  React.useEffect(() => {
    if (!viewerVisible) return undefined;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previous; };
  }, [viewerVisible]);

  const expiryHint = Number.isFinite(remainingSec) && remainingSec <= 7 * 86400
    ? remainingSec >= 86400 ? `剩余 ${Math.ceil(remainingSec / 86400)} 天`
      : remainingSec >= 3600 ? `剩余 ${Math.ceil(remainingSec / 3600)} 小时`
        : '即将过期'
    : '';

  const renderGallery = (items, grouped = false) => (
    <div className={`share-gallery-${viewMode}${photos.length === 1 ? ' is-single' : ''}`}>
      {items.map(item => {
        const selectable = selecting && selectableIds.has(item.id);
        return <SharePhotoCard key={item.id} item={item} masonry={viewMode === 'masonry'}
          single={photos.length === 1} timelineSections={grouped ? null : timelineSections}
          selecting={selecting} checked={selectable && selectedIds.has(item.id)}
          disabled={!selectable || downloadPending} onSelect={setPhotoSelected} onOpen={openViewer} />;
      })}
    </div>
  );

  return (
    <main className="share-page">
      <div className="share-page-inner">
        <ShareNavigation onBack={onBack} backLabel={backLabel}
          onFindMe={!isUnavailable && shareCode && photos.length > 0 ? () => setFindMeOpen(true) : undefined} />

        <header className="share-heading">
          <div className="share-heading-main">
            <h1>{isUnavailable ? unavailableTitle : title}</h1>
            {!isUnavailable && share.note ? <p className="share-note">{share.note}</p> : null}
            {!isUnavailable ? (
              <div className="share-byline">
                <span>{creatorName} 分享</span>
                {share.organizationName ? <span>{share.organizationName}</span> : null}
                {share.createdAt ? <span>{formatDate(share.createdAt)} 创建</span> : null}
                {expiresAtField ? <span>有效至 {formatDate(expiresAtField)}</span>
                  : !Number.isFinite(remainingSec) ? <span>长期有效</span>
                    : !expiryHint && <span>剩余 {Math.ceil(remainingSec / 86400)} 天</span>}
                {expiryHint && <span className="share-expiry-hint">{expiryHint}</span>}
              </div>
            ) : (
              <div className="share-unavailable">
                <p className="share-unavailable-copy">{linkUnavailable || share.message || '此链接已过期或被撤销。'}</p>
                {share.error === 'LOAD_FAILED' ? (
                  <GlassButton pull={false} onClick={onRetry || (() => window.location.reload())}>重新加载</GlassButton>
                ) : null}
              </div>
            )}
          </div>
        </header>

        {!isUnavailable ? (
          <section className={`share-content${selecting ? ' is-selecting' : ''}`} aria-label="分享的照片和视频">
            <div className="share-gallery-toolbar">
              <strong>作品 <span>{photos.length}{hasMore ? '+' : ''}</span></strong>
              <div className="share-gallery-actions">
                {!selecting && shareCode && selectableIds.size > 0 && (
                  <GlassButton ref={selectionButton} pull={false} onClick={startSelection}>选择</GlassButton>
                )}
                {photos.length > 1 ? (
                  <GlassTabs className="share-layout-switch" aria-label="照片排列方式"
                    options={galleryLayouts} value={viewMode} onValueChange={setViewMode} />
                ) : null}
              </div>
            </div>
            {photos.length ? (
              timelineGroups.length ? (
                <div className="share-sections">
                  {timelineGroups.map((group) => (
                    <section className="share-section" key={group.key || group.name}>
                      <div className="share-section-heading">
                        <h2>{group.name}</h2>
                        {group.sectionTime ? <time>{group.sectionTime}</time> : null}
                        <span>{group.items.length} 张</span>
                      </div>
                      {renderGallery(group.items, true)}
                    </section>
                  ))}
                </div>
              ) : renderGallery(galleryItems)
            ) : <p className="share-empty">这个分享还没有照片。</p>}
            {hasMore ? (
              <div className="share-load-more">
                {moreError ? <span role="alert">{moreError}</span> : null}
                <GlassButton pull={false} onClick={() => { void loadMore(); }} disabled={moreLoading || downloadPending}>
                  {moreLoading ? '正在加载…' : '加载更多照片'}
                </GlassButton>
              </div>
            ) : null}
            {selecting && <div className="share-selection-dock">
              {downloadNotice && <p className="share-download-error" data-glass="readable" role="alert">{downloadNotice}</p>}
              <GlassButtonGroup className="share-selection-actions" aria-label="下载所选作品" material="clear" size="lg" tempo="quick">
                <GlassButtonGroupItem ref={selectAllButton} disabled={downloadPending}
                  onClick={() => { setDownloadError(''); setDownloadQuality(''); setSelectedIds(allSelected ? new Set() : selectableIds); }}>
                  {allSelected ? '清空' : hasMore ? '全选已加载' : '全选'}
                </GlassButtonGroupItem>
                <GlassButtonGroupText aria-live="polite">已选 {selectedIds.size} 项</GlassButtonGroupText>
                <GlassButtonGroupItem className="share-download-button"
                  disabled={!selectedIds.size || overDownloadLimit || moreLoading || downloadPending} onClick={downloadSelection}>
                  <IconDownload aria-hidden="true" />{downloadPending ? '准备中…' : '下载'}
                </GlassButtonGroupItem>
                <GlassButtonGroupItem onClick={endSelection}>完成</GlassButtonGroupItem>
              </GlassButtonGroup>
              {downloadQuality && <p className="share-download-error" data-glass="readable" role="status">{downloadQuality}</p>}
            </div>}
          </section>
        ) : null}

        {viewerVisible ? (() => {
          const p = viewerPhoto;
          const isVid = p && getMediaKind(p) === 'video';
          const playback = isVid && playbackFor(p);
          return (
            /* 沉浸式查看器（手机优先）：纯黑全屏图区 + 可隐藏的顶/底栏；左右滑动翻页,轻点切换栏 */
            <div ref={dialogRef} tabIndex={-1} className="sv-viewer" data-glass-theme="dark" role="dialog" aria-modal="true" aria-label="照片查看器">
              <div
                className="sv-stage"
                onTouchStart={svTouchStart}
                onTouchEnd={svTouchEnd}
                onClick={(e) => {
                  if (svSwipedRef.current) { svSwipedRef.current = false; return; }
                  if (e.target.tagName === 'VIDEO' || (e.target.closest && e.target.closest('button, a'))) return;
                  if (e.target === e.currentTarget) { closeViewer(); return; }
                  const w = window.innerWidth || 1;
                  if (e.clientX < w * 0.3) { viewerPrev(); return; }
                  if (e.clientX > w * 0.7) { viewerNext(); return; }
                  setSvChrome((v) => !v);
                }}
              >
                {!p ? (
                  <div className="sv-video-error" role="status">
                    {detail?.failed ? <>照片加载失败 <GlassButton size="sm" pull={false} onClick={retry}>重试</GlassButton></>
                      : detail || !parsePhotoId(previewId) || !shareCode ? '这张照片已移出分享或已删除' : '正在加载照片…'}
                  </div>
                ) : isVid ? (
                  !playback ? <div className="sv-video-error" role="status">暂无可播放的视频</div> : videoErrorMap[previewId] ? (
                    <div className="sv-video-error">该视频暂时无法在线播放（可能仍在转码或格式不受浏览器支持），可下载后观看。</div>
                  ) : (
                    <video
                      className="sv-media"
                      src={playback}
                      poster={posterFor(p) || undefined}
                      controls
                      playsInline
                      preload="metadata"
                      onError={() => setVideoErrorMap((m) => ({ ...m, [previewId]: true }))}
                    />
                  )
                ) : (
                  <img
                    className="sv-media"
                    src={viewerShowOriginalMap[previewId] ? originalFor(p) : thumbFor(p)}
                    alt={p.title || '照片'}
                    draggable={false}
                  />
                )}
              </div>

              <div className={`sv-bar sv-bar-top${svChrome ? '' : ' sv-bar-hidden'}`}>
                <GlassButton ref={closeButtonRef} className="sv-icon-button" pull={false} onClick={closeViewer} aria-label="关闭"><IconClose aria-hidden="true" /></GlassButton>
                <span className="sv-counter">{navPos + 1} / {navTotal}{fromMatches ? ' · 找我结果' : ''}</span>
                {p && !isVid ? (
                  <GlassButton pull={false}
                    onClick={() => setViewerShowOriginalMap((m) => ({ ...m, [previewId]: !m[previewId] }))}
                  >
                    {viewerShowOriginalMap[previewId] ? '缩略图' : '原图'}
                  </GlassButton>
                ) : <span className="sv-icon-button" aria-hidden="true" />}
              </div>

              <div className={`sv-bar sv-bar-bottom${svChrome ? '' : ' sv-bar-hidden'}`}>
                <div className="sv-meta">
                  {p?.title ? <div className="sv-title">{p.title}</div> : null}
                  {p?.description ? <div className="sv-desc">{p.description}</div> : null}
                  {downloadError && <div className="sv-desc" role="alert">{downloadError}</div>}
                  {downloadQuality && <div className="sv-desc" role="status">{downloadQuality}</div>}
                </div>
                <GlassButton pull={false} icon={<IconDownload aria-hidden="true" />} iconPosition="start"
                  disabled={!p || !canDownloadPhoto(p) || !parsePhotoId(previewId) || downloadPending}
                  onClick={() => { void downloadPhotos([parsePhotoId(previewId)]); }}>下载</GlassButton>
              </div>

              <GlassButton className="sv-nav sv-nav-left sv-icon-button" pull={false} onClick={viewerPrev} disabled={navPos <= 0} aria-label="上一张"><IconChevronLeft aria-hidden="true" /></GlassButton>
              <GlassButton className="sv-nav sv-nav-right sv-icon-button" pull={false} onClick={viewerNext} disabled={navPos >= navTotal - 1} aria-label="下一张"><IconChevronRight aria-hidden="true" /></GlassButton>
            </div>
          );
        })() : null}

        {findMeOpen && !isUnavailable && <React.Suspense fallback={<p role="status">正在打开拍照找我…</p>}><FindMeModal
          visible
          mode="share"
          shareCode={shareCode}
          projectId={share.projectId}
          onClose={() => setFindMeOpen(false)}
          onPickPhoto={handleFindMePick}
        /></React.Suspense>}
      </div>
    </main>
  );
}
