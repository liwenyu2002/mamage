import React from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, ExternalLink, Link2, Plus, Search, Undo2 } from 'lucide-react';
import { Button, DateTimePicker, Input, TextArea } from './ui';
import GlassSelect from './ui/GlassSelect';
import { GlassTabs } from './components/liquid-glass/glass-tabs';
import AlbumFormModal from './AlbumFormModal';
import ArticleAlbumSuggestions, { useArticleAlbums } from './ArticleAlbumSuggestions';
import ActivityIntelImport from './ActivityIntelImport';
import ArticleLinkFields from './ArticleLinkFields';
import { reportLink, xiaohongshuTitleSearch } from './utils/activityIntelImport';
import { isXiaohongshuHost, xiaohongshuNoteUrl } from '../../server/lib/editor_shared/xiaohongshu.mjs';
import ArticleArchiveRetry, { archiveImageMessage } from './ArticleArchiveRetry';
import { activityRequest } from './activityAssetsApi.js';
import { copyText } from './utils/clipboard';
import './ActivityAssetsPanel.css';

const channels = ['公众号', '官网新闻', '小红书', '视频号', '其他'];
const states = { pending: '待核对', linked: '已确认', excluded: '已排除' };
const emptyReport = { title: '', url: '', channel: '公众号', publishedAt: '', summary: '' };

function scopeLabel(event) {
  return event.sectionId == null ? '整册' : event.sectionName || '环节待核实';
}

function uniqueReports(items, assets = []) {
  // Sources have independent IDs but can recommend the same URL.
  const keys = ({ articleId, intelId, reportKey, url }) => [
    articleId != null && `article-${articleId}`, intelId != null && `intel-${intelId}`,
    reportKey && `report-${reportKey}`, xiaohongshuNoteUrl(url) || url,
  ].filter(Boolean);
  const known = new Set(assets.flatMap(keys));
  return items.filter(item => {
    const ids = keys(item);
    // Saved reports may only retain the URL. Remember the candidate key as well.
    const duplicate = ids.some(id => known.has(id));
    ids.forEach(id => known.add(id));
    return !duplicate;
  });
}

function reportRowKey(item) {
  if (item.id != null) return `asset-${item.id}`;
  if (item.reportKey) return `report-${item.reportKey}`;
  if (item.intelId != null) return `intel-${item.intelId}-${item.version}`;
  if (item.articleId != null) return `article-${item.articleId}-${item.revisionId}`;
  return xiaohongshuNoteUrl(item.url) || item.url;
}

function reportOrigin(item, previewSource) {
  if (item.fromWeb && item.fromDirectory) return '公开目录';
  if (item.fromWeb) return item.fromSubscription ? '情报引擎' : 'DeepSeek 检索';
  if (item.reportKey) return '受信来源';
  if (previewSource) return previewSource;
  if (item.intelId != null) return '情报引擎';
  if (item.articleId != null) return '公众号观察库';
  // Saved trusted reports can share the same channel and empty IDs as manual entries.
  return item.sourceLabel || item.channel === '其他' ? '' : '手动补充';
}

function AlbumNames({ albums }) {
  return albums.length > 0 && <p className="activity-muted">
    关联相册 · {albums.map(album => album.title + (album.sectionId == null ? '' : `（${scopeLabel(album)}）`)).join('、')}
  </p>;
}

function Retry({ message, onRetry }) {
  return <div className="activity-row" role="alert">
    <span>{message}</span><Button size="small" onClick={onRetry}>重试</Button>
  </div>;
}

function OptionalDate({ label, value, onChange, disabled }) {
  return <div className="album-field">
    <span className="album-field-label">{label}<span className="album-field-optional">可选</span></span>
    <DateTimePicker dateOnly followScroll clearable popoverClassName="album-form-calendar"
      value={value} onChange={onChange} title={label} placeholder={`选择${label}`} disabled={disabled} />
  </div>;
}

