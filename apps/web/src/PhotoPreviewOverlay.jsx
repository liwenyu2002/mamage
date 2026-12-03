import React from 'react';
import { seekToTranscriptEvidence } from './utils/videoTime';
import { SearchMatchEvidence } from './SearchFeedback';
import { createPortal } from 'react-dom';
import { ViewerInfoButton, ViewerInfoHeading, ViewerOriginalButton } from './ui/ViewerControls';
import { IconClose } from './ui/icons';
import { readPhotoTags } from './utils/photoTags';
import PhotoDescription from './PhotoDescription';
import useMediaViewerDialog from './useMediaViewerDialog';
import { GlassReveal, ViewerDisplaySettings, useViewerAppearance } from './ui/Glass';
import './ProjectDetail.css';
import './mediaViewer.css';

const loadErrors = { original: '原图暂时无法显示，已切回缩略图', image: '照片加载失败', video: '视频加载失败' };

function PhotoPreviewOverlay({ visible, src, originalSrc, videoSrc, mediaType, title, metadata, descriptionLabel, tagLimit, showEvidence = true, statusContent, initialOriginal = false, initialDetails, onClose, children }) {
  const { originalFilename, description, descriptionSource, tags, tagsSource, detailedDescription, ocrText } = metadata || {};
  const [detailsVisible, setDetailsVisible] = React.useState(() => initialDetails ?? (typeof window !== 'undefined' && window.innerWidth > 900));
  const [original, setOriginal] = React.useState(initialOriginal);
  const [error, setError] = React.useState('');
  const [attempt, setAttempt] = React.useState(0);
  const videoRef = React.useRef(null);
  const video = mediaType === 'video';
  const mediaLabel = video ? '视频' : '照片';
  const imageSrc = original && originalSrc ? originalSrc : src || originalSrc;
  const hasMedia = Boolean(src || originalSrc || videoSrc);
  const showDetails = hasMedia && detailsVisible;
  const open = visible && Boolean(statusContent || hasMedia);
  const appearance = useViewerAppearance();
  const { dialogRef, closeButtonRef } = useMediaViewerDialog(open, onClose);
  React.useEffect(() => {
    const player = videoRef.current;
    return () => player?.pause();
  }, [open, videoSrc, attempt]);
  if (!open) return null;
  const retry = () => { setError(''); setAttempt(value => value + 1); };
  const onImageError = () => {
    if (original && src && src !== originalSrc) {
      setOriginal(false);
      setError('original');
    } else setError('image');
  };
  const safeTags = readPhotoTags(tags).slice(0, tagLimit);
  return createPortal(
    <div ref={dialogRef} tabIndex={-1} className="viewer-overlay viewer-overlay--workspace is-open" {...appearance.surfaceProps} role="dialog" aria-modal="true" aria-label={mediaLabel + '预览'} onClick={onClose}>
      <div className="mamage-dynamic-backdrop viewer-backdrop" aria-hidden="true" />
      <div className={`viewer-wrap${showDetails ? ' has-details' : ''}`}>
        <div className="viewer-topbar" onClick={event => event.stopPropagation()}>
          <div className="viewer-topbar-left">
            <button ref={closeButtonRef} type="button" className="viewer-topbar-close" aria-label="关闭预览" onClick={onClose}><IconClose /></button>
            <strong className="viewer-topbar-title">{title || mediaLabel + '预览'}</strong>
          </div>
          <div className="viewer-topbar-right">
            {!video && originalSrc && src && originalSrc !== src && <ViewerOriginalButton original={original}
              onClick={() => { setError(''); setOriginal(value => !value); }} />}
            <ViewerDisplaySettings appearance={appearance.appearance} onChange={appearance.update} />
          </div>
        </div>
        <div className="viewer-img-wrap">
          <div className="viewer-img-stage" onClick={event => event.stopPropagation()}>
            <div className="viewer-carousel" style={{ width: '100%' }}><div className="viewer-slide is-active" style={{ width: '100%' }}>
              {statusContent ? <div className="viewer-preview-status" role="status">{statusContent}</div>
                : video ? (videoSrc
                ? <video key={attempt} ref={videoRef} src={videoSrc} poster={src || undefined} controls playsInline preload="metadata"
                    onLoadedMetadata={event => { if (showEvidence) seekToTranscriptEvidence(event.currentTarget, metadata?.matchEvidence); }}
                    aria-label={title || '视频预览'} className="viewer-carousel-img viewer-carousel-video" onError={() => setError('video')} />
                : <p role="status">暂无可播放的视频</p>)
                : <img key={attempt} src={imageSrc} alt={description || title || '照片预览'} className="viewer-carousel-img" onError={onImageError} />}
              {error && <div className="viewer-preview-status" role="status">{loadErrors[error]}
                {error !== 'original' && <button type="button" onClick={retry}>重试</button>}
              </div>}
            </div></div>
          </div>
        </div>
        <div className="viewer-dock" onClick={event => event.stopPropagation()}>
          <GlassReveal open={showDetails} className="viewer-panel-slot">
          <aside className="viewer-details-panel glass-reveal-surface" id="photo-preview-details" aria-label="媒体信息">
            <ViewerInfoHeading key={metadata?.id || src || title} mediaLabel={mediaLabel} filename={originalFilename || metadata?.title}
              open={showDetails} onClose={() => setDetailsVisible(false)} />
            <div className="viewer-info-card">
              {children}
              {showEvidence && <SearchMatchEvidence evidence={metadata?.matchEvidence} />}
              <PhotoDescription matchEvidence={showEvidence && metadata?.matchEvidence} summary={description || '暂无描述'} summaryLabel={descriptionLabel} descriptionSource={showEvidence && description && descriptionSource}
                tags={safeTags} tagsSource={showEvidence && tagsSource} initialDetail={showEvidence ? detailedDescription : null}
                initialOcr={showEvidence ? ocrText : null} />
            </div>
          </aside>
          </GlassReveal>
          {hasMedia && <div className="viewer-dock-actions" role="toolbar" aria-label="媒体操作">
            <ViewerInfoButton open={showDetails} controls="photo-preview-details" onClick={() => setDetailsVisible(value => !value)} />
          </div>}
        </div>
      </div>
    </div>, document.body,
  );
}

export default React.memo(PhotoPreviewOverlay);
