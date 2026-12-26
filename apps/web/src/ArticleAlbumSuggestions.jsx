import React from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Button } from './ui';
import { activityRequest } from './activityAssetsApi';
import { pollWhileVisible } from './services/visiblePolling';
import { buildPhotoFocusUrl } from './utils/photoFocus';
import './ArticleAlbumSuggestions.css';

// One read for the whole list. Matching photos and reading articles have their own lifecycles.
export function useArticleAlbums(projectId, canSuggestAlbums, articles) {
  const ids = canSuggestAlbums === true && projectId ? articles?.map(item => item.id).join(',') : '';
  const [result, setResult] = React.useState(null);
  const [revision, refresh] = React.useReducer(n => n + 1, 0);

  React.useEffect(() => {
    if (!ids) {
      setResult(null);
      return;
    }
    let until = Date.now() + 120_000;
    let delay = 3000;
    let deferredUntil = 0;
    return pollWhileVisible(async signal => {
      if (Date.now() >= until) return null;
      if (Date.now() < deferredUntil) return deferredUntil - Date.now();
      const { pending, suggestions, retryAfterMs } = await activityRequest(`/albums/${projectId}/article-albums`, { signal });
      if (signal.aborted) return null;
      const byAsset = new Map();
      for (const item of suggestions) {
        const id = String(item.assetId);
        if (!byAsset.has(id)) byAsset.set(id, []);
        byAsset.get(id).push(item);
      }
      setResult(byAsset.size ? { projectId, ids, revision, byAsset } : null);
      const next = delay;
      delay = Math.min(6000, delay + 1000);
      if (pending === true) return Date.now() + next < until ? next : null;
      if (!deferredUntil && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
        const wait = Math.max(1000, retryAfterMs);
        deferredUntil = Date.now() + wait;
        until = deferredUntil + 120_000;
        return wait;
      }
      return null;
    }, null, error => {
      if ([401, 403, 404].includes(error.status)) setResult(null);
    });
  }, [projectId, ids, revision]);

  return ids && result?.projectId === projectId && result.ids === ids ? { ...result, refresh } : null;
}

function AlbumMatch({ item, albums, disabled, onHandled }) {
  const [confirming, setConfirming] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [failure, setFailure] = React.useState(null);
  const error = failure?.revision === albums.revision ? failure.reason : '';
  const pending = React.useRef(null);
  const description = React.useId();
  const { projectId, assetId, title, day, count, version } = item;
  const previews = confirming && count > 0 && Array.isArray(item.previews)
    ? item.previews.filter(photo => photo?.id && photo.thumbUrl).slice(0, 3) : [];
  React.useEffect(() => () => pending.current?.abort(), []);

  function confirm(value) {
    setFailure(null);
    setConfirming(value);
  }

  async function save(action) {
    if (pending.current || disabled) return;
    const controller = new AbortController();
    pending.current = controller;
    setSaving(true);
    setFailure(null);
    try {
      const result = await activityRequest(`/albums/${albums.projectId}/articles/${assetId}/related-albums`, {
        method: 'POST', body: { projectId, version, action }, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (result?.ok !== true) throw new Error();
      onHandled(projectId, action === 'link' ? '已关联这篇报道' : '已忽略建议');
      // Another suggestion for the same destination may share the dismissal
      // or need a new version because the first link created an event.
      if ([...albums.byAsset].some(([id, items]) =>
        id !== String(assetId) && items.some(item => item.projectId === projectId))) albums.refresh();
    } catch (err) {
      if (controller.signal.aborted) return;
      if ([401, 403, 404].includes(err.status)) return onHandled(projectId, '');
      const stale = [409, 410, 412].includes(err.status);
      if (stale) setConfirming(false);
      setFailure({ revision: albums.revision, reason: stale ? 'stale' : 'failed' });
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  return <div className="article-albums__item" role="group" aria-label={title} onKeyDown={event => {
    if (confirming && event.key === 'Escape' && !saving) {
      event.preventDefault();
      event.stopPropagation();
      confirm(false);
    }
  }}>
    <div className="article-albums__match">
      <a href={buildPhotoFocusUrl(projectId)} target="_blank" rel="noopener noreferrer" title={title}>
        {title} <ArrowUpRight size={13} aria-hidden="true" />
      </a>
      <span>{count === 0 ? '名称和日期吻合' : `匹配 ${count} 张配图`}</span>
      {day && <span>目标日期 <time dateTime={day}>{day}</time></span>}
    </div>
    {confirming && <>
      <span id={description} className="article-albums__note">
        只将这篇报道关联到「{title}」，不会合并相册或带入其他报道。
      </span>
      {previews.length > 0 && <div className="article-albums__previews">
        {previews.map(({ id, thumbUrl }, index) => <a key={id} href={buildPhotoFocusUrl(projectId, id)}
          target="_blank" rel="noopener noreferrer" aria-label={`在「${title}」中定位配图 ${index + 1}`}
          title="在新标签页中定位这张配图">
          <img src={thumbUrl} alt="" decoding="async" />
        </a>)}
      </div>}
    </>}
    {error && <span className="article-albums__note" role="alert">
      {error === 'stale' ? '建议已过期，请重新核对。' : '操作失败，请重试。'}
    </span>}
    <div className="article-albums__actions" aria-busy={saving}>
      {error === 'stale' ? <Button size="small" disabled={disabled} onClick={albums.refresh}>刷新建议</Button> : <>
        <Button size="small" type={confirming ? 'primary' : 'default'} onDemand disabled={disabled || saving}
          aria-describedby={confirming ? description : undefined}
          onClick={() => confirming ? save('link') : confirm(true)}>{confirming ? '确认关联' : '关联'}</Button>
        <Button size="small" theme="borderless" disabled={disabled || saving}
          onClick={() => confirming ? confirm(false) : save('dismiss')}>{confirming ? '取消' : '忽略'}</Button>
      </>}
    </div>
  </div>;
}

export default function ArticleAlbumSuggestions({ albums, assetId, disabled }) {
  const [expanded, setExpanded] = React.useState(false);
  const [handled, setHandled] = React.useState([]);
  const [notice, setNotice] = React.useState('');
  const items = (albums.byAsset.get(String(assetId)) || []).filter(item => !handled.includes(item.projectId));
  React.useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 2500);
    return () => clearTimeout(timer);
  }, [notice]);

  function finish(projectId, message) {
    // A poll already in flight can still contain the just-processed suggestion.
    setHandled(previous => [...previous, projectId]);
    setNotice(message);
  }

  if (!items.length && !notice) return null;
  return <div className="article-albums">
    {notice && <span role="status">{notice}</span>}
    {items.length > 0 && <>
      <div className="article-albums__heading">
        发现相关相册
        {items.length > 1 && <Button theme="borderless" size="small" aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : `另有 ${items.length - 1} 本`}</Button>}
      </div>
      {items.map((item, index) => <div key={`${item.projectId}:${item.version}`} hidden={index > 0 && !expanded}>
        <AlbumMatch item={item} albums={albums} disabled={disabled} onHandled={finish} />
      </div>)}
    </>}
  </div>;
}
