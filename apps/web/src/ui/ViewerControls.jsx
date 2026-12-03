import React from 'react';
import { createPortal } from 'react-dom';
import { IconListView } from './icons';

export function ViewerOriginalButton({ original, onClick }) {
  return <button type="button" className={`viewer-topbar-toggle${original ? ' is-on' : ''}`} onClick={onClick}>
    {original ? '缩略图' : '原图'}
  </button>;
}

function ViewerFilenameDisclosure({ open, controls }) {
  const [filename, setFilename] = React.useState(null);
  const [expanded, setExpanded] = React.useState(false);
  const [clipped, setClipped] = React.useState(true);
  const id = React.useId();

  React.useLayoutEffect(() => {
    // Both viewer entrances already supply the filename in the controlled panel.
    const name = document.getElementById(controls)?.querySelector('.viewer-sidebar-head strong');
    if (!name) return undefined;
    name.id = id;
    setFilename(name);
    const observer = new MutationObserver(() => setExpanded(false));
    observer.observe(name, { childList: true, characterData: true, subtree: true });
    return () => { observer.disconnect(); name.removeAttribute('id'); };
  }, [controls, id]);

  React.useLayoutEffect(() => {
    if (!open) setExpanded(false);
  }, [open]);

  React.useLayoutEffect(() => {
    if (!filename || !expanded) return undefined;
    filename.tabIndex = 0;
    return () => { filename.removeAttribute('tabindex'); };
  }, [filename, expanded]);

  React.useLayoutEffect(() => {
    if (!filename || !open || expanded) return undefined;
    const measure = () => setClipped(filename.scrollWidth > filename.clientWidth);
    measure();
    const size = new ResizeObserver(measure);
    size.observe(filename);
    const text = new MutationObserver(measure);
    text.observe(filename, { childList: true, characterData: true, subtree: true });
    return () => { size.disconnect(); text.disconnect(); };
  }, [filename, open, expanded]);

  if (!filename) return null;
  return createPortal(
    <button type="button" className="viewer-filename-toggle" data-clipped={clipped || expanded}
      aria-expanded={expanded} aria-controls={id}
      aria-label={expanded ? '收起全名' : '查看全名'} onClick={() => setExpanded(value => !value)}>
      {expanded ? '收起' : '全名'}
    </button>, filename.parentElement,
  );
}

export function ViewerInfoButton({ open, controls, onClick }) {
  const label = open ? '隐藏信息' : '显示信息';
  return <>
    <ViewerFilenameDisclosure open={open} controls={controls} />
    <button type="button" className={`viewer-dock-btn viewer-dock-btn--info${open ? ' is-active' : ''}`}
      aria-label={label} title={label} aria-expanded={open} aria-controls={controls} onClick={onClick}>
      <IconListView /><span>信息</span>
    </button>
  </>;
}
