import React from 'react';
import { Button } from './ui';
import { activityRequest } from './activityAssetsApi';

export function archiveImageMessage(images) {
  if (!images?.missing) return '';
  const counts = `${images.saved}/${images.saved + images.missing} 张配图已存档`;
  const note = {
    busy: '归档繁忙，稍后可重试',
    limit: '已达到配图存档上限',
    source_changed: '原文已变化',
    archive_unverified: '存档图文无法核对',
    source_unavailable: '暂时无法核对原文',
    access_changed: '关联或权限已变化',
  }[images.reason];
  return note ? counts + '，' + note : counts;
}

export default function ArticleArchiveRetry({ eventId, assetId, images, onResult }) {
  const pending = React.useRef(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  React.useEffect(() => () => pending.current?.abort(), []);

  if (images?.retryable !== true || !eventId || !assetId) return null;
  async function retry() {
    if (pending.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    setBusy(true);
    setError('');
    try {
      const result = await activityRequest(`/events/${encodeURIComponent(eventId)}/assets/${encodeURIComponent(assetId)}`,
        { method: 'PATCH', body: { action: 'retryArchiveImages' }, signal });
      if (!signal.aborted) onResult(result.images);
    } catch (failure) {
      if (!signal.aborted) setError(failure.message || '配图暂时无法补存');
    } finally {
      if (pending.current === controller) pending.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }
  return <>
    <Button size="small" theme="borderless" loading={busy} onClick={retry}>重试配图</Button>
    {error && <span role="alert">{error}</span>}
  </>;
}
