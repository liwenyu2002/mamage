import React from 'react';
import { Button } from './ui';

export function isActivitySourceUnavailable(error) {
  return error?.status === 409 && error?.details?.code === 'ACTIVITY_SOURCE_UNAVAILABLE';
}

// Keep source management close to the editable material, even before submission.
// The permission response deliberately does not identify a withdrawn record.
export function ActivityReferences({ sources, onDetach, disabled }) {
  const [confirming, setConfirming] = React.useState(null);
  if (!sources?.length) return null;
  return <details className="news-material-sources" onToggle={event => {
    if (!event.currentTarget.open) setConfirming(null);
  }}>
    <summary>引用报道（{sources.length}）</summary>
    <ul>
      {sources.map(source => {
        const { assetId, eventId, title, url } = source;
        const id = `${eventId}:${assetId}`;
        const shared = sources.some(other => other !== source && other.url === url);
        return <li key={id}>
          <div>
            <strong>{title || '报道'} · {assetId}</strong>
            <Button size="small" theme="borderless" disabled={disabled}
              aria-label={`移除引用 ${assetId}`} onClick={() => setConfirming(id)}>移除引用</Button>
          </div>
          <span>{url}</span>
          {confirming === id && <section>
            <p>{shared ? '其他报道仍引用此链接。' : '会移除单独成行的来源链接。'}{source.excerpts?.length ? '同时移除仍与所选原文一致的摘录，手工改过的文字请自行核对。' : '保留材料中的文字，请检查并删去不再使用的摘录。'}</p>
            <Button size="small" onClick={() => setConfirming(null)}>取消</Button>
            <Button size="small" type="danger" disabled={disabled} onClick={() => {
              setConfirming(null);
              onDetach(source);
            }}>确认移除</Button>
          </section>}
        </li>;
      })}
    </ul>
  </details>;
}

export default function ActivitySourceReview({ error, message, sourceKind, sources = [], onEdit, onChooseReplacement, onChoosePhotos }) {
  if (!message && !sourceKind && !isActivitySourceUnavailable(error)) return null;
  const gallery = sourceKind === 'gallery';
  const unavailable = gallery || sourceKind === 'scope';
  const tip = unavailable ? '图库材料或写稿权限已变化，原稿已保留。请核对工作空间和选图。'
    : '部分报道已更新或无法取用，原稿已保留。请移除旧摘录和引用，再重新选取报道。';
  return <section id="news-sources-warning" className="news-sources-warning" tabIndex={-1} aria-label="活动报道可用性">
    <p role="alert">{tip}</p>
    {!unavailable && sources.length > 0 && <div>
      <strong>本次提交带入的报道</strong>
      <ul>
        {sources.map(({ eventId, assetId, title, url }) => <li key={`${eventId}:${assetId}`}>
          {title || `报道 ${assetId}`}{title && sources.some(other => other.title === title && other.assetId !== assetId) && ` · ${assetId}`}
          {url && <span style={{ overflowWrap: 'anywhere' }}> · {url}</span>}
        </li>)}
      </ul>
    </div>}
    <Button size="small" onClick={onEdit}>检查写作材料</Button>
    {gallery && onChoosePhotos && <Button size="small" onClick={onChoosePhotos}>重新选图</Button>}
    {!unavailable && onChooseReplacement && <Button size="small" onClick={onChooseReplacement}>重新选取报道</Button>}
  </section>;
}
