import React from 'react';
import { cycleDialogTab } from '../ui/dialogFocus';
import { hasOpenModal, isComposingKey } from '../utils/keyboard';

export default function useComposerStyleDrawer(open, nestedOpen, onClose, toggleRef, closeRef) {
  const drawerRef = React.useRef(null);
  const lastFocus = React.useRef(null);
  const nestedWasOpen = React.useRef(false);

  function onKeyDown(event) {
    const drawer = drawerRef.current;
    if (!open || !drawer?.contains(event.target) || hasOpenModal()) return;
    // Drawer keystrokes must not also drive the canvas's document shortcuts.
    event.stopPropagation();
    if (event.defaultPrevented || isComposingKey(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    } else if (event.key === 'Tab') {
      cycleDialogTab(event, drawer);
      if (event.defaultPrevented && drawer.contains(document.activeElement)) {
        document.activeElement.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
  }

  React.useLayoutEffect(() => {
    const drawer = drawerRef.current;
    if (!open || !drawer) return undefined;
    const opener = document.activeElement;
    const toggle = toggleRef.current;
    const close = closeRef.current;
    const viewport = window.visualViewport;
    let frame;

    function measure() {
      frame = undefined;
      const top = viewport?.offsetTop ?? 0;
      const left = viewport?.offsetLeft ?? 0;
      const bottom = top + (viewport?.height ?? window.innerHeight);
      const right = left + (viewport?.width ?? window.innerWidth);
      drawer.style.setProperty('--wxc-drawer-view-top', `${top}px`);
      drawer.style.setProperty('--wxc-drawer-view-bottom', `${bottom}px`);
      drawer.style.setProperty('--wxc-drawer-left-inset', `${left}px`);
      drawer.style.setProperty('--wxc-drawer-right-inset', `${Math.max(0, window.innerWidth - right)}px`);
      drawer.style.setProperty('--wxc-drawer-bottom-inset', `${Math.max(0, window.innerHeight - bottom)}px`);
    }
    const schedule = () => { frame ??= requestAnimationFrame(measure); };

    function onFocus(event) {
      if (drawer.contains(event.target)) {
        lastFocus.current = event.target;
        return;
      }
      if (hasOpenModal()) return;
      const ownsPopup = Array.from(drawer.querySelectorAll('[aria-expanded="true"][aria-controls]')).some(control =>
        document.getElementById(control.getAttribute('aria-controls'))?.contains(event.target));
      if (!ownsPopup) close?.focus({ preventScroll: true });
    }

    measure();
    lastFocus.current = close;
    close?.focus({ preventScroll: true });
    document.addEventListener('focusin', onFocus);
    window.addEventListener('resize', schedule);
    viewport?.addEventListener('resize', schedule);
    viewport?.addEventListener('scroll', schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedule);
      viewport?.removeEventListener('resize', schedule);
      viewport?.removeEventListener('scroll', schedule);
      document.removeEventListener('focusin', onFocus);
      const active = document.activeElement;
      if (!hasOpenModal() && (active === document.body || drawer.contains(active))) {
        const target = opener && opener !== document.body && opener.isConnected && !drawer.contains(opener)
          ? opener : toggle;
        if (target?.isConnected && !target.closest('[inert]')) target.focus({ preventScroll: true });
      }
    };
  }, [open, toggleRef, closeRef]);

  React.useLayoutEffect(() => {
    const restore = open && !nestedOpen && nestedWasOpen.current;
    nestedWasOpen.current = open && nestedOpen;
    const drawer = drawerRef.current;
    const close = closeRef.current;
    if (!restore || !drawer) return undefined;
    const frame = requestAnimationFrame(() => {
      if (!drawer.isConnected || drawer.getAttribute('aria-modal') !== 'true' ||
          hasOpenModal() || drawer.contains(document.activeElement)) return;
      const target = lastFocus.current;
      (drawer.contains(target) && !target.matches(':disabled') ? target : close)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, nestedOpen, closeRef]);

  return { ref: drawerRef, onKeyDown };
}