function ExistingEvents({ associated, busy, onSelect, initialQuery }) {
  const [query, setQuery] = React.useState(initialQuery);
  const [events, setEvents] = React.useState(null);
  const [error, setError] = React.useState('');
  const [retry, setRetry] = React.useState(0);
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    setEvents(null);
    const timer = setTimeout(() => {
      activityRequest(`/events?q=${encodeURIComponent(query.trim())}&attach=1`, { signal }).then(result => {
        if (!signal.aborted) setEvents(result.events);
      }).catch(err => {
        if (!signal.aborted) setError(err.message || '未能加载已有场次');
      });
    }, query ? 250 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, retry]);

  return <>
    <Input prefix={<Search size={16} />} aria-label="搜索活动名称" placeholder="搜索活动名称"
      showClear maxLength={200} value={query} onChange={setQuery} disabled={busy} />
    {error ? <Retry message={error} onRetry={() => setRetry(n => n + 1)} />
      : !events ? <p role="status">正在查找场次…</p>
        : events.length === 0 && <p className="activity-muted" role="status">没有找到场次，试试其他名称或新建场次。</p>}
    {events?.map(event => {
      const attached = associated.some(item => item.id === event.id);
      return <div className="activity-row activity-result" key={event.id}>
        <div>
          <strong>{event.name}</strong>
          <p className="activity-muted">{event.date || '活动日期未填'} · 已确认 {event.linkedCount} 条</p>
          <AlbumNames albums={event.albums} />
        </div>
        <Button size="small" onDemand disabled={busy || attached}
          aria-label={`${attached ? '已关联' : '关联'} ${event.name}`} onClick={() => onSelect(event.id)}>
          {attached ? '已关联' : '关联'}
        </Button>
      </div>;
    })}
  </>;
}

function AddEvent({ album, albumTitle, albumDate, initialQuery, busy, mode, onModeChange, formActions, onSubmit, onConfirmAlbum, onCancel }) {
  const suggestion = album.events.length ? null : album.suggestedEvent;
  const [name, setName] = React.useState(suggestion?.name?.trim() || albumTitle);
  const [date, setDate] = React.useState(suggestion?.date || albumDate);
  const [sectionId, setSectionId] = React.useState(null);
  const nameId = React.useId();
  const formId = React.useId();
  const canSubmit = !busy && name.trim() && name.length <= 200;
  const monitor = Array.isArray(album.monitorHints) ? album.monitorHints : [];
  const intel = Array.isArray(album.intelHints) ? album.intelHints : [];
  const hints = album.canEdit && !album.events.length ? uniqueReports([...monitor, ...intel]) : [];
  const hasWeb = hints.some(item => item.fromWeb);
  const canConfirm = item => album.canEdit === true && sectionId == null && item.fromWeb === true && item.reportKey &&
    (item.state == null || item.state === 'pending');
  return <>
    <div className="activity-row">
      <strong>{album.events.length ? '添加场次' : '本册还没有关联场次'}</strong>
      {album.events.length > 0 && <Button size="small" theme="borderless" disabled={busy} onClick={onCancel}>返回资料</Button>}
    </div>
    <p className="activity-muted">{albumTitle} · 同一场次下的相册共用报道和核对结果。</p>
    {hints.length > 0 && <details className="activity-hints" open={hasWeb}>
      <summary>{hasWeb ? '待核对报道' : monitor.length ? '推荐报道' : '情报引擎推荐'} · {hints.length} 条</summary>
      <p className="activity-muted">{hasWeb && hints.some(canConfirm)
        ? <>「确认关联本册」会按相册名「{albumTitle}」新建场次，关联整册并仅确认所选报道。也可在下方关联已有场次，再逐条核对。</>
        : <>{hasWeb ? '请先关联场次' : '请先选对场次'}，再逐条核对。关联场次不会自动确认报道。</>}</p>
      {hints.map(item => <Report key={reportRowKey(item)} item={item}
        busy={busy} onConfirmAlbum={canConfirm(item) ? onConfirmAlbum : undefined}
        previewSource={monitor.includes(item) ? '公众号观察库' : '情报引擎'} />)}
    </details>}
    <GlassTabs className="activity-tabs" aria-label="添加场次方式" value={mode}
      onValueChange={next => { if (!busy) onModeChange(next); }}
      options={[{ value: 'existing', label: '关联已有场次' }, { value: 'new', label: '新建场次' }]} />
    {album.sections.length ? <GlassSelect label="本册范围" value={sectionId ?? 0}
      disabled={busy} onChange={id => setSectionId(id || null)}
      options={[{ value: 0, label: '整册' }, ...album.sections.map(section => ({ value: section.id, label: section.name }))]} />
      : <p className="activity-muted">本册未设置环节，将关联整册。</p>}
    {mode === 'existing' ? <ExistingEvents initialQuery={initialQuery} associated={album.events}
      busy={busy} onSelect={eventId => onSubmit({ eventId, sectionId })} />
      : <form id={formId} className="activity-flow" onSubmit={event => {
        event.preventDefault();
        if (canSubmit) onSubmit({ name: name.trim(), date: date || null, sectionId });
      }}>
        <div className="album-field">
          <label className="album-field-label" htmlFor={nameId}>活动名称</label>
          <Input id={nameId} required maxLength={200} disabled={busy} value={name} onChange={setName}
            placeholder="填写活动名称和期次" />
          {name.length > 200 && <span role="alert">活动名称最多 200 字，请缩短后再提交。</span>}
        </div>
        <OptionalDate label="活动日期" value={date} onChange={setDate} disabled={busy} />
      </form>}
    {mode === 'new' && formActions && createPortal(
      <Button type="primary" htmlType="submit" form={formId} disabled={!canSubmit}>新建并关联</Button>,
      formActions)}
  </>;
}

