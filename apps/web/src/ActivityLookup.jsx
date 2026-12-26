import React from 'react';
import { ArrowUpRight, ChevronRight, Images } from 'lucide-react';
import { Button, Input, Modal, SegmentedControl, Select } from './ui';
import useFocusAfterRender from './ui/useFocusAfterRender';
import { activityRequest } from './activityAssetsApi.js';
import { parseRecordId } from './utils/recordId';
import './ActivityLookup.css';

const SEARCH_MODES = [{ value: 'events', label: '按活动名' }, { value: 'search', label: '按报道' }];

function ReportLink({ title, url }) {
  try {
    const link = new URL(url);
    if (['http:', 'https:'].includes(link.protocol) && !link.username && !link.password) {
      return <a href={url} target="_blank" rel="noopener noreferrer">
        {title || url} <ArrowUpRight size={14} aria-hidden="true" />
      </a>;
    }
  } catch { /* A report with no usable link can still identify the event. */ }
  return <span>{title}</span>;
}

function EventResult({ event, onOpenAlbum, onPreview }) {
  const headingId = React.useId();
  return <article className="activity-lookup-event" aria-labelledby={headingId}>
    <h3 id={headingId}>{event.name}</h3>
    <div className="activity-lookup-meta">
      {event.date && <time dateTime={event.date}>{event.date}</time>}
      <span>已确认 {event.linkedCount} 篇报道</span>
    </div>
    {event.reports?.map(({ title, url, channel }, index) =>
      <div key={index} className="activity-lookup-report">
        <span>{channel}</span>
        <ReportLink title={title} url={url} />
      </div>)}
    {event.albums.map(album => {
      const range = album.sectionId == null ? '整册' : `环节 · ${album.sectionName || '待核实'}`;
      const label = <><Images size={16} aria-hidden="true" /><span>{album.title}<small>{range}</small></span></>;
      return onOpenAlbum
        ? <Button key={album.projectId} className="activity-lookup-album" onDemand
          onClick={() => onOpenAlbum(album.projectId, album.needsReview ? null : album.sectionId)}>{label}<ChevronRight size={16} aria-hidden="true" /></Button>
        : <div key={album.projectId} className="activity-lookup-album">{label}</div>;
    })}
    {!event.albums.length && <span className="activity-lookup-meta">暂无可查看的相册</span>}
    {onPreview && <Button onDemand id={`activity-preview-${event.id}`} aria-describedby={headingId}
      disabled={!event.linkedCount} onClick={() => onPreview(event)}>
      {event.linkedCount ? '预览资料' : '暂无已确认资料'}
    </Button>}
  </article>;
}

