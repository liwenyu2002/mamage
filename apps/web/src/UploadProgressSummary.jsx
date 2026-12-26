import { formatBytes } from './utils/formatBytes';
import React from 'react';
import ProgressTrack from './ui/ProgressTrack';
import { Button } from './ui';
import { IconChevronRight } from './ui/icons';
import {
  formatUploadRemainingTime,
  getUploadPhaseLabel,
  getUploadProgressTitle,
} from './utils/uploadProgress';
import './UploadProgressSummary.css';

export function UploadReceiptNotice({ count }) {
  if (!count) return null;
  return (
    <div className="upload-summary upload-review" role="status">
      <strong>{count} 个文件尚未确认上传结果，已锁定原环节</strong>
      <p>点「核对并重试」可收回执或继续完成原环节的上传。确认后如需换环节，请在相册中移动。刷新或关闭后，请从上传窗口恢复。如果找不到记录，请先到原环节核对再重新选图。</p>
    </div>
  );
}

export function UploadReviewNotice({ files, projectId }) {
  if (!files.length) return null;
  return (
    <div className="upload-summary upload-review" role="status">
      <strong>{files.length} 个文件需要核对</strong>
      <p>服务器未能确认上传结果。请打开相册查看这些文件是否已入库。</p>
      <ul>{files.map(({key, file}) => <li key={key}>{file.name}</li>)}</ul>
      <a href={`/?projectId=${encodeURIComponent(projectId)}`} target="_blank" rel="noreferrer">打开相册核对（新窗口）</a>
    </div>
  );
}

export default function UploadProgressSummary({ progress }) {
  const [detailsOpen, setDetailsOpen] = React.useState(false);
  const [now, setNow] = React.useState(Date.now);
  const waitingSince = progress?.activePhase === 'completing' ? progress.activeUpdatedAt : null;
  React.useEffect(() => {
    if (!waitingSince) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waitingSince]);
  React.useEffect(() => {
    if (progress?.failedFiles) setDetailsOpen(true);
  }, [progress?.failedFiles]);
  if (!progress) return null;

  const total = progress.totalFiles || progress.order?.length || 0;
  const finished = (progress.completedFiles || 0) + (progress.failedFiles || 0) + (progress.reviewFiles || 0);
  const transferringDone = total > finished && progress.totalBytes > 0
    && progress.loadedBytes >= progress.totalBytes;
  const waitingRetries = Object.values(progress.items || {}).filter(item => item.cancelRetry);
  const reportedPercent = Math.max(0, Math.min(100, Number(progress.percent) || 0));
  const percent = progress.totalBytes > 0 && progress.loadedBytes < progress.totalBytes
    ? Math.min(99, reportedPercent)
    : reportedPercent;
  const title = transferringDone ? '传输完成，处理中' : getUploadProgressTitle(progress);
  const activeLabel = progress.activeFileName
    ? `${getUploadPhaseLabel(progress.activePhase)} · ${progress.activeFileName}`
    : (progress.failedFiles ? `${progress.failedFiles} 个文件上传失败` : `${finished} / ${total} 个文件已完成`);
  const waitingSeconds = waitingSince ? Math.floor((now - waitingSince) / 1000) : 0;
  const timing = waitingSince
    ? waitingSeconds > 0 ? `已等待 ${formatUploadRemainingTime(waitingSeconds)}` : ''
    : !transferringDone && progress.activePhase === 'uploading' && progress.remainingSeconds != null
    ? `约剩 ${formatUploadRemainingTime(progress.remainingSeconds)}`
    : '';

  return (
    <section className="upload-summary" aria-label="上传进度">
      <div className="upload-summary-head">
        <div className="upload-summary-heading">
          <strong aria-live="polite">{title}</strong>
          <span>已完成 {progress.completedFiles || 0} / {total}{progress.failedFiles ? ` · ${progress.failedFiles} 个失败` : ''}{progress.reviewFiles ? ` · ${progress.reviewFiles} 个待核对` : ''}</span>
        </div>
        <div className="upload-summary-metric">
          <b>{transferringDone ? '处理中' : `${percent}%`}</b>
          <small>{formatBytes(progress.loadedBytes)} / {formatBytes(progress.totalBytes)}</small>
        </div>
      </div>
      <ProgressTrack className="upload-summary-track" label="文件传输进度" value={percent} />
      <div className="upload-summary-activity">
        <span title={activeLabel}>{activeLabel}</span>
        {timing ? <span>{timing}</span> : null}
        {waitingRetries.length > 0 && (
          <Button size="small" aria-label="取消等待重试"
            onClick={() => waitingRetries.forEach(item => item.cancelRetry())}>取消等待</Button>
        )}
      </div>
      {total > 1 || progress.failedFiles ? (
        <details className="upload-summary-details" open={detailsOpen} onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
          <summary>
            <span>文件明细</span>
            <IconChevronRight aria-hidden="true" />
          </summary>
          {detailsOpen ? <div className="upload-summary-files">
            {(progress.order || []).map((key) => progress.items?.[key]).filter(Boolean).map((item) => {
              const failed = item.phase !== 'unconfirmed' && (item.status === 'rejected' || item.phase === 'failed');
              const done = item.status === 'fulfilled' || item.phase === 'done';
              const error = failed && (item.error?.userMessage || item.error?.message || (typeof item.error === 'string' ? item.error : ''));
              return (
                <div className={`upload-summary-file${failed ? ' is-failed' : done ? ' is-done' : ''}`} key={item.key}>
                  <span className="upload-summary-file-name" title={item.name}>{item.name}</span>
                  <span className="upload-summary-file-state">{getUploadPhaseLabel(item.phase, item.status)}</span>
                  {error ? <small title={error}>{error}</small> : null}
                </div>
              );
            })}
          </div> : null}
        </details>
      ) : null}
    </section>
  );
}
