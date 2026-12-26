import React from 'react';
import { getPreviousSelectionIds } from './services/transferStore';
import { readStationItems } from './services/stationItems';
import { countMediaItems, formatMediaSummary, getPhotoId } from './utils/photoMedia';
import storeTransferItems from './storeTransferItems';

export default function StationRecovery({ items }) {
  const [previous] = React.useState(getPreviousSelectionIds);
  const [review, setReview] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const controller = React.useRef(null);
  React.useEffect(() => () => controller.current?.abort(), []);
  const available = React.useMemo(() => {
    const current = new Set(items.map(getPhotoId));
    return (review ?? previous).filter(id => !current.has(id));
  }, [items, previous, review]);

  const restore = async () => {
    if (controller.current || !available.length) return;
    setBusy(true);
    setMessage('');
    const task = new AbortController();
    controller.current = task;
    try {
      // Recheck the confirmed subset in case sharing was withdrawn during review.
      const permitted = (await readStationItems(available, task.signal)).filter(row => row.url || row.thumbUrl || row.playbackUrl);
      if (task.signal.aborted) return;
      if (!review) {
        setReview(permitted.map(getPhotoId));
        setMessage(permitted.length ? `可找回 ${formatMediaSummary(countMediaItems(permitted))}` : '本组没有可找回的旧素材');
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
  if (!previous.length || (!available.length && !message)) return null;
  return <div className="transfer-preview-controls" role="group" aria-label="旧版中转站">
    <span className="transfer-preview-summary" role="status">{busy ? '正在核对本组权限' : message || '旧版中转站'}</span>
    {available.length > 0 && <button type="button" disabled={busy} onClick={restore}>{review ? '存入本组' : '找回旧选择'}</button>}
    {review && <button type="button" disabled={busy} onClick={() => {
      setReview(null);
      setMessage('');
    }}>{review.length ? '取消' : '返回'}</button>}
  </div>;
}
