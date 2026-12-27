import React from 'react';
import { getVideoProject } from './services/videoEditorService';

const EMPTY_HISTORY = { status: 'loading', jobs: [], nextBeforeId: null, loadingMore: false, error: '' };

const DENIED_HISTORY = { ...EMPTY_HISTORY, status: 'error', accessDenied: true, error: '当前无法访问此工程的导出历史。' };

export default function useVideoRenderHistory(projectId, generation, headers, completedJob) {
  const scope = React.useMemo(() => ({ projectId, generation, headers }), [projectId, generation, headers]);
  const [history, setHistory] = React.useState(null);
  const requestRef = React.useRef(null);
  const load = React.useCallback(async (request, beforeId) => {
    if (request.busy || request.controller.signal.aborted) return;
    request.busy = true;
    const { signal } = request.controller;
    setHistory(current => beforeId && current?.scope === scope
      ? { ...current, loadingMore: true, error: '' } : { ...EMPTY_HISTORY, scope });
    try {
      const response = await getVideoProject(scope.projectId, scope.headers, { includeRenderHistory: true, beforeId, signal });
      if (signal.aborted) return;
      if (String(response?.project?.id) !== String(scope.projectId)) throw new Error('工程回执不匹配');
      if (!Object.hasOwn(response, 'renderHistory') && !beforeId) {
        setHistory({ ...EMPTY_HISTORY, scope, status: 'legacy' });
        return;
      }
      const page = response.renderHistory;
      if (!Array.isArray(page?.jobs) || (page.nextBeforeId !== null &&
        (typeof page.nextBeforeId !== 'string' || !/^[1-9]\d{0,19}$/.test(page.nextBeforeId) ||
          (beforeId && BigInt(page.nextBeforeId) >= BigInt(beforeId))))) {
        throw new Error('导出历史回执无效');
      }
      const jobs = page.jobs.filter(job => job?.id && job.status === 'completed' && job.outputUrl &&
        String(job.projectId) === String(scope.projectId));
      setHistory(current => {
        const merged = new Map((beforeId && current?.scope === scope ? current.jobs : []).map(job => [String(job.id), job]));
        for (const job of jobs) merged.set(String(job.id), job);
        return { ...EMPTY_HISTORY, scope, status: 'cloud', jobs: [...merged.values()], nextBeforeId: page.nextBeforeId };
      });
    } catch (error) {
      if (signal.aborted) return;
      if ([401, 403, 404].includes(error.status)) setHistory({ ...DENIED_HISTORY, scope });
      else setHistory(current => beforeId && current?.scope === scope
        ? { ...current, loadingMore: false, error: '暂时无法加载更多导出，请重试。' }
        : { ...EMPTY_HISTORY, scope, status: 'error', error: '暂时无法读取导出历史，请重试。' });
    } finally {
      request.busy = false;
    }
  }, [scope]);

  React.useEffect(() => {
    if (!projectId) return;
    const request = { scope, controller: new AbortController(), busy: false };
    requestRef.current = request;
    load(request);
    return () => {
      if (requestRef.current?.scope === scope) requestRef.current.controller.abort();
    };
  }, [load, projectId, scope]);

  const denyHistory = React.useCallback(() => {
    const request = requestRef.current;
    if (request?.scope !== scope) return;
    request.controller.abort();
    requestRef.current = { scope, controller: new AbortController(), busy: false };
    setHistory({ ...DENIED_HISTORY, scope });
  }, [scope]);
  const current = history?.scope === scope ? history : EMPTY_HISTORY;
  // The job receipt already contains the delivery. Keep paged results and
  // any preview open without fetching the entire project again.
  React.useEffect(() => {
    if (current.status !== 'cloud' || !completedJob?.outputUrl ||
        String(completedJob.projectId) !== String(projectId)) return;
    setHistory(previous => {
      if (previous?.scope !== scope || previous.status !== 'cloud' ||
          previous.jobs.some(item => String(item.id) === String(completedJob.id))) return previous;
      const job = { ...completedJob, projectVersion: completedJob.options?.projectVersion ?? completedJob.projectVersion };
      return { ...previous, jobs: [job, ...previous.jobs] };
    });
  }, [scope, projectId, current.status, completedJob]);
  const continueHistory = () => {
    const request = requestRef.current;
    if (request?.scope === scope) load(request, current.nextBeforeId);
  };
  return { ...current, continueHistory, denyHistory };
}
