import React from 'react';
import { cycleDialogTab } from './ui/dialogFocus';
import { isComposingKey } from './utils/keyboard';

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
      if (event.defaultPrevented || isComposingKey(event) || (!dialog.contains(event.target) && document.activeElement !== document.body)) return;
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
      if (event.key === 'Tab') cycleDialogTab(event, dialog);
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open]);
  return { dialogRef, closeButtonRef };
}
