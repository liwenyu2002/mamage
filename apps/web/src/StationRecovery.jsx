import React from 'react';
import { getPreviousSelectionIds, MAX_COUNT } from './services/transferStore';
import { readStationItems } from './services/stationItems';
import { countMediaItems, formatMediaSummary, getPhotoId } from './utils/photoMedia';
import storeTransferItems from './storeTransferItems';

function recoverySummary(batch, deferred) {
  if (!batch.length) return '本组没有可找回的旧素材';
  const summary = `可找回 ${formatMediaSummary(countMediaItems(batch))}`;
  return deferred ? `${summary}，空间不足，另有 ${deferred} 项暂不存入` : summary;
}

export default function StationRecovery({ items }) {
  const [previous] = React.useState(getPreviousSelectionIds);
  const [review, setReview] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const controller = React.useRef(null);
  React.useEffect(() => () => controller.current?.abort(), []);
  const remaining = Math.max(0, MAX_COUNT - items.length);
  const { candidates, stale } = React.useMemo(() => {
    const current = new Set(items.map(getPhotoId));
    // Another tab can use up space or store part of the reviewed batch.
    const stale = review && (review.length > remaining || review.some(id => current.has(id)));
    return { candidates: previous.filter(id => !current.has(id)), stale };
  }, [items, previous, review, remaining]);
  if (!candidates.length) return null;
  const confirming = review && !stale;
  const available = confirming ? review : candidates;

  const restore = async () => {
    if (controller.current || !remaining || !available.length) return;
    if (stale) setReview(null);
    setBusy(true);
    setMessage('');
    const task = new AbortController();
    controller.current = task;
    try {
      // Recheck the confirmed subset in case sharing was withdrawn during review.
      const permitted = (await readStationItems(available, task.signal)).filter(row => row.url || row.thumbUrl || row.playbackUrl);
      if (task.signal.aborted) return;
      if (!confirming) {
        const batch = permitted.slice(0, remaining);
        setReview(batch.map(getPhotoId));
        setMessage(recoverySummary(batch, permitted.length - batch.length));
      } else {
        if (permitted.length) await storeTransferItems(permitted);
        if (!task.signal.aborted) {
          setReview(null);
          setMessage(permitted.length < available.length ? '部分素材已不可用' : '');
        }
      }
    } catch (error) {
      if (!task.signal.aborted && error.name !== 'AbortError') setMessage('暂时无法核对，请重试');
    } finally {
      if (!task.signal.aborted) setBusy(false);
      controller.current = null;
    }
  };
  const status = !remaining ? '中转站已满，请先移出素材' : stale ? '中转站已变化，请重新核对' : message || '旧版中转站';
  return <div className="transfer-preview-controls" role="group" aria-label="旧版中转站">
    <span className="transfer-preview-summary" role="status">{busy ? '正在核对本组权限' : status}</span>
    {available.length > 0 && <button type="button" disabled={busy || !remaining} onClick={restore}>{confirming ? '存入本组' : '找回旧选择'}</button>}
    {confirming && <button type="button" disabled={busy} onClick={() => {
      setReview(null);
      setMessage('');
    }}>{review.length ? '取消' : '返回'}</button>}
  </div>;
}
