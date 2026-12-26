import React from 'react';
import { Button } from './ui';
import { pollWhileVisible } from './services/visiblePolling';
import { getToken, subscribeSessionChange, tabWorkspaceHeaders } from './services/sessionToken';
import ProgressTrack from './ui/ProgressTrack';
import {
  cancelExternalImport,
  getExternalImport,
  getExternalImportIssues,
  getExternalImportUpdates,
  hideExternalImportSource,
  listExternalImports,
  resumeExternalImport,
} from './services/externalImportService';
import './ExternalImportStatus.css';

const ACTIVE = new Set(['queued', 'running', 'paused']);
const pollingError = (error) => !error?.status || [408, 429, 502, 503, 504].includes(error.status)
  ? '转存状态暂不可用，正在自动重试；相册照片不受影响'
  : error.message || '转存状态暂不可用';
const ISSUE_LABELS = {
  SOURCE_EXPIRED: '来源链接已过期', SOURCE_MISSING: '来源照片不存在',
  SOURCE_RATE_LIMIT: '来源网站限制访问', SOURCE_TOO_LARGE: '超过 500 MB',
  SOURCE_NOT_IMAGE: '不是支持的照片', SOURCE_REDIRECT: '来源地址发生跳转',
  INVALID_IMAGE: '照片文件无法读取', PROJECT_CHANGED: '相册归属已变更',
  HEIC_PREVIEW_UNAVAILABLE: 'HEIC 预览不可用', TRANSFER_FAILED: '转存失败',
  UNSUPPORTED_RAW: 'RAW 暂不支持，已跳过',
  SCAN_INCOMPLETE: '扫描未完成，稍后继续', TEMPLATE_INCOMPLETE: '网页结构未能完整解析',
  SCAN_FAILED: '解析失败', WORKER_INTERRUPTED: '服务中断，稍后重试',
  SOURCE_LINK_CONTEXT_LOST: '来源访问参数丢失，请重新粘贴完整链接',
  SOURCE_ORIGINAL_UNAVAILABLE: '来源未提供可用的无水印原图',
};

function importScopeKey() {
  const token = getToken();
  return JSON.stringify([token, tabWorkspaceHeaders(token)?.['x-mamage-unit-id']]);
}

function subscribeImportScope(notify) {
  const unsubscribe = subscribeSessionChange(notify);
  // The workspace binding is tab-local and has no change event.
  const timer = window.setInterval(notify, 250);
  document.addEventListener('visibilitychange', notify);
  return () => {
    unsubscribe();
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', notify);
  };
}

function sourceAccessKey(access) {
  return access ? JSON.stringify([access.ownPhotosOnly, access.canSeeUrl]) : null;
}

function jobSourceState(job, previous) {
  return Object.fromEntries(['status', 'scanStatus', 'scanErrorCode', 'finishedAt'].map(field =>
    [field, Object.hasOwn(job, field) ? job[field] : previous?.[field]]));
}

