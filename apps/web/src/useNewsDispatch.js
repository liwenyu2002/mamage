import React from 'react';
import { Toast } from './ui';
import { serializeNewsDraft } from './useNewsDraftStorage';
import { startBatch, retryJob } from './services/newsMatrixService';
import { newsBatchBase } from './utils/newsWriterState';

const dispatches = new Map();
const sameBatch = (a, b) => String(a ?? '') === String(b ?? '');

export const canRetryNewsJob = job => job?.status === 'failed' && job.retryable !== false &&
  job.errorCode !== 'ACTIVITY_SOURCE_UNAVAILABLE' && job.errorCode !== 'MODEL_OUTCOME_UNKNOWN';

// Both a cleared draft and a first submission lack a batch ID. Ordinary
// edits and workspace switches preserve the submission time.
function matchesSubmission(draft, previousBatchId, startedAt) {
  return draft?.generationStartedAt === startedAt && sameBatch(draft.batchId, previousBatchId);
}

function storeAfterLeaving(key, previousBatchId, startedAt, update) {
  if (!key) return false;
  try {
    const latest = JSON.parse(localStorage.getItem(key));
    if (!matchesSubmission(latest, previousBatchId, startedAt)) return false;
    localStorage.setItem(key, serializeNewsDraft(update(latest)));
    return true;
  } catch {
    return false;
  }
}

// A POST can finish after a platform switch. Attach it to the latest mounted
// instance of the same draft, or merge its tracking fields into that draft only.
export default function useNewsDispatch({ draftKey, headers, progress, snapshot, storeDraft, flush, onNewBatch, onError, onStart }) {
  const localKey = React.useRef({});
  const key = draftKey || localKey.current;
  const receiver = React.useRef(null);
  const [submitting, setSubmitting] = React.useState(() => dispatches.has(key));
  const { batchId, channelJobs, batchStatus } = progress;
  const isGenerating = submitting || progress.receiving || ['pending', 'running'].includes(batchStatus);

  React.useLayoutEffect(() => {
    const receive = ({ update, error, retry, sources, previousBatchId, startedAt }) => {
      setSubmitting(false);
      // Remounting can read a newer receipt written in another tab while
      // this request was in flight. Its storage revision is already current.
      const currentId = snapshot.current ? snapshot.current.batchId : batchId;
      const current = update
        ? matchesSubmission(snapshot.current, previousBatchId, startedAt)
        : sameBatch(currentId, previousBatchId);
      if (!current) {
        Toast.warning('本稿已切换生成任务，保留了当前任务');
        return false;
      }
      if (error) {
        const code = error.details?.code;
        if (retry && error.status === 409 && [4091, 'MODEL_OUTCOME_UNKNOWN', 'ACTIVITY_SOURCE_UNAVAILABLE'].includes(code)) {
          // A competing retry can deliver a result without a local receipt.
          if (snapshot.current?.publicationClips?.length) progress.generationBaseRef.current = newsBatchBase(snapshot.current);
          progress.reconnect();
          if (code === 4091) {
            Toast.info('任务状态已变化，正在刷新');
            return false;
          }
        }
        onError({ error, retry, sources });
        return false;
      }
      if (!update) return false;
      const draft = update(snapshot.current);
      progress.restoreBatchTracking(draft);
      if (!retry && !sameBatch(draft.batchId, previousBatchId)) onNewBatch();
      snapshot.current = draft;
      try {
        if (storeDraft(draft) === false) {
          Toast.warning('任务已提交，但本地草稿已在其他页面更新，请保留页面');
          return false;
        }
      } catch {
        Toast.warning('任务已提交，但本地存储不可用，请保留页面');
        return false;
      }
      Toast.info(retry ? '正在读取重试结果' : '生成已提交，正在处理中');
      return true;
    };
    receiver.current = receive;
    const pending = dispatches.get(key);
    if (pending) pending.receive = receive;
    return () => {
      receiver.current = null;
      const current = dispatches.get(key);
      if (current?.receive === receive) current.receive = null;
    };
  });

  async function dispatch(submit, build, retry, sources) {
    if (dispatches.has(key) || isGenerating) return;
    if (retry && snapshot.current?.publicationClips?.length && !window.confirm(
      '重试只使用原任务提交时的材料和范文。要使用后来加入的已发稿，请取消后重新生成。继续重试吗？'
    )) return;
    const pending = { receive: receiver.current };
    dispatches.set(key, pending);
    const startedAt = Date.now();
    const previousBatchId = batchId;
    setSubmitting(true);
    onStart();
    progress.beginSubmission(startedAt);
    try {
      if (!flush()) throw new Error('草稿尚未保存，未提交新任务。请保留当前页面并检查草稿保存状态。');
      const receipt = await submit();
      if (!receipt) {
        pending.receive?.({ previousBatchId });
        return;
      }
      const update = build(receipt, startedAt);
      const saved = pending.receive
        ? pending.receive({ update, retry, previousBatchId, startedAt })
        : storeAfterLeaving(draftKey, previousBatchId, startedAt, update);
      // Return without awaiting so finally releases the POST lock before
      // IndexedDB finishes. A remount can already follow the saved batch.
      if (saved) return receipt.acknowledge().catch(() => {});
    } catch (error) {
      pending.receive?.({ error, retry, sources, previousBatchId });
    } finally {
      dispatches.delete(key);
    }
  }

  const confirmNew = () => window.confirm('是否确认发起新的 AI 任务？新任务会另计用量，已有任务可能仍在处理。');
  const generate = (payload, generationBase) => dispatch(
    () => startBatch(payload, headers, draftKey, { knownReceipt: batchId, confirmNew }),
    (receipt, startedAt) => draft => ({
      ...draft, batchId: receipt.batchId, batchStatus: 'pending', generationStartedAt: startedAt,
      channelJobs: Object.fromEntries(receipt.jobs.map(({ channelKey, jobId }) =>
        [channelKey, { jobId, status: 'pending', error: null }])),
      processedJobIds: sameBatch(draft.batchId, receipt.batchId) ? draft.processedJobIds || [] : [],
      // Text may have changed since the original POST. Only carry forward
      // the per-channel instructions to keep the manuscript.
      generationBase: receipt.replay
        ? Object.fromEntries(Object.entries(generationBase).filter(([, base]) => base?.keepOriginal))
        : generationBase,
    }), false, payload.form.activitySources);

  function retryChannel(channelKey, sources) {
    const job = channelJobs[channelKey];
    if (!canRetryNewsJob(job) || !job.jobId || !batchId) return;
    return dispatch(
      () => retryJob(job.jobId, headers, draftKey, job.retryCount, confirmNew),
      (receipt, startedAt) => draft => ({
        ...draft, batchStatus: 'pending', generationStartedAt: startedAt,
        generationBase: newsBatchBase(draft, channelKey),
        channelJobs: { ...draft.channelJobs, [channelKey]: { jobId: job.jobId, status: receipt.status, error: null, retryCount: receipt.retryCount ?? job.retryCount } },
      }), true, sources);
  }

  return { isGenerating, isSubmitting: submitting, generate, retryChannel };
}
