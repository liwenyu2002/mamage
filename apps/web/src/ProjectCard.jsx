// src/ProjectCard.jsx
import React from 'react';
import { fetchProjectPreviews, PROJECT_PREVIEW_LIMIT } from './services/projectPreviewService';
import { resolveAssetUrl } from './services/request';
import { pickProjectPreviewSrc as pickThumbSrc, projectPreviewSourceKey, findProjectPreviewPhotoId } from './utils/projectPreviewPhotos';
import { IconGridView, IconListView, IconSimilarStack, IconStar } from './ui/icons';
import { eventDateKey } from './utils/projectCalendar';
import CardSharingStatus from './CardSharingStatus';
import { cardSharingStatus, sharingStatusText } from './utils/sharingStatus';
import './ProjectCard.css';

const truncateText = (text, maxLength = 30) => {
  const safe = String(text || '');
  if (safe.length <= maxLength) return safe;
  return safe.substring(0, maxLength) + '...';
};

function ImportStatusBadge({ summary }) {
  if (!summary || summary.status === 'completed') return null;
  const { status, scanStatus } = summary;
  const done = Number(summary.doneCount) || 0;
  const discovered = Number(summary.discoveredCount) || 0;
  const total = Math.max(Number(summary.selectedCount) || 0, Number(summary.reportedTotal) || 0, discovered);
  const active = status === 'queued' || status === 'running';
  const label = status === 'queued' ? '等待转存'
    : status === 'running' ? (scanStatus === 'completed' ? '正在转存' : '正在解析')
      : status === 'paused' ? '转存已暂停'
        : status === 'completed_with_errors' ? (done ? '部分照片未转存' : '转存失败')
          : status === 'cancelled' ? '转存已停止' : null;
  if (!label) return null;
  const detail = status === 'running' && scanStatus !== 'completed'
    ? (discovered ? `已发现 ${discovered} 张` : '')
    : total ? `${done}/${total} 张` : (done ? `已转存 ${done} 张` : '');
  const showProgress = active && total > 0 && (scanStatus === 'completed' || Number(summary.reportedTotal) > 0);
  return (
    <div className={`project-card__import is-${status}`} aria-label={`${label}${detail ? `，${detail}` : ''}`}>
      <span className="project-card__import-dot" aria-hidden="true" />
      <span className="project-card__import-label">{label}</span>
      {detail ? <span className="project-card__import-count">{detail}</span> : null}
      {showProgress ? <span className="project-card__import-track" aria-hidden="true">
        <span style={{ width: `${Math.min(100, Math.round((done / total) * 100))}%` }} />
      </span> : null}
    </div>
  );
}

