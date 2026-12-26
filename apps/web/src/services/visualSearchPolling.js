import { isSearchScopeFailure } from './searchFailure';

function aborted(signal) {
  if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
}

function pause(ms, signal) {
  return new Promise((resolve,reject) => {
    const finish = () => { signal?.removeEventListener('abort',cancel); resolve(); };
    const timer = setTimeout(finish,ms);
    const cancel = () => { clearTimeout(timer); signal?.removeEventListener('abort',cancel);
      reject(signal.reason || new DOMException('Aborted','AbortError')); };
    signal?.addEventListener('abort',cancel,{ once: true });
    if (signal?.aborted) cancel();
  });
}

// Refresh only the small, cached search result; inference runs in the durable backend queue.
export async function watchVisualSearch(execute, { signal, onProgress, page = 1, maxWaitMs = 120000,
  wait = pause, now = Date.now, visible = () => typeof document === 'undefined' || !document.hidden } = {}) {
  aborted(signal);
  let result = await execute(onProgress);
  let failures = 0;
  const deadline = now()+maxWaitMs;
  while (page === 1 && typeof onProgress === 'function' && result.search?.visual?.pending > 0
    && !result.search.visual.unavailable) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    const visual = result.search.visual;
    onProgress({ type: 'status', phase: 'verifying', search: result.search });
    const interval = Math.max(1000, Math.min(10000, Number(visual.retryAfterMs) || 4000));
    await wait(Math.min(interval, remaining), signal);
    aborted(signal);
    if (now() >= deadline) break;
    if (!visible()) continue;
    let next;
    try { next = await execute(undefined, result); failures = 0; }
    catch (error) {
      aborted(signal);
      if (isSearchScopeFailure(error)) throw error;
      if (++failures<3) continue;
      result = {...result,search:{...result.search,visual:{...result.search.visual,refreshFailed:true}}};
      break;
    }
    aborted(signal);
    result = next;
    // A polling response replaces one complete page, never briefly clearing it to its first eight photos.
    onProgress({ type: 'results', data: result });
  }
  if (result.search?.visual?.pending > 0) result = { ...result, search: { ...result.search,
    visual: { ...result.search.visual, watchPaused: true } } };
  return result;
}
