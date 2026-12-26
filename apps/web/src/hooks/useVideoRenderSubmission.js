import React from 'react';
import { createClientRequestId } from '../utils/clientRequestId';
import { startVideoRender } from '../services/videoEditorService';

// Only an unacknowledged export can be retried. No footage, private URLs or
// publication copy go into this per-tab record.
function readAttempt(key) {
  if (!key) return null;
  try {
    const entry = JSON.parse(sessionStorage.getItem(key));
    return entry?.key === key && Number.isSafeInteger(entry.expectedVersion)
      && typeof entry.clientRequestId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(entry.clientRequestId)
      ? entry : null;
  } catch { return null; }
}

function attemptKey(historyKey) {
  return historyKey && historyKey + ':pending';
}

export function useVideoRenderSubmission(historyKey) {
  const latest = React.useRef(null);
  const [pending, setPending] = React.useState(null);
  React.useEffect(() => {
    const key = attemptKey(historyKey);
    setPending(readAttempt(key));
  }, [historyKey]);

  const submit = React.useCallback(async (history, projectId, options, headers, signal) => {
    const key = attemptKey(history);
    const signature = JSON.stringify([projectId, options]);
    const previous = latest.current?.key === key ? latest.current : readAttempt(key);
    const clientRequestId = previous?.signature === signature ? previous.clientRequestId : createClientRequestId();
    const attempt = { key, signature, clientRequestId, expectedVersion: options.expectedVersion,
      fingerprint: options.publicationCutFingerprint, burnCaptions: options.burnCaptions };
    latest.current = attempt;
    if (key) {
      try { sessionStorage.setItem(key, JSON.stringify(attempt)); } catch { /* Retain in this editor. */ }
    }
    function clear() {
      if (latest.current === attempt) {
        latest.current = null;
        setPending(null);
      }
      if (readAttempt(key)?.clientRequestId === clientRequestId) {
        try { sessionStorage.removeItem(key); } catch { /* A replay still resolves the same job. */ }
      }
    }
    try {
      const response = await startVideoRender(projectId, { ...options, clientRequestId }, headers, signal);
      if (!response?.job?.id || String(response.job.projectId) !== String(projectId)) throw new Error('无法核对导出任务');
      clear();
      return response;
    } catch (error) {
      if (signal.aborted || error.code === 'AUTH_SESSION_CHANGED') throw error;
      if (error.status >= 400 && error.status < 500 && error.status !== 408) {
        clear();
        throw error;
      }
      if (latest.current === attempt) setPending(attempt);
      return null;
    }
  }, []);
  return { pending: pending?.key === attemptKey(historyKey) ? pending : null, submit };
}
