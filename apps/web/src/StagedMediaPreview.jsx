import React from 'react';
import { isBrowserUndisplayableImage, isVideoFile, undisplayableFormatLabel } from './services/photoService';
import { getUploadPhaseLabel } from './utils/uploadProgress';
import useStagedPhotoThumbnail from './useStagedPhotoThumbnail';

export default function StagedMediaPreview({ item, prefix, sections, unassignedLabel, disabled, progress, onRemove, onAssign }) {
  const { file, previewable, key, sectionId, needsReceipt } = item;
  const tile = React.useRef(null);
  const thumbnail = useStagedPhotoThumbnail(tile, previewable ? file : null);
  const video = isVideoFile(file);
  const showStatus = progress && progress.phase !== 'queued';
  const failed = progress?.status === 'rejected';
  const done = progress?.status === 'fulfilled';
  const placeholder = video ? 'VIDEO' : undisplayableFormatLabel(file);
  const badge = video ? '视频' : isBrowserUndisplayableImage(file) ? '转JPEG' : '预览失败';

  return <div ref={tile} role="group" aria-label={file.name} title={file.name}
    className={`${prefix}-item${video ? ' is-video' : ''}${sections?.length ? ' has-section-select' : ''}`}>
    {thumbnail.url ? <img className={`${prefix}-media`} src={thumbnail.url} alt={file.name} decoding="async" onError={thumbnail.onError} />
      : (!previewable || thumbnail.failed) && <>
      <div className={`${prefix}-video-placeholder`}>
        {thumbnail.failed ? <span><button type="button" disabled={disabled} onClick={thumbnail.retry}>重试预览</button></span>
          : <span>{placeholder}</span>}
      </div>
      {!showStatus && <span className={`${prefix}-video-badge`}>{badge}</span>}
    </>}
    <button type="button" className={`${prefix}-remove`} aria-label="移除媒体" title={needsReceipt ? "请先核对原上传" : "移除"} disabled={disabled || needsReceipt}
      onClick={event => { event.stopPropagation(); onRemove(key); }}>×</button>
    {showStatus && <span className={`${prefix}-status${done ? ' is-done' : failed ? ' is-failed' : ''}`}>
      {getUploadPhaseLabel(progress.phase, progress.status)}
    </span>}
    {sections?.length ? <select className={`${prefix}-section`} value={sectionId} aria-label="调整媒体环节"
      disabled={disabled || needsReceipt} title={needsReceipt ? '请先核对原上传，再调整环节' : undefined}
      onChange={event => onAssign(key, event.target.value)}>
      <option value="">{unassignedLabel}</option>
      {sections.map(section => <option key={section.sectionId} value={section.sectionId}>{section.name || '未命名环节'}</option>)}
    </select> : null}
  </div>;
}
