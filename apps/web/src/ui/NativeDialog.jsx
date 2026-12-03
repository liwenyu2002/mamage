import React from 'react';
import { createPortal } from 'react-dom';
import { isComposingKey } from '../utils/keyboard';

export default function NativeDialog({ dialogRef, onDismiss, children, ...props }) {
  const ownRef = React.useRef(null);
  const ref = dialogRef || ownRef;
  React.useLayoutEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, [ref]);

  return createPortal(<dialog {...props} ref={ref}
    onKeyDown={event => { if (event.key === 'Escape' && isComposingKey(event)) event.preventDefault(); }}
    onCancel={event => { event.preventDefault(); onDismiss(); }}>
    {children}
  </dialog>, document.body);
}
