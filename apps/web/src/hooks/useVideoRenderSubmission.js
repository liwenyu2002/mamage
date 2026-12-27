import React from 'react';
import { createClientRequestId } from '../utils/clientRequestId';
import { startVideoRender } from '../services/videoEditorService';
import { assertCurrentSession, getToken } from '../services/sessionToken';
import { Modal } from '../ui';
import { rememberActiveVideoRender } from '../utils/videoDeliveryVersion.mjs';
import { pendingPublicationWrites, renderPublicationPlan, validPublicationRevisions } from '../utils/videoPublicationReceipt.mjs';

function confirmDelivery(signal, reason, withReviewed = false) {
  return new Promise(resolve => Modal.confirm({
    title: withReviewed ? '只随片保留已核对的文案？' : '先导出视频？',
    content: reason + '。可以取消后在「发布文案」里同步并核对，草稿会保留。',
    okText: withReviewed ? '导出并保留已核对文案' : '仅导出 MP4',
    signal, onOk: () => resolve(true), onCancel: () => resolve(false),
  }));
}

async function preparePublications(storageKey, fingerprint, signal, project) {
  const pending = pendingPublicationWrites(storageKey);
  if (pending) {
    // Closing the publication panel flushes its debounced PUT. Don't wait
    // for a full network timeout just to offer a video-only export.
    await new Promise(resolve => {
      const timer = setTimeout(finish, 2000);
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      }
      signal.addEventListener('abort', finish, { once: true });
      pending.then(finish);
    });
  }
  if (signal.aborted) return null;
  const { revisions, skipped } = renderPublicationPlan(storageKey, fingerprint, project);
  if (!skipped.length) return revisions;
  const platforms = Object.keys(revisions);
  if (!await confirmDelivery(signal, skipped.join('，'), platforms.length > 0)) return null;
  if (!platforms.length) return revisions;
  // The dialog may have been open while another tab edited the same copy.
  const current = renderPublicationPlan(storageKey, fingerprint, project).revisions;
  if (platforms.some(key => revisions[key] !== current[key])) throw Error('文案已更新，请重新导出');
  return revisions;
}

// Only an unacknowledged export can be retried. No footage, private URLs or
// publication copy go into this per-tab record.
function readAttempt(key) {
  if (!key) return null;
  try {
    const entry = JSON.parse(sessionStorage.getItem(key));
    return entry?.key === key && Number.isSafeInteger(entry.expectedVersion)
      && (entry.publicationRevisions === undefined || validPublicationRevisions(entry.publicationRevisions))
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

  const submit = React.useCallback(async (history, projectId, options, headers, signal, storageKey, project) => {
    const token = getToken();
    const key = attemptKey(history);
    const signature = JSON.stringify([projectId, options]);
    const previous = latest.current?.key === key ? latest.current : readAttempt(key);
    const replay = previous?.signature === signature;
    // Retry must use the original selection even when newer copy has synced in the meantime.
    const revisions = replay ? previous.publicationRevisions
      : token && storageKey ? await preparePublications(storageKey, options.publicationCutFingerprint, signal, project) : {};
    if (revisions === null || signal.aborted) return null;

    async function send(publicationRevisions, clientRequestId) {
      assertCurrentSession(token);
      const attempt = { key, signature, clientRequestId, publicationRevisions, expectedVersion: options.expectedVersion,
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
        const response = await startVideoRender(projectId, { ...options, publicationRevisions, clientRequestId }, headers, signal);
        if (!response?.job?.id || String(response.job.projectId) !== String(projectId)) throw new Error('无法核对导出任务');
        rememberActiveVideoRender(history, response.job);
        clear();
        return response;
      } catch (error) {
        if (signal.aborted || error.code === 'AUTH_SESSION_CHANGED') throw error;
        if (error.status >= 400 && error.status < 500 && error.status !== 408) {
          clear();
          if (error.status === 409 && error.details?.error === 'VIDEO_PUBLICATION_CHANGED' &&
              Object.keys(publicationRevisions || {}).length) {
            if (await confirmDelivery(signal, '云端文案已更新，本次不会附带旧稿') && !signal.aborted) {
              return send({}, createClientRequestId());
            }
            return null;
          }
          throw error;
        }
        if (latest.current === attempt) setPending(attempt);
        return null;
      }
    }
    return send(revisions, replay ? previous.clientRequestId : createClientRequestId());
  }, []);
  return { pending: pending?.key === attemptKey(historyKey) ? pending : null, submit };
}
