import React from 'react';
import { Typography } from './ui';
import useFocusAfterRender from './ui/useFocusAfterRender';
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
    data-split-face={face.faceId} title={title + score} aria-label={title + score} aria-description={badge || undefined} aria-pressed={selected} disabled={disabled}
    onClick={event => { event.stopPropagation(); onToggle(face.faceId, event); }}>
    <FaceThumbnail face={face} />
    {mode === 'seed' && selected && <span className="person-split-chip-check" aria-hidden="true">✓</span>}
    {badge && <span className={`person-split-chip-badge${badge === '拿不准' ? ' is-undecided' : ''}`}>{badge}</span>}
  </button>;
}

export function FaceSplitGroups({ selection, seeds, personName, disabled, onToggle }) {
  const root = React.useRef(null);
  const focusAfterRender = useFocusAfterRender();
  const {moveList, keepList, adjusted, undecided} = selection;

  function toggle(id, event) {
    const preventScroll = event.detail > 0;
    focusAfterRender(() => root.current?.querySelector(`[data-split-face="${CSS.escape(String(id))}"]`), {preventScroll});
    onToggle(id);
  }

  function badge(id, moved) {
    if (moved && seeds.has(id)) return '手选参考';
    if (adjusted.has(id)) return moved ? '手动移入' : '手动保留';
    return !moved && undecided.has(id) ? '拿不准' : undefined;
  }

  function group(faces, title, moved) {
    return <div className="person-split-group" role="group" aria-label={title}>
      <div className="person-split-group-title">{title}（{faces.length}）</div>
      <div className="person-split-grid">{faces.map(face => <SplitFaceButton key={face.faceId} face={face}
        mode={moved ? 'move' : 'keep'} selected={moved} badge={badge(String(face.faceId), moved)}
        onToggle={toggle} disabled={disabled} />)}
        {moved && !faces.length && <Typography.Text type="tertiary">没有要拆出的脸</Typography.Text>}
      </div>
    </div>;
  }

  return <div className="person-split-groups" ref={root}>
    {group(moveList, '拆出成新人物', true)}
    {group(keepList, '保留给「' + personName + '」', false)}
  </div>;
}
