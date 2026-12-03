// Each read returns the delay until its next check, or null when the job is finished.
export function pollWhileVisible(read, retryDelay, onError) {
  const controller = new AbortController();
  let timer;
  let busy = false;
  let finished = false;
  async function refresh() {
    clearTimeout(timer);
    if (finished || busy || controller.signal.aborted || document.hidden) return;
    busy = true;
    let delay = retryDelay;
    try {
      delay = await read(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) onError?.(error);
    } finally {
      busy = false;
      finished = delay == null;
      if (!finished && !document.hidden && !controller.signal.aborted) timer = window.setTimeout(refresh, delay);
    }
  }
  document.addEventListener('visibilitychange', refresh);
  refresh();
  return () => {
    controller.abort();
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', refresh);
  };
}
