import React from 'react';
import { IconListView } from './icons';

export function ViewerOriginalButton({ original, onClick }) {
  return <button type="button" className={`viewer-topbar-toggle${original ? ' is-on' : ''}`} onClick={onClick}>
    {original ? '缩略图' : '原图'}
  </button>;
}

export function ViewerInfoButton({ open, controls, onClick }) {
  const label = open ? '隐藏信息' : '显示信息';
  return <button type="button" className={`viewer-dock-btn viewer-dock-btn--info${open ? ' is-active' : ''}`}
    aria-label={label} title={label} aria-expanded={open} aria-controls={controls} onClick={onClick}>
    <IconListView /><span>信息</span>
  </button>;
}
