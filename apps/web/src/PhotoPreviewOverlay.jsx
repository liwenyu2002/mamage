import React from 'react';
import { seekMediaTime } from './utils/videoTime';
import { SearchMatchEvidence } from './SearchFeedback';
import { createPortal } from 'react-dom';
import { ViewerInfoPanel } from './ui/ViewerControls';
import { IconChevronLeft, IconChevronRight, IconClose, IconListView } from './ui/icons';
import { getMediaKind, getPhotoRecordId } from './utils/photoMedia';
import { readPhotoTags } from './utils/photoTags';
import PhotoDescription from './PhotoDescription';
import useMediaViewerDialog from './useMediaViewerDialog';
import { ViewerDisplaySettings, useViewerAppearance } from './ui/Glass';
import { GlassButton } from './components/liquid-glass/glass-button';
import { GlassButtonGroup, GlassButtonGroupItem } from './components/liquid-glass/glass-button-group';
import './ProjectDetail.css';
import './mediaViewer.css';

const loadErrors = { original: '原图暂时无法显示，已切回缩略图', image: '照片加载失败', video: '视频加载失败' };

export function findMePreviewTarget(photos, picked, allMatches) {
  const indexes = new Map(photos.map((photo, index) => [getPhotoRecordId(photo), index]));
  const pickedId = String(picked.photoId);
  const matches = allMatches.filter(match => match.thumbUrl || match.url);
  const position = matches.findIndex(match => String(match.photoId) === pickedId);
  // Album search can replace the gallery while match URLs still cover the authorized album.
  if (position >= 0 && matches.some(match => !indexes.has(String(match.photoId)))) return { matches, position };
  return { index: indexes.get(pickedId), indexes: allMatches.map(match => indexes.get(String(match.photoId))).filter(index => index != null) };
}

export function FindMePhotoPreview({ matches, position: initialPosition, onClose }) {
  const [position, setPosition] = React.useState(initialPosition);
  const match = matches[position];
  const mediaType = getMediaKind(match);
  const onMove = matches.length > 1
    ? step => setPosition(current => (current + step + matches.length) % matches.length)
    : undefined;
  return <PhotoPreviewOverlay mediaKey={match.photoId} visible title={match.title}
    src={match.thumbUrl} originalSrc={mediaType === 'image' ? match.url : undefined}
    videoSrc={mediaType === 'video' ? match.url : undefined} mediaType={mediaType} initialDetails={false} showEvidence={false}
    onMove={onMove} onClose={onClose} />;
}

