import React from 'react';

const STORAGE_KEY = 'mamage-transfer-dock:v1';
const DRAG_THRESHOLD = 5;
const EDGE = 12;
const MOBILE_HEIGHT = 56;
const DESKTOP_HEIGHT = 50;

function readPosition() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (['left', 'right'].includes(saved?.side) && Number.isFinite(saved.y)) {
      return { side: saved.side, y: Math.min(1, Math.max(0, saved.y)) };
    }
  } catch { /* Storage can be unavailable. */ }
  return null;
}

function readViewport(isMobile) {
  if (typeof window === 'undefined') return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, layoutWidth: 0, layoutHeight: 0, zoom: 1 };
  const vv = window.visualViewport;
  const { innerWidth: layoutWidth, innerHeight: layoutHeight } = window;
  const root = document.documentElement;
  const css = isMobile ? getComputedStyle(root) : null;
  const safe = side => Number.parseFloat(css?.getPropertyValue(`--station-safe-${side}`)) || 0;
  const visualLeft = vv?.offsetLeft || 0;
  const visualTop = vv?.offsetTop || 0;
  // The visual viewport may already exclude a safe inset after pinch zoom or keyboard resize.
  const left = Math.max(visualLeft, safe('left'));
  const top = Math.max(visualTop, safe('top'));
  const right = Math.max(left, Math.min(visualLeft + (vv?.width || layoutWidth), layoutWidth - safe('right')));
  const bottom = Math.max(top, Math.min(visualTop + (vv?.height || layoutHeight), layoutHeight - safe('bottom')));
  return { left, top, right, bottom, width: right - left, height: bottom - top,
    layoutWidth, layoutHeight, zoom: Number.parseFloat(root.style.zoom) || 1 };
}

function clamp(value, min, max) {
  return Math.min(Math.max(min, max), Math.max(min, value));
}

export default function useTransferDockPosition({ isMobile, onGrab, hidden, anchor, open }) {
  const [placement, setPlacement] = React.useState(readPosition);
  const [viewport, setViewport] = React.useState(() => readViewport(isMobile));
  const [anchorFrame, setAnchorFrame] = React.useState(null);
  const gesture = React.useRef(null);
  const suppressClick = React.useRef(false);
  const snapOrigin = React.useRef(null);
  const snapAnimation = React.useRef(null);
  const { zoom } = viewport;
  const dockSize = (isMobile ? MOBILE_HEIGHT : DESKTOP_HEIGHT) * zoom;
  const minTop = viewport.top + EDGE;
  const maxTop = Math.max(minTop, viewport.bottom - EDGE - dockSize);
  const dockTop = placement ? minTop + placement.y * (maxTop - minTop) : clamp(
    isMobile ? viewport.bottom - 94 - dockSize : viewport.top + (viewport.height - dockSize) / 2,
    minTop, maxTop,
  );
  const side = anchor ? 'right' : placement?.side || 'right';
  const top = anchor && anchorFrame ? anchorFrame.top : dockTop;
  const size = anchor && anchorFrame ? anchorFrame.height : dockSize;
  const inset = { left: viewport.left, right: Math.max(0, viewport.layoutWidth - viewport.right),
    bottom: Math.max(0, viewport.layoutHeight - viewport.bottom) };
  const style = anchor ? undefined : { top: top / zoom, [side]: (inset[side] + (isMobile ? 12 : 16)) / zoom };

  React.useLayoutEffect(() => {
    if (!anchor || !open) return undefined;
    let frame;
    const measure = () => {
      frame = undefined;
      const { top, height } = anchor.getBoundingClientRect();
      setAnchorFrame(previous => previous?.top === top && previous.height === height ? previous : { top, height });
    };
    const schedule = () => { frame ??= requestAnimationFrame(measure); };
    measure();
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    window.visualViewport?.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      window.visualViewport?.removeEventListener('resize', schedule);
    };
  }, [anchor, open]);

  React.useEffect(() => {
    let frame;
    const update = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        gesture.current?.abort();
        setViewport(readViewport(isMobile));
      });
    };
    const vv = window.visualViewport;
    const zoomObserver = new MutationObserver(update);
    zoomObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    update();
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);
    vv?.addEventListener('resize', update);
    vv?.addEventListener('scroll', update);
    return () => {
      cancelAnimationFrame(frame);
      zoomObserver.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
      vv?.removeEventListener('resize', update);
      vv?.removeEventListener('scroll', update);
    };
  }, [isMobile]);

  React.useLayoutEffect(() => {
    const previous = snapOrigin.current;
    if (!previous) return;
    snapOrigin.current = null;
    const { node, x, y } = previous;
    node.style.removeProperty('transform');
    const rect = node.getBoundingClientRect();
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      snapAnimation.current = node.animate([
        { transform: `translate(${(x - rect.x) / zoom}px, ${(y - rect.y) / zoom}px)` },
        { transform: 'none' },
      ], { duration: 180, easing: 'cubic-bezier(.22,.78,.25,1)' });
    }
  }, [placement, zoom]);

  React.useEffect(() => {
    if (hidden || anchor) gesture.current?.abort();
    return () => {
      gesture.current?.abort();
      snapAnimation.current?.cancel();
    };
  }, [hidden, anchor]);

  const onPointerDownCapture = event => {
    if (event.button !== 0 || !event.isPrimary || gesture.current) return;
    suppressClick.current = false;
    snapAnimation.current?.cancel();

    const button = event.currentTarget;
    const node = button.closest('.station-launcher');
    if (!node) return;
    const rect = node.getBoundingClientRect();
    const { clientX: startX, clientY: startY, pointerId } = event;
    let active = false;
    let x = rect.x;
    let y = rect.y;

    const move = next => {
      if (next.pointerId !== pointerId) return;
      const dx = next.clientX - startX;
      const dy = next.clientY - startY;
      if (!active) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
        if (!node.isConnected) { abort(); return; }
        active = true;
        suppressClick.current = true;
        node.dataset.positionMoving = 'true';
        try { button.setPointerCapture(pointerId); } catch { /* Window listeners still track the gesture. */ }
        onGrab();
      }
      next.preventDefault();
      x = clamp(rect.x + dx, viewport.left + EDGE, viewport.right - EDGE - rect.width);
      y = clamp(rect.y + dy, minTop, maxTop);
      node.style.transform = `translate(${(x - rect.x) / zoom}px, ${(y - rect.y) / zoom}px)`;
    };
    const finish = next => {
      if (next.pointerId !== pointerId) return;
      if (!active) { abort(); return; }
      move(next);
      const docked = { side: x + rect.width / 2 < viewport.left + viewport.width / 2 ? 'left' : 'right',
        y: maxTop > minTop ? (y - minTop) / (maxTop - minTop) : 0 };
      snapOrigin.current = { node, x, y };
      cleanup();
      setPlacement(docked);
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(docked)); } catch { /* Session state still applies. */ }
    };
    const cancel = next => { if (next.pointerId === pointerId) abort(); };
    const cleanup = () => {
      delete node.dataset.positionMoving;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('blur', abort);
      gesture.current = null;
    };
    const abort = () => {
      cleanup();
      node.style.removeProperty('transform');
    };
    gesture.current = { abort };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', abort);
  };

  const launcherProps = {
    onPointerDownCapture,
    onClickCapture: event => {
      if (!suppressClick.current || !event.detail) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
    onContextMenu: event => { if (gesture.current) event.preventDefault(); },
  };

  return { viewport, inset, side, top, size, style, launcherProps: anchor ? {} : launcherProps, automatic: Boolean(anchor) || !placement };
}
