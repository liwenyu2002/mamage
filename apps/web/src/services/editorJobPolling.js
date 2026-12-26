import { request } from './request';
import { pollWithBackgroundDelay } from './visiblePolling';

const FOREGROUND_DELAY = 2000;
const BACKGROUND_DELAY = 10000;

export function pollEditorJob(path, { headers, skipHidden, onResult, onFailed, onError, onForbidden, onMissingReceipt }) {
  let misses = 0;
  return pollWithBackgroundDelay(async signal => {
    if (skipHidden && document.hidden) return FOREGROUND_DELAY;
    try {
      const job = await request(path, { headers, signal });
      if (signal.aborted) return null;
      if (job.status === 'succeeded' && await onResult(job.result, signal)) return null;
      if (job.status === 'failed' || job.status === 'cancelled') {
        onFailed(job.error, job);
        return null;
      }
      misses = 0;
    } catch (error) {
      if (signal.aborted) return null;
      if (onForbidden && (error.status === 401 || error.status === 403)) {
        onForbidden();
        return null;
      }
      if (onMissingReceipt && error.status === 404 && ++misses >= 3) {
        onMissingReceipt();
        return null;
      }
      onError(error);
    }
    return FOREGROUND_DELAY;
  }, FOREGROUND_DELAY, BACKGROUND_DELAY);
}
