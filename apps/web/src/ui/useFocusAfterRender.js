import { useLayoutEffect, useRef } from 'react';

// A control can move to a different list or page during a React update.
export default function useFocusAfterRender() {
  const pending = useRef(null);
  useLayoutEffect(() => {
    const request = pending.current;
    if (!request) return;
    pending.current = null;
    request.findControl()?.focus({ preventScroll: request.preventScroll });
  });
  return (findControl, { preventScroll = false } = {}) => {
    pending.current = { findControl, preventScroll };
  };
}
