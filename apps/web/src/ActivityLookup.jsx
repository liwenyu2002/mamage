import React from 'react';
import { ArrowUpRight, ChevronRight, Images } from 'lucide-react';
import { Button, Input, Modal, SegmentedControl } from './ui';
import useFocusAfterRender from './ui/useFocusAfterRender';
import { activityRequest } from './activityAssetsApi.js';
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

export default function ActivityLookup({ initialQuery = '', onClose, onOpenAlbum, onAppend, materialLength = 0, materialLimit }) {
  const writing = Boolean(onAppend);
  const [mode, setMode] = React.useState(writing ? 'events' : 'search');
  const [keyword, setKeyword] = React.useState(initialQuery);
  const [search, setSearch] = React.useState(writing || initialQuery ? { q: initialQuery } : null);
  const [results, setResults] = React.useState(null);
  const [selected, setSelected] = React.useState(null);
  const [preview, setPreview] = React.useState(null);
  const previewHeading = React.useRef(null);
  const focusAfterRender = useFocusAfterRender();
  const byReport = mode === 'search';
  const canSearch = !byReport || Boolean(keyword.trim());
  const searchLabel = byReport ? '报道标题、正文、要点或链接' : '活动名称';

  React.useEffect(() => {
    if (!search) return;
    const controller = new AbortController();
    const { signal } = controller;
    activityRequest(`/${mode}?q=${encodeURIComponent(search.q)}`, { signal }).then(data => {
      if (!signal.aborted) setResults({ events: data.events });
    }, error => {
      if (!signal.aborted) setResults({ error: error.message || '查询失败，请重试' });
    });
    return () => controller.abort();
  }, [mode, search]);

  React.useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    const { signal } = controller;
    activityRequest(`/events/${selected.id}/material`, { signal }).then(data => {
      if (!signal.aborted) setPreview({ text: data.text });
    }, error => {
      if (!signal.aborted) setPreview({ error: error.message || '资料加载失败，请重试' });
    });
    return () => controller.abort();
  }, [selected]);

  function updateKeyword(value, nextMode = mode) {
    setMode(nextMode);
    setKeyword(value);
    setResults(null);
    setSearch(nextMode === 'events' && !value ? { q: '' } : null);
  }

  function submit() {
    if (!canSearch) return;
    setResults(null);
    setSearch({ q: keyword.trim() });
  }

  function previewEvent(event) {
    setSelected(event);
    focusAfterRender(() => previewHeading.current);
  }

  function backToResults() {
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
    <Button onClick={backToResults}>返回选择</Button>
    <Button type="primary" disabled={!suffix || overLimit}
      onClick={() => { onAppend(suffix); onClose(); }}>追加到写作材料</Button>
  </>;

  return <Modal visible lockBackground className="activity-lookup"
    title={selected ? '预览活动资料' : writing ? '取用活动资料' : '按报道找相册'}
    onCancel={onClose} footer={footer || null}>
    {selected ? <section className="activity-lookup-preview" aria-busy={!preview}>
      <h3 tabIndex={-1} ref={previewHeading}>{selected.name}</h3>
      {selected.date && <time className="activity-lookup-meta" dateTime={selected.date}>{selected.date}</time>}
      {!preview ? <p role="status">正在加载已确认资料…</p>
        : preview.error ? <p role="alert">{preview.error}</p>
        : suffix ? <p className="activity-lookup-text">{text}</p>
        : <p role="status">暂无已确认资料可追加</p>}
    </section> : <>
      {writing && <SegmentedControl label="查找活动" value={mode} options={SEARCH_MODES}
        onChange={next => { if (next !== mode) updateKeyword('', next); }} />}
      <div className="activity-lookup-search">
        <Input aria-label={searchLabel} placeholder={searchLabel} autoComplete="off" showClear
          value={keyword} onChange={value => updateKeyword(value)} onEnterPress={submit} />
        <Button type="primary" onClick={submit} disabled={!canSearch}>搜索</Button>
      </div>
      {!search ? <p role="status">{byReport ? '仅搜索当前空间已确认的报道' : '输入活动名称后点击搜索'}</p>
        : !results ? <p role="status">正在查找活动…</p>
        : results.error ? <p role="alert">{results.error}</p>
        : !results.events.length ? <p role="status">{byReport ? '未找到匹配的已确认报道' : '未找到匹配的活动'}</p>
        : results.events.map(event => <EventResult key={event.id} event={event}
          onOpenAlbum={onOpenAlbum} onPreview={writing ? previewEvent : null} />)}
    </>}
  </Modal>;
}
