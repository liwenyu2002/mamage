// A caller can cancel at any point, including while the response body is still downloading.
export function requestDeadline(parent, timeoutMs) {
  const controller = timeoutMs > 0 && typeof AbortController !== 'undefined' ? new AbortController() : null;
  const signal = controller?.signal || parent;
  const cancel = () => controller.abort();
  let timer, timedOut = false;
  if (controller) {
    if (parent?.aborted) cancel();
    else parent?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => {
      if (!signal.aborted) { timedOut = true; cancel(); }
    }, timeoutMs);
  }
  return {
    signal,
    error(cause) {
      if (cause?.name !== 'AbortError' && !signal?.aborted) return cause;
      const error = new Error(timedOut ? '请求超时，请稍后重试' : '请求已取消');
      if (!timedOut) error.name = 'AbortError';
      error.status = 408;
      error.cause = cause;
      return error;
    },
    close() {
      clearTimeout(timer);
      if (controller) parent?.removeEventListener('abort', cancel);
    },
  };
}
