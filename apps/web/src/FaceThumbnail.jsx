import React from 'react';
import './FaceThumbnail.css';

export default function FaceThumbnail({ face, emptyText = '无图' }) {
  const [failed, setFailed] = React.useState([]);
  const src = [face.avatarDataUrl, face.thumbUrl].find(url => url && !failed.includes(url));
  const fromPhoto = src && src !== face.avatarDataUrl;
  const box = fromPhoto && face.thumbnailRegion;
  const cropped = box?.width > 0 && box?.height > 0;
  const style = cropped ? {
    width: `${100 / box.width}%`, height: `${100 / box.height}%`,
    left: `${-100 * box.left / box.width}%`, top: `${-100 * box.top / box.height}%`,
    position: 'absolute', maxWidth: 'none', maxHeight: 'none', objectFit: 'fill'
  } : fromPhoto ? { objectFit: 'contain' } : undefined;
  return <span className="face-thumbnail">
    {src ? <img src={src} alt={face.photoTitle || '人脸'} style={style} loading="lazy" decoding="async"
      onError={() => setFailed(previous => previous.includes(src) ? previous : [...previous, src])} /> : emptyText}
    {fromPhoto && !cropped && <small>整图</small>}
  </span>;
}

export function SplitFaceButton({ face, selected = false, mode, badge, disabled, onToggle }) {
  const title = face.photoTitle || `照片 ${face.photoId}`;
  const score = mode === 'move' && face.scoreSeed != null ? ` · 与种子相似度 ${face.scoreSeed}` : '';
  const variant = mode === 'move' ? ' is-move' : mode === 'seed' && selected ? ' is-selected' : '';
  return <button type="button" className={`person-split-chip${variant}`}
    title={title + score} aria-label={title + score} aria-description={badge || undefined} aria-pressed={selected} disabled={disabled}
    onClick={event => { event.stopPropagation(); onToggle(face.faceId); }}>
    <FaceThumbnail face={face} />
    {mode === 'seed' && selected && <span className="person-split-chip-check" aria-hidden="true">✓</span>}
    {badge && <span className={`person-split-chip-badge${badge === '拿不准' ? ' is-undecided' : ''}`}>{badge}</span>}
  </button>;
}
