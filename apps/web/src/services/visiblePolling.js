// Each read returns the delay until its next check, or null when the job is finished.
export function pollWhileVisible(read, retryDelay, onError) {
  return startPolling(read, retryDelay, onError);
}

// Poll at a slower background cadence and refresh when the tab becomes visible.
export function pollWithBackgroundDelay(read, retryDelay, backgroundDelay) {
  return startPolling(read, retryDelay, undefined, backgroundDelay);
}

function startPolling(read, retryDelay, onError, backgroundDelay) {
  const onlyVisible = backgroundDelay === undefined;
  const controller = new AbortController();
  let timer;
  let busy = false;
  let finished = false;
  async function refresh() {
    clearTimeout(timer);
    if (finished || busy || controller.signal.aborted || (onlyVisible && document.hidden)) return;
    busy = true;
    let delay = retryDelay;
    try {
      delay = await read(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) onError?.(error);
    } finally {
      busy = false;
      finished = delay == null;
      if (!finished && !controller.signal.aborted && (!onlyVisible || !document.hidden)) {
        timer = window.setTimeout(refresh, document.hidden ? backgroundDelay : delay);
      }
    }
  }
  let wasHidden = document.hidden;
  const onVisibilityChange = onlyVisible ? refresh : () => {
    const hidden = document.hidden;
    const becameVisible = wasHidden && !hidden;
    wasHidden = hidden;
    // Leave the scheduled check alone on entry to the background or duplicate events.
    if (becameVisible) refresh();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  refresh();
  return () => {
    controller.abort();
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