function PhotoPreviewOverlay({ visible, mediaKey, src, originalSrc, videoSrc, mediaType, title, metadata, descriptionLabel, tagLimit, showEvidence = true, statusContent, initialOriginal = false, initialDetails, onClose, onMove, children }) {
  const { originalFilename, description, descriptionSource, tags, tagsSource, detailedDescription, ocrText } = metadata || {};
  const defaultDetails = initialDetails ?? (typeof window !== 'undefined' && window.innerWidth > 900);
  const [detailsVisible, setDetailsVisible] = React.useState(defaultDetails);
  const [original, setOriginal] = React.useState(initialOriginal);
  const [error, setError] = React.useState('');
  const [attempt, setAttempt] = React.useState(0);
  const [previousMediaKey, setPreviousMediaKey] = React.useState(mediaKey);
  // Reset the photo's controls without remounting the dialog or its focused button.
  if (mediaKey !== previousMediaKey) {
    setPreviousMediaKey(mediaKey);
    setDetailsVisible(defaultDetails);
    setOriginal(initialOriginal);
    setError('');
    setAttempt(0);
  }
  const mediaAttemptKey = `${mediaKey ?? ''}:${attempt}`;
  const videoRef = React.useRef(null);
  const detailsToggle = React.useRef(null);
  const detailsId = React.useId();
  const video = mediaType === 'video';
  const mediaLabel = video ? '视频' : '照片';
  const imageSrc = original && originalSrc ? originalSrc : src || originalSrc;
  const hasMedia = Boolean(src || originalSrc || videoSrc);
  const showDetails = hasMedia && detailsVisible;
  const canSwitchOriginal = !statusContent && !video && originalSrc && src && originalSrc !== src;
  const open = visible && Boolean(statusContent || hasMedia);
  const appearance = useViewerAppearance();
  const { dialogRef, closeButtonRef } = useMediaViewerDialog(open, onClose, onMove);
  const hasVideoPlayer = open && video && !statusContent && Boolean(videoSrc);
  React.useLayoutEffect(() => {
    const player = videoRef.current;
    return () => player?.pause();
  }, [hasVideoPlayer, videoSrc, mediaAttemptKey]);
  const evidence = showEvidence ? metadata?.matchEvidence : null;
  const transcriptStart = evidence?.source === 'transcript' ? evidence.startSeconds : null;
  React.useLayoutEffect(() => {
    const player = videoRef.current;
    if (!hasVideoPlayer || !player || !Number.isFinite(transcriptStart)) return undefined;
    const position = () => {
      if (player.readyState < 1) return;
      const target = Math.min(transcriptStart, player.duration || Infinity);
      if (Math.abs(player.currentTime - target) > .02) {
        seekMediaTime(player, transcriptStart);
      }
    };
    const onPlayable = () => {
      position();
      player.removeEventListener('loadedmetadata', position);
    };
    // A cached video may already have loaded its metadata before React attaches handlers.
    player.addEventListener('loadedmetadata', position, { once: true });
    player.addEventListener('canplay', onPlayable, { once: true });
    position();
    return () => {
      player.removeEventListener('loadedmetadata', position);
      player.removeEventListener('canplay', onPlayable);
    };
  }, [hasVideoPlayer, videoSrc, mediaAttemptKey, transcriptStart]);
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
    <div ref={dialogRef} tabIndex={-1} className="viewer-overlay viewer-overlay--workspace viewer-overlay--preview is-open" {...appearance.surfaceProps} role="dialog" aria-modal="true" aria-label={mediaLabel + '预览'} onClick={onClose}>
      <div className="mamage-dynamic-backdrop viewer-backdrop" aria-hidden="true" />
      <div className={`viewer-wrap${showDetails ? ' has-details' : ''}`}>
        <div className="viewer-img-wrap">
          <div className={`viewer-img-stage${canSwitchOriginal ? ' has-original-control' : ''}`} onClick={event => event.stopPropagation()}>
            <div className="viewer-carousel" style={{ width: '100%' }}><div className="viewer-slide is-active" style={{ width: '100%' }}>
              {statusContent ? <div className="viewer-preview-status" role="status">{statusContent}</div>
                : video ? (videoSrc
                ? <video key={mediaAttemptKey} ref={videoRef} src={videoSrc} poster={src || undefined} controls playsInline preload="metadata"
                    aria-label={title || '视频预览'} className="viewer-carousel-img viewer-carousel-video" onError={() => setError('video')} />
                : <p role="status">暂无可播放的视频</p>)
                : <img key={mediaAttemptKey} src={imageSrc} alt={description || title || '照片预览'} className="viewer-carousel-img" onError={onImageError} />}
              {canSwitchOriginal && (
                <GlassButton material="clear" size="sm" pull={false} className="viewer-preview-original"
                  aria-pressed={original} onClick={() => { setError(''); setOriginal(value => !value); }}>
                  {original ? '缩略图' : '原图'}
                </GlassButton>
              )}
              {error && <div className="viewer-preview-status" role="status">{loadErrors[error]}
                {error !== 'original' && <button type="button" onClick={retry}>重试</button>}
              </div>}
            </div></div>
          </div>
        </div>
        <div className="viewer-dock" onClick={event => event.stopPropagation()}>
          <ViewerInfoPanel id={detailsId} photoKey={mediaKey ?? (metadata?.id || src || title)} mediaLabel={mediaLabel} filename={originalFilename || metadata?.title || title}
            open={showDetails} onClose={() => {
              setDetailsVisible(false);
              detailsToggle.current?.focus({ preventScroll: true });
            }}>
            <div className="viewer-info-card">
              {children}
              {showEvidence && <SearchMatchEvidence evidence={metadata?.matchEvidence} />}
              <PhotoDescription matchEvidence={showEvidence && metadata?.matchEvidence} summary={description || '暂无描述'} summaryLabel={descriptionLabel} descriptionSource={showEvidence && description && descriptionSource}
                tags={safeTags} tagsSource={showEvidence && tagsSource} initialDetail={showEvidence ? detailedDescription : null}
                initialOcr={showEvidence ? ocrText : null} />
            </div>
          </ViewerInfoPanel>
          <div className="viewer-preview-tools">
            <GlassButtonGroup className="photo-preview-actions" material="clear" size="lg" aria-label="媒体操作">
              <GlassButtonGroupItem ref={closeButtonRef} reveal="关闭" aria-label="关闭预览" title="关闭预览" onClick={onClose}>
                <IconClose aria-hidden="true" />
              </GlassButtonGroupItem>
              {onMove && <>
                <GlassButtonGroupItem reveal="上一张" aria-label="上一张" onClick={() => onMove(-1)}>
                  <IconChevronLeft aria-hidden="true" />
                </GlassButtonGroupItem>
                <GlassButtonGroupItem reveal="下一张" aria-label="下一张" onClick={() => onMove(1)}>
                  <IconChevronRight aria-hidden="true" />
                </GlassButtonGroupItem>
              </>}
              {hasMedia && (
                <GlassButtonGroupItem ref={detailsToggle} reveal="信息" aria-label={showDetails ? '隐藏信息' : '显示信息'}
                  title={showDetails ? '隐藏信息' : '显示信息'} aria-expanded={showDetails} aria-controls={detailsId}
                  onClick={() => setDetailsVisible(value => !value)}><IconListView aria-hidden="true" /></GlassButtonGroupItem>
              )}
            </GlassButtonGroup>
            <ViewerDisplaySettings appearance={appearance.appearance} onChange={appearance.update} compact headerGlass />
          </div>
        </div>
      </div>
    </div>, document.body,
  );
}

export default React.memo(PhotoPreviewOverlay);
