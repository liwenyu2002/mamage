import React from 'react';
import { getBatch } from './services/newsMatrixService';
import { pollNewsBatch } from './services/newsBatchPolling';
import { isNewsBatchDone, newsBatchBase } from './utils/newsWriterState';

const emptyJobs = {};
const sourceUnavailable = job => job.errorCode === 'ACTIVITY_SOURCE_UNAVAILABLE';
const blocksDelivery = job => job.retryable === false || sourceUnavailable(job);

function updateStatuses(previous, jobs, verifiedSources) {
  let next = previous;
  for (const { channelKey, jobId, status, error, errorCode, retryable, retryCount, sourceKind, startedAt, finishedAt } of jobs) {
    const last = previous[channelKey];
    // An acknowledged result can omit a prior source warning in incremental replies.
    const keepBlock = !verifiedSources && String(last?.jobId) === String(jobId) && last.retryable === false && retryable === undefined;
    const job = { jobId, status, error: error || (keepBlock ? last.error : null), startedAt, finishedAt, retryCount,
      errorCode: errorCode ?? (keepBlock ? last.errorCode : undefined), retryable: retryable ?? (keepBlock ? false : undefined),
      sourceKind: sourceKind ?? (keepBlock ? last.sourceKind : undefined) };
    if (Object.keys(job).every(key => job[key] === previous[channelKey]?.[key])) continue;
    if (next === previous) next = { ...previous };
    next[channelKey] = job;
  }
  return next;
}

export default function useNewsBatchProgress(headers, processedJobIds, onResults, { onSourcesUnavailable, scopeKey } = {}) {
  const scope = React.useMemo(() => ({ headers, scopeKey }), [headers, scopeKey]);
  const currentScope = React.useRef(scope);
  const activePoll = React.useRef(null);
  const [tracking, setTracking] = React.useState(null);
  const [validated, setValidated] = React.useState(null);
  const [batchStatus, setBatchStatus] = React.useState('');
  const [channelJobs, setChannelJobs] = React.useState({});
  const [generation, setGeneration] = React.useState(null);
  const [trackingError, setTrackingError] = React.useState('');
  const generationBaseRef = React.useRef({});
  const latest = React.useRef({ processedJobIds, onResults, onSourcesUnavailable, validated });
  React.useLayoutEffect(() => {
    latest.current = { processedJobIds, onResults, onSourcesUnavailable, validated };
  }, [processedJobIds, onResults, onSourcesUnavailable, validated]);
  React.useLayoutEffect(() => {
    currentScope.current = scope;
    return () => activePoll.current?.abort();
  }, [scope]);

  const restoreBatchTracking = React.useCallback((draft, { revalidate = Boolean(draft.revalidateNewsSources), suspend = false } = {}) => {
    activePoll.current?.abort();
    generationBaseRef.current = newsBatchBase(draft);
    setTracking({ id: draft.batchId || null, scope: currentScope.current, revalidate });
    const status = draft.batchStatus === 'unavailable' ? '' : draft.batchStatus;
    setBatchStatus(suspend ? 'unavailable' : status || (draft.batchId ? 'pending' : ''));
    setChannelJobs(draft.channelJobs || {});
    setGeneration({ scope: currentScope.current, startedAt: draft.generationStartedAt || (draft.batchId ? Date.now() : null) });
    setTrackingError('');
  }, []);

  const inScope = tracking?.scope === scope;
  const batchId = inScope ? tracking.id : null;
  const reconnect = () => {
    if (!batchId) return;
    activePoll.current?.abort();
    setTrackingError('');
    setBatchStatus('pending');
    setTracking({ id: batchId, scope, revalidate: true });
  };
  const beginSubmission = startedAt => {
    setGeneration({ scope, startedAt });
    setTrackingError('');
  };

  const revalidating = Boolean(batchId) && tracking.revalidate && validated !== tracking;
  // A recovered batch can already be "succeeded" when the editor has never
  // received its body. Keep the original job active until delivery or failure.
  const receiving = Boolean(batchId) && batchStatus !== 'unavailable' && isNewsBatchDone(batchStatus) &&
    Object.values(channelJobs).some(job => job.status === 'succeeded' && !blocksDelivery(job) &&
      !processedJobIds.some(id => String(id) === String(job.jobId)));
  const shouldPoll = Boolean(batchId) && batchStatus !== 'unavailable' &&
    (revalidating || receiving || !isNewsBatchDone(batchStatus));
  React.useEffect(() => {
    if (!shouldPoll) return undefined;
    const controller = new AbortController();
    activePoll.current = controller;
    const isActive = () => !controller.signal.aborted && currentScope.current === scope && activePoll.current === controller;
    let verifySources = tracking.revalidate && latest.current.validated !== tracking;
    const warned = new Set();
    const unavailable = message => {
      setTrackingError(message);
      setBatchStatus('unavailable');
    };
    pollNewsBatch({
      id: batchId, signal: controller.signal,
      getBatch: (id, { signal }) => getBatch(id, {
        signal, headers: scope.headers, progress: true,
        ...(verifySources && { verifySources: true }), received: latest.current.processedJobIds,
      }),
      onResponse: (response, isCurrent) => {
        if (!isActive() || !isCurrent()) return;
        const { processedJobIds: received, onResults: deliver, onSourcesUnavailable: notify } = latest.current;
        const jobs = response?.jobs;
        if (!Array.isArray(jobs) || !jobs.length || (response.batchId && String(response.batchId) !== String(batchId))) {
          throw new Error('批次回执无效');
        }
        const acknowledged = new Set(received.map(String));
        const revoked = jobs.filter(job => sourceUnavailable(job) && !warned.has(String(job.jobId)));
        for (const job of revoked) warned.add(String(job.jobId));
        if (revoked.length) notify?.(revoked, { batchId });
        if (!isActive()) return;
        const incoming = jobs.filter(job => job.status === 'succeeded' && !blocksDelivery(job) && !acknowledged.has(String(job.jobId)));
        const completed = incoming.filter(job => job.result);
        if (completed.length) deliver(completed, generationBaseRef.current);
        if (!isActive()) return;
        const authoritative = verifySources;
        setChannelJobs(previous => updateStatuses(previous, jobs, authoritative));
        if (verifySources) {
          verifySources = false;
          setValidated(tracking);
        }
        if (incoming.length !== completed.length && isNewsBatchDone(response.status)) {
          unavailable('部分稿件尚未返回，可重新读取结果');
          return;
        }
        setBatchStatus(response.status);
        setTrackingError('');
      },
      onError: (error, fatal) => {
        if (!isActive()) return;
        if (fatal) unavailable('任务状态无法读取，请检查账号或工作空间');
        else if (error) setTrackingError('连接暂时中断');
      },
    }).catch(() => {
      if (isActive()) unavailable('读取结果失败，请重新连接');
    });
    return () => controller.abort();
  }, [batchId, shouldPoll, tracking, scope]);

  return { batchId, batchStatus: inScope ? batchStatus : '', channelJobs: inScope ? channelJobs : emptyJobs,
    generationStartedAt: generation?.scope === scope ? generation.startedAt : null,
    trackingError: inScope ? trackingError : '', revalidating: Boolean(revalidating && inScope), generationBaseRef,
    receiving, restoreBatchTracking, reconnect, beginSubmission };
}
