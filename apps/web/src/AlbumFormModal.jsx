import React from 'react';
import { MotionModal } from './ui';
import { IconPlus, IconSimilarStack } from './ui/icons';
import './AlbumDetailsFields.css';

export function AlbumMediaPicker({ className = '', children, ...props }) {
  return <button {...props} type="button" className={`album-media-picker ${className}`}>
    <IconSimilarStack aria-hidden="true" />
    <span>{children}</span>
    <IconPlus aria-hidden="true" />
  </button>;
}

export default function AlbumFormModal({ visible, className = '', presentation, originRef, ...props }) {
  const dock = presentation === 'dock';
  const attachMask = React.useCallback(node => {
    const frame = node?.querySelector('.album-form-modal');
    const pane = frame?.querySelector('.mamage-modal-content');
    if (!frame || !pane) return;
    const measure = () => {
      const origin = originRef?.current?.getBoundingClientRect();
      const target = frame.getBoundingClientRect();
      if (!origin?.width || !origin.height || !target.width || !target.height) return;
      const zoom = target.width / frame.offsetWidth;
      const width = Math.min(origin.width, target.width);
      const height = Math.min(origin.height, target.height);
      const left = Math.max(0, Math.min(origin.left - target.left, target.width - width));
      const top = Math.max(0, Math.min(origin.top - target.top, target.height - height));
      const px = value => `${value / zoom}px`;
      frame.style.setProperty('--album-dock-inset', [top, target.width - left - width, target.height - top - height, left].map(px).join(' '));
      frame.style.setProperty('--album-dock-start-radius', px(Math.min(width, height) / 2));
      frame.style.setProperty('--album-dock-offset-x', px(origin.left - target.left - left));
      frame.style.setProperty('--album-dock-offset-y', px(origin.top - target.top - top));
    };
    if (dock) measure();
    const observer = dock ? new ResizeObserver(measure) : null;
    observer?.observe(frame);
    const repaint = event => {
      if (event.target === pane) pane.dispatchEvent(new Event('glass-measure'));
    };
    pane.addEventListener('animationend', repaint);
    return () => {
      observer?.disconnect();
      pane.removeEventListener('animationend', repaint);
    };
  }, [dock, originRef]);
  const [viewport, setViewport] = React.useState(null);
  React.useLayoutEffect(() => {
    if (!visible) return undefined;
    const updateViewport = () => {
      const current = window.visualViewport;
      const height = current?.height || window.innerHeight;
      const top = current?.offsetTop || 0;
      setViewport(previous => previous?.height === height && previous.top === top ? previous : { height, top });
    };
    updateViewport();
    window.addEventListener('resize', updateViewport);
    window.visualViewport?.addEventListener('resize', updateViewport);
    window.visualViewport?.addEventListener('scroll', updateViewport);
    return () => {
      window.removeEventListener('resize', updateViewport);
      window.visualViewport?.removeEventListener('resize', updateViewport);
      window.visualViewport?.removeEventListener('scroll', updateViewport);
    };
  }, [visible]);

  return <MotionModal {...props} visible={visible} lockBackground lockWhilePending
    className={`album-form-modal${dock ? ' album-form-modal--dock' : ''} ${className}`}
    maskRef={attachMask} maskClassName={`album-form-mask${dock ? ' album-form-mask--dock' : ''}`}
    maskStyle={viewport ? { height: viewport.height, top: viewport.top, bottom: 'auto', '--album-viewport-height': `${viewport.height}px` } : undefined} />;
}
