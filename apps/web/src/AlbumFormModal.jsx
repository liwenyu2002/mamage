import React from 'react';
import { GlassPopoverPanel } from './components/liquid-glass/glass-popover';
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

// Translate relative to the stationary frame so the page's CSS zoom cancels out.
function uploadDockTransform(button, frame) {
  const origin = button?.getBoundingClientRect();
  const target = frame.getBoundingClientRect();
  if (!origin?.width || !origin.height || !target.width || !target.height) return 'translateY(12px) scale(.96)';
  const x = origin.left - target.left + (origin.width - target.width) / 2;
  const y = origin.top - target.top + (origin.height - target.height) / 2;
  return `translate(${100 * x / target.width}%, ${100 * y / target.height}%) scale(${origin.width / target.width}, ${origin.height / target.height})`;
}

export default function AlbumFormModal({ visible, className = '', presentation, originRef, ...props }) {
  const dock = presentation === 'dock';
  const upload = dock && className.split(/\s+/).includes('detail-upload-modal');
  // MotionModal keeps the mask mounted for dismissal. Rebind only at the two visibility changes.
  const attachUploadMask = React.useCallback(node => {
    const pane = node?.querySelector('.detail-upload-modal > .mamage-modal-content');
    if (!pane?.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const collapsed = uploadDockTransform(originRef?.current, pane.parentElement);
    const running = pane.getAnimations?.().find(animation => animation.id === 'album-upload-dock');
    const from = running ? getComputedStyle(pane).transform : visible ? collapsed : 'none';
    running?.cancel();
    pane.animate({ transform: [from, visible ? 'none' : collapsed] }, {
      id: 'album-upload-dock',
      duration: visible ? 250 : 160,
      easing: visible ? 'cubic-bezier(.22,.8,.25,1)' : 'cubic-bezier(.38,0,.38,1)',
      fill: visible ? 'none' : 'forwards',
    });
  }, [originRef, visible]);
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

  const viewportPx = value => upload ? `calc(${value}px / var(--mamage-ui-zoom, 1))` : `${value}px`;
  const height = viewport && viewportPx(viewport.height);
  return <MotionModal {...props} visible={visible} lockBackground lockWhilePending
    panel={upload ? GlassPopoverPanel : undefined}
    className={`album-form-modal${dock ? ' album-form-modal--dock' : ''} ${className}`}
    maskRef={upload ? attachUploadMask : attachMask}
    maskClassName={`album-form-mask${dock ? ' album-form-mask--dock' : ''}${upload ? ' album-upload-mask' : ''}`}
    maskStyle={viewport ? { height, top: viewportPx(viewport.top), bottom: 'auto', '--album-viewport-height': height } : undefined} />;
}