function ExternalImportPanel({ projectId, scope, loading, initialPhotoCursor, refreshKey, onPhotos, onSections, onSourceTitle }) {
  const [jobId, setJobId] = React.useState(null);
  const [job, setJob] = React.useState(null);
  const [sources, setSources] = React.useState([]);
  const [sourceError, setSourceError] = React.useState('');
  const [sourceRevision, refreshSources] = React.useReducer(revision => revision + 1, 0);
  const sourceAccess = React.useRef(null);
  const observedJobs = React.useRef(new Map());
  const sawJobList = React.useRef(false);
  const listFailed = React.useRef(false);
  const accessBlocked = React.useRef(false);
  const [listError, setListError] = React.useState('');
  const [jobError, setJobError] = React.useState('');
  const [actionError, setActionError] = React.useState('');
  const error = actionError || jobError || listError || sourceError;
  const [busy, setBusy] = React.useState(false);
  const [showIssues, setShowIssues] = React.useState(false);
  const [issuesPage, setIssuesPage] = React.useState(null);
  const [dismissed, setDismissed] = React.useState(false);
  const latestCursor = React.useRef(initialPhotoCursor);
  const actionScope = React.useRef(null);
  const issueRequest = React.useRef(null);
  const [issueBusy, setIssueBusy] = React.useState(false);

  React.useEffect(() => { latestCursor.current = initialPhotoCursor; }, [initialPhotoCursor]);

  const isCurrent = React.useCallback(signal => !signal.aborted && importScopeKey() === scope, [scope]);
  const observeJob = React.useCallback(next => {
    const previous = observedJobs.current.get(next.id);
    const state = jobSourceState(next, previous);
    observedJobs.current.set(next.id, state);
    return JSON.stringify(previous) !== JSON.stringify(state) && (previous !== undefined || sawJobList.current);
  }, []);

  React.useEffect(() => {
    if (!projectId || loading) return undefined;
    return pollWhileVisible(async signal => {
      if (!isCurrent(signal)) return null;
      const data = await listExternalImports(projectId, signal, 'jobs');
      if (!isCurrent(signal)) return null;
      let changed = false;
      const jobs = data.jobs || [];
      for (const entry of jobs) changed = observeJob(entry) || changed;
      for (const id of observedJobs.current.keys()) {
        if (!jobs.some(entry => entry.id === id)) {
          observedJobs.current.delete(id);
          changed = true;
        }
      }
      sawJobList.current = true;
      const access = sourceAccessKey(data.sourceAccess);
      if (access !== null) {
        if (sourceAccess.current !== null && access !== sourceAccess.current) {
          setSources([]);
          changed = true;
        }
        sourceAccess.current = access;
      }
      if (changed || listFailed.current) refreshSources();
      listFailed.current = false;
      accessBlocked.current = false;
      const latest = jobs.find(entry => ACTIVE.has(entry.status)) || jobs[0];
      setJobId(latest?.id || null);
      if (!latest) { setJob(null); setJobError(''); }
      setListError('');
      return 15000;
    }, 15000, err => {
      listFailed.current = true;
      if ([401, 403, 404].includes(err?.status)) {
        accessBlocked.current = true;
        setSources([]);
      }
      setListError(pollingError(err));
    });
  }, [projectId, loading, refreshKey, observeJob, isCurrent]);

  React.useEffect(() => {
    if (!projectId || loading) return undefined;
    return pollWhileVisible(async signal => {
      if (!isCurrent(signal)) return null;
      if (accessBlocked.current) return 15000;
      const data = await listExternalImports(projectId, signal, 'sources');
      if (!isCurrent(signal)) return null;
      if (accessBlocked.current) return 15000;
      const access = sourceAccessKey(data.sourceAccess);
      if (access !== null && sourceAccess.current !== null && access !== sourceAccess.current) return 15000;
      if (access !== null) sourceAccess.current = access;
      setSources(data.sources || []);
      setSourceError('');
      return null;
    }, 15000, err => {
      if ([401, 403, 404].includes(err?.status)) setSources([]);
      setSourceError(pollingError(err));
    });
  }, [projectId, loading, refreshKey, sourceRevision, isCurrent]);

  React.useLayoutEffect(() => {
    const scope = new AbortController();
    actionScope.current = scope;
    setBusy(false);
    setIssueBusy(false);
    setShowIssues(false);
    setIssuesPage(null);
    setJobError('');
    setActionError('');
    return () => {
      scope.abort();
      issueRequest.current?.abort();
      issueRequest.current = null;
    };
  }, [projectId, jobId]);

  React.useEffect(() => {
    if (!jobId || loading) return undefined;
    let cursor = latestCursor.current || 0;
    let readFailed = false;
    setDismissed(window.localStorage.getItem(`mamage-import-dismissed-${jobId}`) === '1');
    return pollWhileVisible(async signal => {
      if (!isCurrent(signal)) return null;
      const next = await getExternalImport(jobId, signal);
      if (!isCurrent(signal) || Number(next.projectId) !== Number(projectId)) return null;
      setJob(next);
      if (observeJob(next)) refreshSources();
      if (next.sourceTitle && (Number(next.reportedTotal) > 0 || next.scanStatus === 'completed')) {
        onSourceTitle?.(next.sourceTitle);
      }
      let more = false;
      for (let page = 0; page < 3; page++) {
        const updates = await getExternalImportUpdates(jobId, cursor, signal);
        if (!isCurrent(signal)) return null;
        if (updates.photos?.length) {
          onPhotos(updates.photos);
          cursor = Math.max(cursor, ...updates.photos.map(photo => Number(photo.id)));
        }
        if (updates.sections?.length) onSections(updates.sections);
        more = updates.hasMore;
        if (!more) break;
      }
      if (readFailed) refreshSources();
      readFailed = false;
      setJobError('');
      if (more || ACTIVE.has(next.status)) return 2500;
      return next.status === 'completed' ? null : 10000;
    }, 6000, err => {
      readFailed = true;
      setJobError(pollingError(err));
    });
  }, [jobId, projectId, loading, onPhotos, onSections, onSourceTitle, observeJob, isCurrent]);

  const handleAction = async (action) => {
    if (!job || busy) return;
    const { signal } = actionScope.current;
    if (!isCurrent(signal)) return;
    setBusy(true);
    setActionError('');
    try {
      if (action === 'stop') await cancelExternalImport(job.id);
      else await resumeExternalImport(job.id);
      if (!isCurrent(signal)) return;
      refreshSources();
      const next = await getExternalImport(job.id, signal);
      if (isCurrent(signal)) {
        if (observeJob(next)) refreshSources();
        setJob(next);
      }
    } catch (err) { if (isCurrent(signal)) setActionError(err?.message || '操作失败'); }
    finally { if (!signal.aborted) setBusy(false); }
  };

  const handleHideSource = async id => {
    const { signal } = actionScope.current;
    if (!isCurrent(signal)) return;
    setActionError('');
    try {
      await hideExternalImportSource(id);
      if (!isCurrent(signal)) return;
      setSources(current => current.filter(source => source.id !== id));
      refreshSources();
    } catch (err) { if (isCurrent(signal)) setActionError(err?.message || '隐藏来源失败'); }
  };

  const readIssues = async (after = 0) => {
    if (!job || issueRequest.current) return;
    const controller = new AbortController();
    if (!isCurrent(controller.signal)) return;
    issueRequest.current = controller;
    setIssueBusy(true);
    setActionError('');
    try {
      const next = await getExternalImportIssues(job.id, after, controller.signal);
      if (isCurrent(controller.signal)) setIssuesPage(old => after
        ? { issues: [...(old?.issues || []), ...next.issues], hasMore: next.hasMore } : next);
    } catch (err) {
      if (isCurrent(controller.signal)) setActionError(err?.message || '读取转存详情失败');
    } finally {
      if (issueRequest.current === controller) { issueRequest.current = null; setIssueBusy(false); }
    }
  };

  const toggleIssues = () => {
    if (!showIssues) readIssues();
    setShowIssues(!showIssues);
  };
  const dismissJob = value => {
    const key = `mamage-import-dismissed-${job.id}`;
    if (value) window.localStorage.setItem(key, '1');
    else window.localStorage.removeItem(key);
    setDismissed(value);
  };

  const done = Number(job?.counts?.done || 0);
  const skipped = Number(job?.counts?.skipped || 0);
  const existing = Math.min(skipped, Number(job?.existingPhotoCount || 0));
  const otherSkipped = skipped - existing;
  const failed = Number(job?.counts?.failed || 0);
  const hasIssues = Boolean(failed || job?.scanErrorCode || job?.issues?.length);
  const knownTotal = Math.max(Number(job?.reportedTotal || 0), Number(job?.discoveredCount || 0));
  const determinate = Boolean(job?.reportedTotal || job?.scanStatus === 'completed');
  const stateLabel = job?.status === 'queued' ? '等待解析'
    : job?.status === 'running' ? (job.scanStatus === 'completed' ? '正在转存' : '正在解析并转存')
      : job?.status === 'paused' ? (job.scanErrorCode === 'SOURCE_RATE_LIMIT' ? '来源限流，稍后继续' : '稍后继续')
        : job?.status === 'cancelled' ? '已停止'
          : job?.status === 'completed_with_errors' ? '部分照片未转存'
            : otherSkipped && hasIssues ? '部分素材已跳过' : '转存完成';
  const currentJob = job && job.id === jobId && Number(job.projectId) === Number(projectId);
  const showJob = currentJob && !(job.status === 'completed' && dismissed);

  if (!currentJob && !sources.length && !error) return null;
  return (
    <section className="external-import-status" aria-label="链接转存状态">
      {showJob ? (
        <div className="external-import-banner" aria-live="polite">
          <div className="external-import-banner-main">
            <span className={`external-import-state-dot is-${job.status}`} aria-hidden="true" />
            <strong>{stateLabel}</strong>
            <span className="external-import-banner-title" title={job.sourceTitle}>{job.sourceTitle}</span>
            <span className="external-import-banner-counts">
              发现 {job.discoveredCount}{job.reportedTotal ? ` / ${job.reportedTotal}` : ''} · 转存 {done}
              {existing ? ` · 已有 ${existing}` : ''}{otherSkipped ? ` · 跳过 ${otherSkipped}` : ''}{failed ? ` · 失败 ${failed}` : ''}
            </span>
            <div className="external-import-banner-actions">
              {job.canControl && ACTIVE.has(job.status) && !job.cancelRequested ? (
                <Button type="tertiary" size="small" loading={busy} onClick={() => handleAction('stop')}>停止</Button>
              ) : null}
              {job.canControl && ['cancelled', 'completed_with_errors'].includes(job.status) ? (
                <Button type="tertiary" size="small" loading={busy} onClick={() => handleAction('resume')}>继续转存</Button>
              ) : null}
              {job.status === 'completed' ? (
                <Button type="tertiary" size="small" onClick={() => dismissJob(true)}>收起状态</Button>
              ) : null}
              {hasIssues ? (
                <Button type="tertiary" size="small" aria-expanded={showIssues} onClick={toggleIssues}>
                  {showIssues ? '收起详情' : '查看详情'}
                </Button>
              ) : null}
            </div>
          </div>
          {ACTIVE.has(job.status) ? (
            <ProgressTrack className="external-import-track" label="链接转存进度" max={knownTotal}
              value={determinate ? done + skipped + failed : null} />
          ) : null}
          {job.cancelRequested && ACTIVE.has(job.status) ? <span className="external-import-detail">当前照片完成后停止</span> : null}
          {job.activeFileName && job.status === 'running' ? <span className="external-import-detail">正在处理 {job.activeFileName}</span> : null}
          {showIssues ? (
            <div className="external-import-issues">
              {job.scanErrorCode ? <div>解析：{ISSUE_LABELS[job.scanErrorCode] || job.scanErrorCode}</div> : null}
              {(issuesPage?.issues || job.issues || []).map((issue) =>
                <div key={issue.id}>{issue.filename} · {ISSUE_LABELS[issue.errorCode] || '转存失败'}</div>)}
              {issuesPage?.hasMore ? <Button type="tertiary" size="small" loading={issueBusy} onClick={() => readIssues(issuesPage.issues.at(-1)?.id)}>加载更多</Button> : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {currentJob && !showJob ? <div><Button type="tertiary" size="small" onClick={() => dismissJob(false)}>查看上次转存</Button></div> : null}
      {sources.length ? (
        <div className="external-import-sources">
          {sources.map((source) => <div className="external-import-source" key={source.id}>
            <span>部分照片转存自 <strong>{source.title || source.domain}</strong> · {source.domain}</span>
            <span>{source.photoCount || 0} 张 · {new Date(source.startedAt).toLocaleDateString('zh-CN')}</span>
            {source.url ? <a href={source.url} target="_blank" rel="noopener noreferrer">来源</a> : null}
            {source.url ? <button type="button" onClick={() => handleHideSource(source.id)} aria-label={`隐藏 ${source.domain} 来源记录`}>隐藏</button> : null}
          </div>)}
        </div>
      ) : null}
      {error ? <div className="external-import-status-error" role="alert">{error}</div> : null}
    </section>
  );
}

export default function ExternalImportStatus(props) {
  const scope = React.useSyncExternalStore(subscribeImportScope, importScopeKey, importScopeKey);
  return <ExternalImportPanel key={JSON.stringify([props.projectId, scope])} {...props} scope={scope} />;
}
