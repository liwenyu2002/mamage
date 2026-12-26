import React from 'react';
import AlbumFormModal from './AlbumFormModal';
import { Button, Input } from './ui';
import GlassSelect from './ui/GlassSelect';
import { activityRequest } from './activityAssetsApi';
import ArticleArchiveRetry, { archiveImageMessage } from './ArticleArchiveRetry';
import { publicArticleUrl } from './utils/activityIntelImport';
import './ActivityAssetsPanel.css';

function eventLabel(event) {
  return [event.name, event.sectionName, event.date].filter(Boolean).join(' · ');
}

function channelFor(url) {
  const host = new URL(url).hostname;
  if (host === 'mp.weixin.qq.com') return '公众号';
  if (/(^|\.)(xiaohongshu\.com|xhslink\.com)$/.test(host)) return '小红书';
  return '其他';
}

export default function AlbumArticleEdit({ projectId, events, article, onClose, onSaved }) {
  const formId = React.useId();
  const [eventId, setEventId] = React.useState(article?.eventId ?? (events.length === 1 ? events[0].id : null));
  const [title, setTitle] = React.useState('');
  const [link, setLink] = React.useState('');
  const [notice, setNotice] = React.useState(null);
  const [archive, setArchive] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const pending = React.useRef(null);
  React.useEffect(() => () => pending.current?.abort(), []);

  const target = events.find(item => item.id === eventId);
  const url = publicArticleUrl(link.trim());
  const original = publicArticleUrl(article?.url || '');
  const invalid = link.trim() && !url ? '请填写不含登录凭据的公开原文链接' : '';
  const ready = (!events.length || target) && (article || (url && title.trim()));
  const previousState = notice?.previousState;
  const action = article ? '确认移除' : previousState === 'excluded' ? '恢复关联' : previousState ? '确认关联' : '添加并关联';

  async function submit(event) {
    event.preventDefault();
    if (!ready || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    const scope = target ? { eventId: target.id, version: target.version } : {};
    const path = `/albums/${projectId}/articles`;
    try {
      const result = await activityRequest(article ? path + '/' + article.id : path, {
        method: article ? 'DELETE' : 'POST', signal: controller.signal,
        body: article ? scope : { ...scope, url, title: title.trim(), channel: channelFor(url), previousState },
      });
      if (controller.signal.aborted) return;
      if (result?.images?.missing > 0) setArchive(result);
      else onSaved(article && { ...scope, url: article.url, previousState: 'excluded' });
    } catch (err) {
      if (controller.signal.aborted) return;
      const code = err.details?.error;
      setNotice({ message: err.message || '操作失败，请重试',
        previousState: code === 'ARTICLE_EXCLUDED' ? 'excluded' : code === 'ARTICLE_PENDING' ? 'pending' : null,
        stale: code === 'ACTIVITY_CHANGED' || [403, 404].includes(err.status) });
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  if (archive) return <AlbumFormModal visible title="报道已关联" width={430} className="activity-assets-panel"
    onCancel={() => onSaved()} footer={<Button onClick={() => onSaved()}>完成</Button>}>
    <p role="status">{archiveImageMessage(archive.images) || '配图已存档'}</p>
    <ArticleArchiveRetry eventId={archive.eventId} assetId={archive.id} images={archive.images}
      onResult={images => setArchive(previous => ({ ...previous, images }))} />
  </AlbumFormModal>;

  const close = () => { if (!pending.current) onClose(notice?.stale); };
  return <AlbumFormModal visible title={article ? '移除关联' : '添加相关文章'} width={430}
    className="activity-assets-panel" onCancel={close} closable={!busy} maskClosable={!busy}
    footer={<>
      <Button disabled={busy} onClick={close}>取消</Button>
      {notice?.stale ? <Button type="primary" onClick={close}>刷新列表</Button>
        : <Button type={article ? 'danger' : 'primary'} form={formId} htmlType="submit"
          loading={busy} disabled={!ready}>{action}</Button>}
    </>}>
    <form className="activity-flow" id={formId} onSubmit={submit}>
      {article ? <>
        <p>从「{eventLabel(target)}」移除《{article.title}》？</p>
        <p className="activity-muted">{[article.sourceLabel || article.channel, article.publishedAt,
          original && new URL(original).hostname].filter(Boolean).join(' · ')}</p>
      </> : <>
        {events.length > 1 ? <GlassSelect label="关联场次" placeholder="选择场次" value={eventId}
          options={events.map(item => ({ value: item.id, label: eventLabel(item) }))}
          onChange={value => { setEventId(value); setNotice(null); }} disabled={busy} />
          : <p className="activity-muted">{target ? `关联到「${eventLabel(target)}」` : '按相册名称创建场次，关联整本相册。'}</p>}
        <div className="album-field">
          <label className="album-field-label" htmlFor={formId + '-url'}>原文链接</label>
          <Input id={formId + '-url'} type="url" inputMode="url" placeholder="https://" required maxLength={8192}
            value={link} disabled={busy} onChange={value => { setLink(value); setNotice(null); }} />
        </div>
        <div className="album-field">
          <label className="album-field-label" htmlFor={formId + '-title'}>报道标题</label>
          <Input id={formId + '-title'} required maxLength={255} value={title} disabled={busy}
            onChange={value => { setTitle(value); setNotice(null); }} />
        </div>
      </>}
      {target?.albumCount > 1 && <p className="activity-note">此场次的 {target.albumCount} 本相册将同步{article ? '移除' : '添加'}这篇文章。</p>}
      {article && <p className="activity-muted">保留照片和原文，该链接不再向本场推荐。</p>}
      {(invalid || notice) && <span role="alert">{invalid || notice.message}</span>}
    </form>
  </AlbumFormModal>;
}

export function ArticleUndo({ projectId, removed, onRestore }) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [archive, setArchive] = React.useState(null);
  const pending = React.useRef(null);
  React.useEffect(() => () => pending.current?.abort(), []);
  async function restore() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      const result = await activityRequest(`/albums/${projectId}/articles`, { method: 'POST', body: removed, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (result?.images?.missing > 0) setArchive(result);
      else onRestore();
    } catch (err) {
      if (!controller.signal.aborted) setError(err.message || '暂时无法撤销');
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  if (archive) return <div className="album-articles__undo">
    <span role="status">已恢复关联 · {archiveImageMessage(archive.images) || '配图已存档'}</span>
    <ArticleArchiveRetry eventId={archive.eventId} assetId={archive.id} images={archive.images}
      onResult={images => setArchive(previous => ({ ...previous, images }))} />
    <Button size="small" theme="borderless" onClick={() => onRestore()}>完成</Button>
  </div>;
  return <p className="album-articles__undo">
    <span role="status">{error || '已移除关联'}</span>
    <Button size="small" theme="borderless" onClick={restore} loading={busy}>撤销</Button>
  </p>;
}