function ManualReport({ busy, formActions, onSubmit, onCancel }) {
  const [draft, setDraft] = React.useState(emptyReport);
  const [replacement, setReplacement] = React.useState(null);
  const fieldId = React.useId();
  const update = field => value => setDraft(prev => ({ ...prev, [field]: value }));
  function choose({ title, url, channel, summary, publishedAt }) {
    if (busy) return;
    const next = { title: title || '', url: url || '', channel: channels.includes(channel) ? channel : '其他',
      summary: summary || '', publishedAt: publishedAt || '' };
    if (Object.keys(emptyReport).some(key => draft[key] !== emptyReport[key])) setReplacement(next);
    else setDraft(next);
  }
  const { title, url, summary, publishedAt } = draft;
  const trimmedUrl = url.trim();
  const link = reportLink(trimmedUrl, draft.channel);
  const note = link && isXiaohongshuHost(link.hostname);
  const channel = note ? '小红书' : draft.channel;
  const invalid = title.length > 255 ? '报道标题最多 255 字'
    : summary.length > 1000 ? '报道要点最多 1000 字'
      : trimmedUrl && !link ? '请填写公开原文链接或小红书笔记链接' : '';
  const disabled = busy || !!replacement;
  const canSubmit = !disabled && !invalid && title.trim() && trimmedUrl;
  return <>
    <div className="activity-row">
      <strong>补充报道</strong>
      <Button size="small" theme="borderless" disabled={busy} onClick={onCancel}>取消</Button>
    </div>
    <ActivityIntelImport onChoose={choose} />
    {replacement && <div className="activity-note" role="alert">
      <p>用「{replacement.title}」替换已填写的内容？</p>
      <div className="activity-actions">
        <Button onClick={() => setReplacement(null)}>保留原内容</Button>
        <Button type="primary" onClick={() => { setDraft(replacement); setReplacement(null); }}>替换内容</Button>
      </div>
    </div>}
    <form id={fieldId} className="activity-flow" onSubmit={event => {
      event.preventDefault();
      if (canSubmit) onSubmit({ title: title.trim(), url: note ? link.href : trimmedUrl, channel,
        ...(publishedAt && { publishedAt }), ...(summary.trim() && { summary: summary.trim() }) });
    }}>
      <ArticleLinkFields fieldId={fieldId} draft={draft} onChange={setDraft} disabled={disabled} />
      <div className="activity-fields">
        <GlassSelect label="发布渠道" value={channel} options={channels.map(value => ({ value, label: value }))}
          onChange={update('channel')} disabled={disabled || !!note} />
        <OptionalDate label="发布日期" value={publishedAt} onChange={update('publishedAt')} disabled={disabled} />
      </div>
      <div className="album-field">
        <label className="album-field-label" htmlFor={fieldId + '-summary'}>报道要点<span className="album-field-optional">可选</span></label>
        <TextArea id={fieldId + '-summary'} maxLength={1000} value={summary} onChange={update('summary')} disabled={disabled} />
      </div>
      {invalid && <span role="alert">{invalid}</span>}
      <p className="activity-muted">核对确认后才会用于写稿。</p>
    </form>
    {formActions && createPortal(
      <Button type="primary" htmlType="submit" form={fieldId} disabled={!canSubmit}>提交待核对</Button>,
      formActions)}
  </>;
}

