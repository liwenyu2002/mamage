import React from 'react';

export default function useMediaViewerDialog(open, onClose, onMove) {
  const dialogRef = React.useRef(null);
  const closeButtonRef = React.useRef(null);
  const actions = React.useRef(null);
  actions.current = { onClose, onMove };
  React.useLayoutEffect(() => {
    if (!open) return undefined;
    const dialog = dialogRef.current;
    if (!dialog) return undefined;
    const previous = document.activeElement;
    (closeButtonRef.current || dialog).focus({ preventScroll: true });
    const onKey = event => {
      if (event.defaultPrevented || (!dialog.contains(event.target) && document.activeElement !== document.body)) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        actions.current.onClose?.();
        return;
      }
      if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && actions.current.onMove
        && !event.target.closest?.('input, textarea, select, [contenteditable="true"], video')) {
        event.preventDefault();
        actions.current.onMove(event.key === 'ArrowLeft' ? -1 : 1);
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = [...dialog.querySelectorAll('button, a[href], input, textarea, select, video[controls], summary, [tabindex]')]
        .filter(element => !element.matches(':disabled, [tabindex="-1"]') && !element.closest('[inert], [aria-hidden="true"]')
          && element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden');
      const first = controls[0], last = controls[controls.length - 1];
      const active = document.activeElement;
      if (!controls.includes(active) || active === (event.shiftKey ? first : last)) {
        event.preventDefault();
        ((event.shiftKey ? last : first) || dialog).focus({ preventScroll: true });
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open]);
  return { dialogRef, closeButtonRef };
}
