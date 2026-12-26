import React from 'react';
import { flushSync } from 'react-dom';

const QUIET_MS = 600;
const MAX_WAIT_MS = 2400;

export const RestoredLayoutDraft = React.createContext(false);

export default function useComposerDraftQueue(key) {
  const restoredLayout = React.useContext(RestoredLayoutDraft);
  const skipFirstWrite = React.useRef(restoredLayout);
  const pending = React.useRef(null);
  const timer = React.useRef(null);
  const deadline = React.useRef(0);
  const cancel = React.useCallback(() => {
    clearTimeout(timer.current);
    deadline.current = 0;
    pending.current = null;
  }, []);
  const flush = React.useCallback((notify = true) => {
    const write = pending.current;
    cancel();
    if (write?.(notify) !== false) return true;
    // Keep a failed snapshot available to retry before leaving.
    if (!pending.current) pending.current = write;
    return false;
  }, [cancel]);
  const queue = React.useCallback(write => {
    if (skipFirstWrite.current) {
      // Workspace already loaded this exact revision from storage.
      skipFirstWrite.current = false;
      return;
    }
    const now = performance.now();
    if (!deadline.current) deadline.current = now + MAX_WAIT_MS;
    pending.current = write;
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, Math.min(QUIET_MS, Math.max(0, deadline.current - now)));
  }, [flush]);

  React.useLayoutEffect(() => {
    if (!key) return undefined;
    const flushAfterInput = notify => {
      // A lifecycle event can arrive before React has queued the last input for autosave.
      flushSync(() => {});
      flush(notify);
    };
    const onPageHide = () => flushAfterInput(false);
    const onVisibilityChange = () => { if (document.hidden) flushAfterInput(true); };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      flush(false);
    };
  }, [key, flush]);

  return { queue, flush, cancel };
}