function Report({ item, previewSource, canEdit, busy, onReview, onConfirmAlbum, relatedAlbums }) {
  const link = reportLink(item.url, item.channel);
  const note = link && isXiaohongshuHost(link.hostname);
  const search = note && xiaohongshuTitleSearch(item.title);
  const review = item.state || 'pending';
  const source = reportOrigin(item, previewSource);
  return <article className="activity-report">
    <div className="activity-meta">
      <span>{note ? '小红书' : item.sourceLabel || item.channel}</span>
      {item.publishedAt && <span>{item.publishedAt} 发布</span>}
      {source && <span>{source}</span>}
    </div>
    <h3>{link ? <a href={link.href} target="_blank" rel="noopener noreferrer">
      {item.title} <ExternalLink size={14} aria-hidden="true" />
    </a> : item.title}</h3>
    {link && <p className="activity-muted">{link.hostname}
      {search && <> · <a href={search} target="_blank" rel="noopener noreferrer">按标题搜索</a></>}
    </p>}
    {item.summary && <p className="activity-summary">{item.summary}</p>}
    {item.reason && <p className="activity-muted">推荐依据 · {item.reason}</p>}
    {item.stale && <p className="activity-note">原文已更新，写稿使用确认时的版本。</p>}
    {onConfirmAlbum && <div className="activity-actions">
      <Button size="small" type="primary" icon={<Check />} onDemand disabled={busy}
        onClick={() => onConfirmAlbum(item)}>确认关联本册</Button>
    </div>}
    {canEdit && <div className="activity-actions">
      {review === 'pending' ? <>
        <Button size="small" theme="borderless" disabled={busy} onClick={() => onReview(item, 'excluded')}>排除</Button>
        <Button size="small" type="primary" icon={<Check />} onDemand disabled={busy}
          onClick={() => onReview(item, 'linked')}>确认</Button>
      </> : <Button size="small" icon={<Undo2 />} onDemand disabled={busy}
        title="恢复为待核对" onClick={() => onReview(item, 'pending')}>
        {review === 'linked' ? '撤销确认' : '撤销排除'}
      </Button>}
    </div>}
    {review === 'linked' && relatedAlbums &&
      <ArticleAlbumSuggestions albums={relatedAlbums} assetId={item.id} disabled={busy} />}
  </article>;
}

function Reports({ projectId, canSuggestAlbums, assets, suggestions, tab, onTab, onRetry, ...reviewProps }) {
  const pending = assets.filter(item => item.state === 'pending');
  const groups = {
    pending: [...pending, ...uniqueReports(suggestions?.candidates || [], assets)],
    linked: assets.filter(item => item.state === 'linked'),
    excluded: assets.filter(item => item.state === 'excluded'),
  };
  const current = !reviewProps.canEdit ? 'linked' : tab ||
    (suggestions && !suggestions.error && !groups.pending.length && groups.linked.length ? 'linked' : 'pending');
  const relatedAlbums = useArticleAlbums(projectId, canSuggestAlbums, current === 'linked' ? groups.linked : null);
  return <>
    {reviewProps.canEdit ? <GlassTabs className="activity-tabs" aria-label="报道核对状态" value={current} onValueChange={onTab}
      options={Object.entries(states).map(([value, label]) => ({
        value, label: <>{label}<span className="activity-count">{groups[value].length}</span></>,
        'aria-label': `${label} ${groups[value].length}`,
      }))} /> : <strong>已确认 · {groups.linked.length} 条</strong>}
    {current === 'pending' && (!suggestions ? <p role="status">正在查找推荐报道…</p>
      : suggestions.error && <Retry message={suggestions.error} onRetry={onRetry} />)}
    {groups[current].map(item => <Report key={reportRowKey(item)} item={item} relatedAlbums={relatedAlbums} {...reviewProps} />)}
    {!groups[current].length && (current !== 'pending' || suggestions?.candidates) &&
      <p className="activity-empty">暂无{states[current]}的报道</p>}
  </>;
}

