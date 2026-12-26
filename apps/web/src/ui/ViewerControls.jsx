import React from 'react';
import { IconClose, IconListView } from './icons';
import { GlassPanelClose, GlassPopoverPanel } from '../components/liquid-glass/glass-popover';
import { GlassReveal } from './Glass';

export function ViewerOriginalButton({ original, onClick }) {
  return <button type="button" className={`viewer-topbar-toggle${original ? ' is-on' : ''}`} onClick={onClick}>
    {original ? '缩略图' : '原图'}
  </button>;
}

function ViewerInfoHeading({ mediaLabel, filename, open, onClose }) {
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
      <h2>{mediaLabel}信息</h2>
      <strong id={id} ref={name} tabIndex={expanded ? 0 : undefined}>{filename || '未命名'}</strong>
      <button type="button" className="viewer-filename-toggle" data-clipped={clipped || expanded}
        aria-expanded={expanded} aria-controls={id}
        aria-label={expanded ? '收起全名' : '查看全名'} onClick={() => setExpanded(value => !value)}>
        {expanded ? '收起' : '全名'}
      </button>
    </div>
    <GlassPanelClose aria-label="关闭信息" title="关闭信息" onClick={onClose}><IconClose aria-hidden="true" /></GlassPanelClose>
  </div>;
}

// As in the album upload dialog, use the visual viewport when the browser leaves
// the layout viewport at full height while a keyboard is visible.
export function useViewerPanelKeyboard(panel, open, kind, inputSelector) {
  React.useLayoutEffect(() => {
    const surface = panel.current;
    const overlay = surface?.closest('.viewer-overlay--workspace');
    const viewport = window.visualViewport;
    if (!open || !overlay || !viewport) return undefined;

    let frame;
    const reset = () => {
      if (overlay.dataset.viewerKeyboard !== kind) return;
      delete overlay.dataset.viewerKeyboard;
      overlay.style.removeProperty('--viewer-visible-height');
      overlay.style.removeProperty('--viewer-visible-top');
    };
    const update = () => {
      const focused = document.activeElement;
      const input = surface.contains(focused) && focused.matches(inputSelector);
      const occluded = viewport.scale <= 1.05 && window.innerHeight - viewport.height >= 80;
      if (!occluded || (!input && overlay.dataset.viewerKeyboard !== kind)) {
        reset();
        return;
      }
      overlay.dataset.viewerKeyboard = kind;
      overlay.style.setProperty('--viewer-visible-height', `calc(${viewport.height}px / var(--mamage-ui-zoom, 1))`);
      overlay.style.setProperty('--viewer-visible-top', `calc(${viewport.offsetTop}px / var(--mamage-ui-zoom, 1))`);
      if (input) focused.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    surface.addEventListener('focusin', schedule);
    viewport.addEventListener('resize', schedule);
    viewport.addEventListener('scroll', schedule);
    window.addEventListener('resize', schedule);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      surface.removeEventListener('focusin', schedule);
      viewport.removeEventListener('resize', schedule);
      viewport.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      reset();
    };
  }, [panel, open, kind, inputSelector]);
}

export function ViewerInfoPanel({ id, photoKey, mediaLabel, filename, open, onClose, children }) {
  const panel = React.useRef(null);
  useViewerPanelKeyboard(panel, open, 'info', '.viewer-edit-panel :is(input:not([type="checkbox"]), textarea)');
  return <GlassReveal open={open} className="viewer-panel-slot">
    <GlassPopoverPanel ref={panel} className="viewer-details-panel glass-reveal-surface" id={id} aria-label="媒体信息">
      <ViewerInfoHeading key={photoKey} mediaLabel={mediaLabel} filename={filename} open={open} onClose={onClose} />
      {children}
    </GlassPopoverPanel>
  </GlassReveal>;
}

export function ViewerInfoButton({ ref, open, controls, onClick }) {
  const label = open ? '隐藏信息' : '显示信息';
  return <button ref={ref} type="button" className={`viewer-dock-btn viewer-dock-btn--info${open ? ' is-active' : ''}`}
    aria-label={label} title={label} aria-expanded={open} aria-controls={controls} onClick={onClick}>
    <IconListView /><span>信息</span>
  </button>;
}
