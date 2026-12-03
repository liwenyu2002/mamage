import React from 'react';

let pageLocks = 0;
let restorePage;

function lockDialogPage() {
  if (pageLocks === 0) {
    const root = document.getElementById('root');
    const overflow = document.body.style.overflow;
    const inert = root?.inert;
    document.body.style.overflow = 'hidden';
    if (root) root.inert = true;
    restorePage = () => {
      document.body.style.overflow = overflow;
      if (root) root.inert = inert;
    };
  }
  pageLocks += 1;
  return () => {
    pageLocks -= 1;
    if (pageLocks === 0) { restorePage?.(); restorePage = undefined; }
  };
}

// A review may replace one dialog with another before the editor returns to the grid.
const previousTargets = new WeakMap();

export function useModalFocus(visible, ref, lockBackground) {
  const openers = React.useMemo(() => {
    if (!visible || typeof document === 'undefined') return [];
    const active = document.activeElement;
    return [active, ...(previousTargets.get(active?.closest('[role="dialog"]')) || [])].filter(el => el?.isConnected);
  }, [visible]);
  React.useLayoutEffect(() => {
    const dialog = ref.current;
    if (!visible || !dialog) return undefined;
    previousTargets.set(dialog, openers);
    const unlock = lockBackground ? lockDialogPage() : null;
    if (!dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true });
    return () => {
      unlock?.();
      const active = document.activeElement;
      if (active !== document.body && !dialog.contains(active)) return;
      openers.find(el => el.isConnected && !el.matches(':disabled') && !el.closest('[inert]'))?.focus({ preventScroll: true });
    };
  }, [visible, ref, lockBackground, openers]);
}

function tabStops(root) {
  return [...root.querySelectorAll('button, a[href], input, textarea, select, video[controls], summary, [contenteditable="true"], [tabindex]')]
    .filter(el => !el.matches(':disabled') && !(el.hasAttribute('tabindex') && el.tabIndex < 0)
      && !el.closest('[inert], [aria-hidden="true"]') && el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
}

export function cycleDialogTab(event, dialog) {
  const active = document.activeElement;
  // Include a field's portaled calendar or listbox immediately after its trigger.
  const controls = tabStops(dialog).flatMap(control => {
    const popup = control.getAttribute('aria-expanded') === 'true' && document.getElementById(control.getAttribute('aria-controls'));
    return popup && !dialog.contains(popup) ? [control, ...tabStops(popup)] : [control];
  });
  const index = controls.indexOf(active);
  if (index < 0 && !dialog.contains(active) && active !== document.body) return;
  const next = event.shiftKey ? index - 1 : index + 1;
  const target = controls[next] || (event.shiftKey ? controls.at(-1) : controls[0]) || dialog;
  if (index < 0 || !controls[next] || dialog.contains(active) !== dialog.contains(target)) {
    event.preventDefault();
    target.focus({ preventScroll: true });
  }
}