function ProjectCard({
  id,
  title,
  subtitle,
  date,
  eventDate,
  startDate,
  createdAt,
  updatedAt,
  description,
  originLabel,
  shareMeta,
  sharing,
  isShared,
  shareMode,
  count,
  pinned = false,
  images = [],
  cover = null,
  thumbnails = [],
  previewPhotos = [],
  previewSeeded = false,
  allowLegacyPreviewFallback = !previewSeeded,
  previewVersion = '',
  importStatus,
  previewScope,
  previewsEnabled = true,
  previewsOnIntent = false,
  selectionMode = false,
  onClick,
  onPreviewOpen,
  onHoverIntent,
}) {
  const main = cover || images[0];
  const resolvedMain = main ? resolveAssetUrl(pickThumbSrc(main)) : null;

  const normalizedImages = React.useMemo(() => (
    (Array.isArray(images) ? images : [])
      .map((it) => resolveAssetUrl(pickThumbSrc(it)))
      .filter(Boolean)
  ), [images]);
  const normalizedThumbnails = React.useMemo(() => (
    (Array.isArray(thumbnails) ? thumbnails : [])
      .map((it) => resolveAssetUrl(pickThumbSrc(it)))
      .filter(Boolean)
  ), [thumbnails]);

  const [loadedMap, setLoadedMap] = React.useState({});
  const [failedMap, setFailedMap] = React.useState({});
  const [hoverPreview, setHoverPreview] = React.useState(null);
  const [previewExpanded, setPreviewExpanded] = React.useState(false);
  const [previewResult, setPreviewResult] = React.useState(null);
  const [previewLoading, setPreviewLoading] = React.useState(false);
  const [failedPreviewKey, setFailedPreviewKey] = React.useState(null);
  const previewPointerInside = React.useRef(false);
  const thumbGridRef = React.useRef(null);
  const previewToggleRef = React.useRef(null);
  const restorePreviewFocus = React.useRef(null);
  const mediaId = React.useId();
  const markFailed = (src) => {
    if (!src) return;
    setFailedMap((prev) => (prev[src] ? prev : { ...prev, [src]: true }));
  };
  const [isVisible, setIsVisible] = React.useState(false);
  const cardRef = React.useRef(null);
  const emptyAlbum = count != null && Number(count) === 0;
  const canExtendSeed = previewSeeded && previewPhotos.length > 0 &&
    (count == null || Number(count) > previewPhotos.length);
  const seedKey = previewSeeded
    ? [projectPreviewSourceKey(resolvedMain), ...previewPhotos.map(photo => `${photo?.id}:${projectPreviewSourceKey(pickThumbSrc(photo))}`)].join(',')
    : '';
  const previewRevision = `${previewVersion}:${updatedAt || ''}:${count ?? ''}:${seedKey}`;
  const userId = previewScope?.userId, unitId = previewScope?.unitId, organizationId = previewScope?.organizationId;
  const previewKey = JSON.stringify([id, previewRevision, userId, unitId, organizationId, allowLegacyPreviewFallback, previewsEnabled]);
  const previewFailed = failedPreviewKey === previewKey;
  const diverseThumbs = previewResult?.key === previewKey && previewsEnabled ? previewResult.list : null;
  const shouldFetchPreviews = previewSeeded ? previewExpanded && canExtendSeed :
    previewExpanded || (!previewsOnIntent && isVisible);

  React.useEffect(() => {
    setPreviewResult(null);
    setFailedPreviewKey(null);
    setPreviewExpanded(false);
    setHoverPreview(null);
    setFailedMap({});
    previewPointerInside.current = false;
  }, [previewKey]);

  React.useEffect(() => {
    if (!previewsEnabled || !shouldFetchPreviews || !id || emptyAlbum || diverseThumbs !== null
      || (selectionMode && resolvedMain)) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const scope = unitId === undefined && userId === undefined && organizationId === undefined ? undefined :
      { userId, unitId, organizationId };
    const timer = setTimeout(() => {
      setPreviewLoading(true);
      if (previewsOnIntent) setFailedPreviewKey(null);
      fetchProjectPreviews(id, { scope, revision: previewRevision, allowLegacyFallback: allowLegacyPreviewFallback, signal }).then(list => {
        if (signal.aborted) return;
        const buttons = [...(thumbGridRef.current?.querySelectorAll('button') || [])];
        const focusedIndex = buttons.indexOf(document.activeElement);
        if (focusedIndex >= 0 && document.activeElement.matches(':focus-visible')) restorePreviewFocus.current = focusedIndex;
        setPreviewResult({ key: previewKey, list });
      }).catch(() => {
        if (signal.aborted || !previewsOnIntent) return;
        setFailedPreviewKey(previewKey);
        setPreviewExpanded(false);
        setHoverPreview(null);
      }).finally(() => { if (!signal.aborted) setPreviewLoading(false); });
    }, previewExpanded ? 0 : 240);
    return () => { controller.abort(); clearTimeout(timer); setPreviewLoading(false); };
  }, [id, shouldFetchPreviews, emptyAlbum, selectionMode, resolvedMain, previewExpanded, diverseThumbs,
    previewRevision, previewKey, userId, unitId, organizationId, previewsEnabled, previewsOnIntent, allowLegacyPreviewFallback]);

  React.useLayoutEffect(() => {
    if (restorePreviewFocus.current === null) return;
    const buttons = [...(thumbGridRef.current?.querySelectorAll('button') || [])];
    buttons[Math.min(restorePreviewFocus.current, buttons.length - 1)]?.focus({ preventScroll: true });
    restorePreviewFocus.current = null;
  }, [diverseThumbs]);

  React.useEffect(() => {
    const node = cardRef.current;
    if (!node || typeof onHoverIntent !== 'function') return undefined;
    const run = () => onHoverIntent();
    node.addEventListener('pointerenter', run, { passive: true });
    node.addEventListener('focusin', run);
    return () => {
      node.removeEventListener('pointerenter', run);
      node.removeEventListener('focusin', run);
    };
  }, [onHoverIntent]);

  React.useEffect(() => {
    const node = cardRef.current;
    if (previewsOnIntent) return undefined;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setIsVisible(true);
      return undefined;
    }
    const isMobile = typeof window !== 'undefined' && window.innerWidth <= 768;
    const observer = new IntersectionObserver((entries) => {
      setIsVisible(entries.some((entry) => entry.isIntersecting));
    }, { rootMargin: isMobile ? '120px 0px' : '180px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [previewsOnIntent]);

  const pickByMaxId = () => {
    const candidates = [];
    const pushFromItem = (it) => {
      if (!it || typeof it !== 'object') return;
      const rawId = it.id || it.photoId || it.photo_id;
      const src = pickThumbSrc(it);
      const numId = Number(rawId);
      if (!Number.isFinite(numId) || !src) return;
      candidates.push({ id: numId, src: resolveAssetUrl(src) });
    };
    if (Array.isArray(thumbnails)) thumbnails.forEach(pushFromItem);
    if (Array.isArray(images)) images.forEach(pushFromItem);
    if (cover && typeof cover === 'object') pushFromItem(cover);
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.id - a.id);
    return candidates[0].src || null;
  };

  const uniqueSources = sources => {
    const seen = new Set();
    return sources.filter(src => {
      if (!src || failedMap[src]) return false;
      // A newly signed URL can still point to the same gallery photo.
      const key = projectPreviewSourceKey(src);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const representatives = uniqueSources((diverseThumbs || []).map(item => resolveAssetUrl(pickThumbSrc(item))));
  const coverSrc = resolvedMain || pickByMaxId() || normalizedThumbnails[0];
  const firstPreviews = [...normalizedThumbnails, ...normalizedImages];
  const previewSources = emptyAlbum ? [] : uniqueSources([coverSrc,
    ...(previewSeeded ? [...firstPreviews, ...representatives] : representatives.length ? representatives : firstPreviews),
  ]).slice(0, PROJECT_PREVIEW_LIMIT + 1);
  const others = previewSources.slice(1, PROJECT_PREVIEW_LIMIT + 1);
  const visiblePreviewCount = previewExpanded ? others.length : Math.min(3, others.length);
  const previewColumns = Math.min(10, Math.max(1, visiblePreviewCount));
  const previewRows = Math.ceil(visiblePreviewCount / previewColumns);
  const activeSource = previewSources.includes(hoverPreview) ? hoverPreview : previewSources[0];
  const activeIndex = previewSources.indexOf(activeSource);
  const coverSources = uniqueSources([previewSources[0], activeSource]);
  const visibleCover = loadedMap[activeSource] ? activeSource : previewSources[0];
  const closePreview = () => { setPreviewExpanded(false); setHoverPreview(null); };
  const canRequestPreview = previewsEnabled && !emptyAlbum && !selectionMode;
  const expandFromCover = canRequestPreview && (previewsOnIntent || (canExtendSeed && !others.length));
  const activityDate = eventDate || startDate;
  const cardDate = activityDate || createdAt || date;
  const dateLabel = activityDate ? '开展于' : createdAt ? '创建于' : '';
  const dateText = eventDateKey(cardDate) || String(cardDate ?? '').slice(0, 10);

  const descText = (description && String(description).trim())
    ? truncateText(description, 40)
    : '';

  const markLoaded = (src) => {
    if (!src) return;
    setLoadedMap((prev) => (prev[src] ? prev : { ...prev, [src]: true }));
  };

  return (
    <article className="project-card project-card--visual" ref={cardRef} aria-label={title}
      onPointerLeave={previewSeeded || previewsOnIntent ? event => {
        if (previewsOnIntent && event.pointerType !== 'mouse') return;
        if (!thumbGridRef.current?.contains(document.activeElement) || !document.activeElement?.matches(':focus-visible')) closePreview();
      } : undefined}>
      <button type="button" className="project-card__open" onClick={onClick} aria-label={`打开相册 ${title}`}
        onPointerEnter={expandFromCover ? event => { if (event.pointerType === 'mouse') setPreviewExpanded(true); } : undefined}
        onFocus={expandFromCover ? event => { if (event.target.matches(':focus-visible')) setPreviewExpanded(true); } : undefined}>
        <span className="project-card__cover-image" id={mediaId} data-active-preview={activeIndex}>
          {coverSources.map((src) => <img key={src} src={src} alt="" loading="lazy" decoding="async" draggable={false}
            className={`project-card__img${loadedMap[src] ? ' is-ready' : ''}${src === visibleCover ? ' is-active' : ''}`}
            onLoad={() => markLoaded(src)} onError={() => markFailed(src)} />)}
          {!previewSources.length && <span className="project-card__cover-empty"><IconGridView /><span>暂无照片</span></span>}
          <span className="project-card__count"><IconSimilarStack /><span>{count ?? previewSources.length} 作品</span>{pinned && <IconStar className="project-card__pin" aria-label="已置顶" />}</span>
          {activeIndex > 0 && <span className="project-card__frame-index" aria-hidden="true">{String(activeIndex + 1).padStart(2, '0')} / {String(previewSources.length).padStart(2, '0')}</span>}
        </span>
      </button>
      {previewsOnIntent && canRequestPreview && <button type="button" ref={previewToggleRef}
        className="mamage-button mamage-button-borderless mamage-button-small"
        aria-label={previewFailed ? `预览失败，重试 ${title} 的照片预览` : `预览 ${title} 的照片`}
        aria-expanded={previewExpanded} aria-busy={previewLoading}
        onClick={() => previewExpanded ? closePreview() : setPreviewExpanded(true)}>
        {previewFailed ? '预览失败，重试' : previewExpanded ? '收起预览' : '照片预览'}
      </button>}
      {others.length > 0 && (!previewsOnIntent || previewExpanded) && <div ref={thumbGridRef} className={`project-card__thumb-grid${previewExpanded && others.length > 3 ? ' is-expanded' : ''}`} style={{ '--project-preview-columns': previewColumns, '--project-preview-rows': previewRows }} role="group" aria-label={`${title} 照片预览`} aria-busy={previewLoading}
        onPointerEnter={(event) => { if (!selectionMode && event.pointerType === 'mouse') { previewPointerInside.current = true; setPreviewExpanded(true); } }}
        onPointerLeave={() => {
          previewPointerInside.current = false;
          setHoverPreview(null);
          if (!previewsOnIntent && (!thumbGridRef.current?.contains(document.activeElement) || !document.activeElement?.matches(':focus-visible'))) setPreviewExpanded(false);
        }}
        onFocus={(event) => { if (!selectionMode && event.target.matches(':focus-visible')) setPreviewExpanded(true); }}
        onBlur={(event) => {
          if (event.currentTarget.contains(event.relatedTarget)) return;
          setHoverPreview(null);
          if (!previewPointerInside.current && (!previewsOnIntent || !cardRef.current?.contains(event.relatedTarget))) setPreviewExpanded(false);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            (previewToggleRef.current || event.currentTarget.querySelector('button'))?.focus({ preventScroll: true });
            closePreview();
            return;
          }
          if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const buttons = [...event.currentTarget.querySelectorAll('button:not([hidden])')];
          const index = buttons.indexOf(document.activeElement);
          const step = previewRows > 1 && ['ArrowUp', 'ArrowDown'].includes(event.key) ? previewColumns : 1;
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
            : (index + (['ArrowRight', 'ArrowDown'].includes(event.key) ? step : -step) + buttons.length) % buttons.length;
          buttons[next]?.focus({ preventScroll: true });
        }}>
        {others.map((src, index) => <button type="button" className="project-card__thumb" key={src} aria-controls={mediaId} hidden={!previewExpanded && index >= 3}
          aria-label={selectionMode ? `选择相册 ${title}，小图 ${index + 1}` : `打开 ${title} 第 ${index + 2} 张照片`} title={selectionMode ? '选择相册' : `打开第 ${index + 2} 张照片`}
          onPointerEnter={(event) => { if (!selectionMode && event.pointerType === 'mouse') setHoverPreview(src); }}
          onFocus={(event) => { if (!selectionMode && event.currentTarget.matches(':focus-visible')) setHoverPreview(src); }}
          onClick={(event) => {
            event.stopPropagation();
            const photoId = findProjectPreviewPhotoId(src, [...(diverseThumbs || []), ...previewPhotos, ...thumbnails, ...images, cover], resolveAssetUrl);
            if (onPreviewOpen) onPreviewOpen({ photoId, src });
            else onClick?.();
          }}>
          <img src={index < visiblePreviewCount ? src : undefined} data-preview-src={src} alt="" loading={previewExpanded ? 'eager' : 'lazy'} decoding="async" draggable={false}
            className={`project-card__img${loadedMap[src] ? ' is-ready' : ''}`}
            onLoad={() => markLoaded(src)} onError={() => markFailed(src)} />
        </button>)}
      </div>}
      <div className="project-card__info">
        <button type="button" className="project-card__copy" onClick={onClick} aria-label={`进入相册 ${title}`}>
          <strong className="project-card__title" title={title}>{title}</strong>
          <span className="project-card__detail">
            {dateText && <span className="project-card__date" title={`${dateLabel} ${dateText}`}>{dateText}</span>}
            {sharingStatusText(cardSharingStatus({ sharing, isShared, originLabel, shareMode }))
              ? <CardSharingStatus item={{ sharing, isShared, originLabel, shareMode }} context={subtitle} className="project-card__sharing" />
              : subtitle && <span className="project-card__tag" title={subtitle}><IconListView /><span>{subtitle}</span></span>}
          </span>
        </button>
        <ImportStatusBadge summary={importStatus} />
        {shareMeta ? <span className="project-card__origin acp-share-meta" title={shareMeta}>{shareMeta}</span> :
          originLabel && !isShared && !sharingStatusText(cardSharingStatus({ sharing, isShared, originLabel, shareMode })) ? <span className="project-card__origin" title={`来自 ${originLabel}`}>来自 {originLabel}</span> : null}
        {descText ? <span className="project-card__description" title={String(description)}>{descText}</span> : null}
      </div>
    </article>
  );
}

export default ProjectCard;