export default function ActivityLookup({ initialQuery = '', intent, photoIds = [], onClose, onOpenAlbum, onAppend, materialLength = 0, materialLimit }) {
  const writing = Boolean(onAppend);
  const photos = writing ? photoIds.join(',') : '';
  const direct = writing && Boolean(intent);
  const [mode, setMode] = React.useState(photos ? 'photos' : writing ? 'events' : 'search');
  const [keyword, setKeyword] = React.useState(initialQuery);
  const [search, setSearch] = React.useState(!direct && (writing || initialQuery) ? { q: initialQuery } : null);
  const [results, setResults] = React.useState(null);
  const [selected, setSelected] = React.useState(() => direct
    ? { id: parseRecordId(intent.eventId), name: intent.name || '活动报道', assetId: parseRecordId(intent.assetId) }
    : null);
  const [sources, setSources] = React.useState([]);
  const [checking, setChecking] = React.useState(false);
  const confirmation = React.useRef(null);
  React.useLayoutEffect(() => () => confirmation.current?.abort(), []);
  const [preview, setPreview] = React.useState(null);
  const previewHeading = React.useRef(null);
  const focusAfterRender = useFocusAfterRender();
  const byPhoto = mode === 'photos';
  const byReport = mode === 'search';
  const canSearch = !byReport || Boolean(keyword.trim());
  const searchLabel = byReport ? '报道标题、正文、要点或链接' : '活动名称';

  React.useEffect(() => {
    if (!search) return;
    const controller = new AbortController();
    const { signal } = controller;
    const path = byPhoto ? `/events?photoIds=${photos}` : `/${mode}?q=${encodeURIComponent(search.q)}`;
    activityRequest(path, { signal }).then(data => {
      if (!signal.aborted) setResults({ events: data.events });
    }, error => {
      if (!signal.aborted) setResults({ error: error.message || '查询失败，请重试' });
    });
    return () => controller.abort();
  }, [mode, search, byPhoto, photos]);

  const assetId = selected?.assetId;
  const path = selected && `/events/${selected.id}/material?${assetId ? `assetId=${assetId}` : 'sources=1'}`;
  React.useEffect(() => {
    if (!selected) return;
    if (!selected.id || (direct && !assetId)) {
      setPreview({ error: '报道链接无效，请重新选择' });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    activityRequest(path, { signal }).then(data => {
      if (signal.aborted) return;
      if (!assetId) setSources(data.sources || []);
      setPreview(data);
    }, error => {
      if (!signal.aborted) setPreview({ error: error.message || '资料加载失败，请重试' });
    });
    return () => controller.abort();
  }, [selected, path, direct, assetId]);

  // A link may have been removed or its confirmed version replaced during preview.
  async function confirmAppend() {
    if (checking || !suffix || overLimit) return;
    const controller = new AbortController();
    confirmation.current = controller;
    setChecking(true);
    try {
      const latest = await activityRequest(path, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (latest.text !== preview.text || latest.title !== preview.title || latest.url !== preview.url ||
          latest.stale !== preview.stale || latest.hasOriginal !== preview.hasOriginal || latest.partial !== preview.partial) {
        if (!assetId) setSources(latest.sources || []);
        setPreview({ ...latest, changed: true });
        return;
      }
      const selectedSources = assetId ? [{ id: assetId, url: latest.url }] : latest.sources || [];
      onAppend(suffix, selectedSources.map(source => ({
        eventId: selected.id, assetId: source.id, url: source.url,
      })));
      onClose();
    } catch (error) {
      if (!controller.signal.aborted) setPreview({ error: error.message || '资料已不可用，请重新选择' });
    } finally {
      if (!controller.signal.aborted) setChecking(false);
    }
  }

  function updateKeyword(value, nextMode = mode) {
    setMode(nextMode);
    setKeyword(value);
    setResults(null);
    setSearch(nextMode !== 'search' && !value ? { q: '' } : null);
  }

  function submit() {
    if (!canSearch) return;
    setResults(null);
    setSearch({ q: keyword.trim() });
  }

  function previewEvent(event) {
    setSelected({ id: event.id, name: event.name, date: event.date });
    focusAfterRender(() => previewHeading.current);
  }

  function backToResults() {
    setSources([]);
    setSelected(null);
    setPreview(null);
    focusAfterRender(() => document.getElementById(`activity-preview-${selected.id}`));
  }

  const text = preview?.text;
  const suffix = text?.trim() ? (materialLength ? '\n\n' : '') + text : '';
  const total = materialLength + suffix.length;
  const overLimit = total > materialLimit;
  const footer = selected && <>
    {suffix && <span className="activity-lookup-count" role={overLimit ? 'alert' : 'status'}>
      {overLimit ? `超出 ${total - materialLimit} 字，可复制所需段落` : `追加后 ${total} / ${materialLimit} 字`}
    </span>}
    {direct ? <Button onClick={onClose}>取消</Button> : <Button disabled={checking} onClick={backToResults}>返回选择</Button>}
    <Button type="primary" disabled={!suffix || overLimit || checking}
      onClick={confirmAppend}>{checking ? '正在核对资料…' : '追加到写作材料'}</Button>
  </>;

  return <Modal visible lockBackground className="activity-lookup"
    title={selected ? '预览活动资料' : writing ? '取用活动资料' : '按报道找相册'}
    onCancel={onClose} footer={footer || null}>
    {selected ? <section className="activity-lookup-preview" aria-busy={!preview}>
      <h3 tabIndex={-1} ref={previewHeading}>{selected.name}</h3>
      {selected.date && <time className="activity-lookup-meta" dateTime={selected.date}>{selected.date}</time>}
      {!direct && sources.length > 0 && <Select className="activity-lookup-source" aria-label="取用范围"
        value={assetId || ''} disabled={checking} onChange={value => {
          setPreview(null);
          setSelected({ ...selected, assetId: parseRecordId(value) });
        }}>
        <option value="">全部要点</option>
        {sources.map(source => <option key={source.id} value={source.id}>
          {[source.title || source.url, source.channel, source.publishedAt?.slice(0, 10), source.stale && '原文已更新'].filter(Boolean).join(' · ')}
        </option>)}
      </Select>}
      {assetId && preview && !preview.error && <>
        <div className="activity-lookup-report activity-lookup-origin">
          <span>出处</span><ReportLink title={preview.title} url={preview.url} />
        </div>
        <p role="status">{!preview.hasOriginal ? '未存原文，提供已确认摘要' : preview.partial ? '仅存部分原文' : '已确认存档原文'}
          {preview.stale && ' · 原文已更新，使用确认时的版本'}</p>
      </>}
      {preview?.changed && <p role="alert">资料已变化，请重新核对后追加</p>}
      {!preview ? <p role="status">正在加载已确认资料…</p>
        : preview.error ? <p role="alert">{preview.error}</p>
        : suffix ? <p className="activity-lookup-text">{text}</p>
        : <p role="status">暂无已确认资料可追加</p>}
    </section> : <>
      {writing && <SegmentedControl label="查找活动" value={mode} options={photos ? [{ value: 'photos', label: '按照片' }, ...SEARCH_MODES] : SEARCH_MODES}
        onChange={next => { if (next !== mode) updateKeyword('', next); }} />}
      {byPhoto ? <div className="activity-lookup-photo-filter">
        <span>根据所选 {photoIds.length} 张照片推荐</span>
        <Button size="small" onClick={() => updateKeyword('', 'events')}>全部活动</Button>
      </div> : <div className="activity-lookup-search">
        <Input aria-label={searchLabel} placeholder={searchLabel} autoComplete="off" showClear
          value={keyword} onChange={value => updateKeyword(value)} onEnterPress={submit} />
        <Button type="primary" onClick={submit} disabled={!canSearch}>搜索</Button>
      </div>}
      {!search ? <p role="status">{byReport ? '仅搜索当前空间已确认的报道' : '输入活动名称后点击搜索'}</p>
        : !results ? <p role="status">正在查找活动…</p>
        : results.error ? <p role="alert">{results.error}</p>
        : !results.events.length ? <p role="status">{byPhoto ? '所选照片暂无已确认报道，可查看全部活动或按报道查找' : byReport ? '未找到匹配的已确认报道' : '未找到匹配的活动'}</p>
        : results.events.map(event => <EventResult key={event.id} event={event}
          onOpenAlbum={onOpenAlbum} onPreview={writing ? previewEvent : null} />)}
    </>}
  </Modal>;
}
