import React from 'react';
import { IconClose, IconListView } from './icons';

export function ViewerOriginalButton({ original, onClick }) {
  return <button type="button" className={`viewer-topbar-toggle${original ? ' is-on' : ''}`} onClick={onClick}>
    {original ? '缩略图' : '原图'}
  </button>;
}

export function ViewerInfoHeading({ mediaLabel, filename, open, onClose }) {
  const name = React.useRef(null);
  const id = React.useId();
  const [expanded, setExpanded] = React.useState(false);
  const [clipped, setClipped] = React.useState(false);
  React.useLayoutEffect(() => {
    if (!open) { setExpanded(false); return undefined; }
    if (expanded) return undefined;
    const element = name.current;
    const measure = () => setClipped(element.scrollWidth > element.clientWidth);
    measure();
    const size = new ResizeObserver(measure);
    size.observe(element);
    return () => size.disconnect();
  }, [filename, open, expanded]);

  return <div className="viewer-sidebar-head">
    <div className="viewer-file-heading" data-expanded={expanded}>
      <span>{mediaLabel}信息</span>
      <strong id={id} ref={name} tabIndex={expanded ? 0 : undefined}>{filename || '未命名'}</strong>
      <button type="button" className="viewer-filename-toggle" data-clipped={clipped || expanded}
        aria-expanded={expanded} aria-controls={id}
        aria-label={expanded ? '收起全名' : '查看全名'} onClick={() => setExpanded(value => !value)}>
        {expanded ? '收起' : '全名'}
      </button>
    </div>
    <button type="button" aria-label="关闭信息" title="关闭信息" onClick={onClose}><IconClose /></button>
  </div>;
}

export function ViewerInfoButton({ open, controls, onClick }) {
  const label = open ? '隐藏信息' : '显示信息';
  return <button type="button" className={`viewer-dock-btn viewer-dock-btn--info${open ? ' is-active' : ''}`}
    aria-label={label} title={label} aria-expanded={open} aria-controls={controls} onClick={onClick}>
    <IconListView /><span>信息</span>
  </button>;
}