export default function ActivityAssetsPanel({ projectId, albumTitle, albumDate, onClose }) {
  const [album, setAlbum] = React.useState(null);
  const [selectedId, setSelectedId] = React.useState(null);
  const [detail, setDetail] = React.useState(null);
  const [suggestions, setSuggestions] = React.useState(null);
  const [readError, setReadError] = React.useState('');
  const [revision, setRevision] = React.useState(0);
  const [screen, setScreen] = React.useState('reports');
  const [addMode, setAddMode] = React.useState('existing');
  const [formActions, setFormActions] = React.useState(null);
  const [tab, setTab] = React.useState(null);
  const [notice, setNotice] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [material, setMaterial] = React.useState('');
  const [relinkName, setRelinkName] = React.useState('');
  const pending = React.useRef(null);
  const content = React.useRef(null);
  const current = album?.events.find(item => item.id === selectedId) ||
    album?.events.find(item => item.webCount > 0) || album?.events[0];
  const eventId = current?.id;
  const adding = album?.canEdit && (screen === 'add' || !current);
  const mayReview = album?.canEdit && current?.canEdit;
  const canEdit = mayReview && detail?.canEdit;
  const canCopy = detail?.assets.some(item => item.state === 'linked');
  const reviewing = !adding && screen === 'reports' && !!current;
  const hasFormAction = adding ? addMode === 'new' : screen === 'manual' && canEdit && !readError;

  React.useLayoutEffect(() => {
    const body = content.current?.parentElement;
    if (body) body.scrollTop = 0;
  }, [screen, eventId]);

  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    activityRequest(`/albums/${projectId}`, { signal }).then(result => {
      if (!signal.aborted) setAlbum(result);
    }).catch(err => {
      if (!signal.aborted) setReadError(err.message || '未能加载相册场次');
    });
    return () => controller.abort();
  }, [projectId, revision]);

  React.useEffect(() => {
    if (!eventId || adding) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    activityRequest(`/events/${eventId}`, { signal }).then(result => {
      if (signal.aborted) return;
      setDetail(result);
      // The detail may revoke access that the album still grants in the picker.
      if (!result.canEdit) setAlbum(prev => prev && ({
        ...prev, events: prev.events.map(item => item.id === eventId ? { ...item, canEdit: false } : item),
      }));
    }).catch(err => {
      if (!signal.aborted) setReadError(err.message || '未能加载场次资料');
    });
    return () => controller.abort();
  }, [eventId, adding]);

  React.useEffect(() => {
    if (!canEdit || adding) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    activityRequest(`/events/${eventId}/candidates`, { signal }).then(result => {
      if (!signal.aborted) setSuggestions(result);
    }).catch(err => {
      if (!signal.aborted) setSuggestions({ error: err.message || '未能加载推荐报道' });
    });
    return () => controller.abort();
  }, [eventId, adding, canEdit]);

  React.useEffect(() => () => pending.current?.abort(), []);

  function navigate(next, nextId = eventId) {
    if (busy) return;
    if (nextId !== eventId || next === 'add') {
      setDetail(null);
      setSuggestions(null);
      setReadError('');
      setTab(null);
    }
    setSelectedId(nextId);
    setScreen(next);
    setAddMode('existing');
    setNotice(null);
    setMaterial('');
    setRelinkName('');
    content.current?.focus({ preventScroll: true });
  }

  function refresh() {
    setReadError('');
    setDetail(null);
    setSuggestions(null);
    setAlbum(null);
    setRevision(n => n + 1);
  }

  async function save(operation, message, nextTab = null) {
    if (pending.current) return;
    const confirmingAlbum = adding && nextTab === 'linked';
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setNotice(null);
    try {
      const result = await operation(controller.signal);
      if (controller.signal.aborted) return;
      if (adding) setSelectedId(confirmingAlbum ? result.eventId : result.id);
      else if (screen === 'remove') {
        setSelectedId(null);
        setRelinkName(current.name);
      } else setSelectedId(eventId);
      setTab(nextTab);
      setScreen(screen === 'remove' ? 'add' : 'reports');
      setAddMode('existing');
      setNotice({ message, images: result?.images, assetId: result?.id, archiveEventId: result?.eventId || eventId });
      refresh();
      content.current?.focus({ preventScroll: true });
    } catch (error) {
      if (controller.signal.aborted) return;
      setNotice({ error: true, message: error.message || '操作失败，请重试' });
      // Re-read concurrent reviews and expired album candidates before retrying.
      if ((screen === 'reports' && !adding) || (confirmingAlbum && error.status === 409)) refresh();
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  function review(item, state) {
    const path = `/events/${eventId}/assets`;
    function action(signal) {
      if (item.id != null) return activityRequest(`${path}/${item.id}`, {
        method: 'PATCH', body: { state, previousState: item.state }, signal,
      });
      if (item.reportKey) return activityRequest(path, { method: 'POST', body: { reportKey: item.reportKey, state }, signal });
      const body = item.intelId != null ? { intelId: item.intelId, version: item.version, state }
        : { articleId: item.articleId, revisionId: item.revisionId, state };
      return activityRequest(path, { method: 'POST', body, signal });
    }
    const nextTab = state === 'linked' && album.canSuggestAlbums === true ? 'linked' : item.state || 'pending';
    save(action, state === 'pending' ? '已恢复为待核对' : `报道${states[state]}`, nextTab);
  }

  async function copyMaterial() {
    if (pending.current || !canCopy) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setNotice(null);
    try {
      const { text } = await activityRequest(`/events/${eventId}/material`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!text?.trim()) throw new Error('暂无可复制的已确认资料');
      try {
        await copyText(text);
        setNotice({ message: '已复制本场已确认的写稿素材和来源' });
      } catch {
        setMaterial(text);
        setScreen('copy');
      }
    } catch (error) {
      if (!controller.signal.aborted) setNotice({ error: true, message: error.message || '未能获取写稿素材' });
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  function renderEventBody() {
    if (readError) return <Retry message={readError} onRetry={refresh} />;
    if (!detail) return <p role="status">正在加载场次资料…</p>;
    if (screen === 'remove' && canEdit) return <>
      <p>解除「{albumTitle}」与此场次的关联？资料和核对结果会保留。即使这是最后一本相册，也可从「关联已有场次」找回。</p>
      <div className="activity-actions">
        <Button disabled={busy} onClick={() => navigate('reports')}>取消</Button>
        <Button type="danger" loading={busy} onClick={() => save(signal =>
          activityRequest(`/albums/${projectId}/events/${eventId}`, { method: 'DELETE', signal }),
          '已解除关联，原资料和核对结果已保留')}>确认解除</Button>
      </div>
    </>;
    if (screen === 'manual' && canEdit) return <ManualReport busy={busy} formActions={formActions} onCancel={() => navigate('reports')}
      onSubmit={body => save(signal => activityRequest(`/events/${eventId}/assets`, { method: 'POST', body, signal }),
        '报道已加入待核对', 'pending')} />;
    if (screen === 'copy') return <>
      <p>浏览器未允许自动复制，请选中下方素材手动复制。</p>
      <TextArea readOnly aria-label="写稿素材" value={material} rows={8} onFocus={event => event.target.select()} />
      <Button onClick={() => navigate('reports')}>返回资料</Button>
    </>;
    return <Reports projectId={projectId} canSuggestAlbums={album.canSuggestAlbums}
      assets={detail.assets} suggestions={suggestions} tab={tab} canEdit={canEdit}
      busy={busy} onRetry={refresh} onReview={review} onTab={next => { setTab(next); setNotice(null); }} />;
  }

  function renderBody() {
    if (!album) return readError ? <Retry message={readError} onRetry={refresh} /> : <p role="status">正在加载相册场次…</p>;
    if (adding) return <AddEvent album={album} albumTitle={albumTitle} albumDate={albumDate}
      mode={addMode} onModeChange={setAddMode} formActions={formActions}
      busy={busy} initialQuery={relinkName} onCancel={() => navigate('reports')}
      onConfirmAlbum={item => save(signal => activityRequest(`/albums/${projectId}/articles`, {
        method: 'POST', body: { reportKey: item.reportKey }, signal,
      }), '已新建场次并确认报道', 'linked')}
      onSubmit={body => save(signal => activityRequest(`/albums/${projectId}/events`, { method: 'POST', body, signal }),
        body.eventId ? '已关联场次' : '已新建并关联场次')} />;
    if (!current) return <p className="activity-empty">本册还没有关联场次</p>;
    function intelLabel(event) {
      const editable = event.id === eventId ? canEdit : album.canEdit && event.canEdit;
      if (!editable) return '';
      if (event.webCount > 0) return `全网待核对 ${event.webCount} 条`;
      return event.intelCount > 0 ? `情报待核对 ${event.intelCount} 条` : '';
    }
    const singleIntel = reviewing && album.events.length === 1 && intelLabel(current);
    return <>
      {album.events.length > 1 && reviewing
        ? <GlassSelect aria-label="选择场次" value={eventId} disabled={busy}
          onChange={id => navigate('reports', id)}
          options={album.events.map(item => ({
            value: item.id, label: [item.name, intelLabel(item), item.date, scopeLabel(item)].filter(Boolean).join(' · '),
          }))} />
        : <h3>{current.name}</h3>}
      <div className="activity-context">
        <div className="activity-row">
          <p>{current.date || '活动日期未填'} · {scopeLabel(current)}{singleIntel && ` · ${singleIntel}`}</p>
          {canEdit && reviewing && <Button theme="borderless" size="small" disabled={busy}
            onClick={() => navigate('remove')}>解除关联</Button>}
        </div>
        {current.needsReview && <p className="activity-note">
          要重新选定范围，请{!mayReview && '联系编辑'}解除关联，再关联此场次并选择环节。
        </p>}
        {detail && <AlbumNames albums={detail.albums.filter(item => item.projectId !== projectId)} />}
      </div>
      {renderEventBody()}
    </>;
  }

  const footer = <>
    {notice && <span className="activity-notice" role={notice.error ? 'alert' : 'status'}>{notice.message}{notice.images?.missing > 0 && ` · ${archiveImageMessage(notice.images)}`}</span>}
    {notice?.images?.missing > 0 && <ArticleArchiveRetry eventId={notice.archiveEventId} assetId={notice.assetId}
      images={notice.images} onResult={images => setNotice(previous => previous && ({ ...previous, images,
        message: images?.missing ? previous.message : '配图已存档' }))} />}
    {hasFormAction && <span ref={setFormActions} />}
    {reviewing && detail && <>
      {canEdit && <Button icon={<Link2 />} disabled={busy} onClick={() => navigate('manual')}>补充报道</Button>}
      <Button type="primary" icon={<Copy />} disabled={busy || !canCopy} onClick={copyMaterial}
        title="仅复制本场已确认的报道与来源">复制写稿素材</Button>
    </>}
  </>;

  return <AlbumFormModal visible title="活动资料" className="activity-assets-panel" width={600}
    onCancel={onClose} closable={!busy} maskClosable={reviewing}
    headerActions={reviewing && album.canEdit && <Button size="small" icon={<Plus />} disabled={busy}
      onClick={() => navigate('add')}>添加场次</Button>}
    footer={notice || hasFormAction || (reviewing && detail) ? footer : null}>
    <div className="activity-flow" ref={content} tabIndex={-1} aria-busy={busy}>
      {renderBody()}
    </div>
  </AlbumFormModal>;
}
