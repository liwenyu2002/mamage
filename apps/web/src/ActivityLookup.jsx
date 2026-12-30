import React from 'react';
import { ArrowUpRight, ChevronRight, Images } from 'lucide-react';
import { Button, Input, Modal, SegmentedControl, Select } from './ui';
import { AlbumArticleReader } from './activityDialogs';
import WriteFromArticle from './WriteFromArticle';
import ActivityLookupPhotos, { readActivityMatchedPhotos, readActivityPhotoMatches } from './ActivityLookupPhotos';
import { ExcerptDialog } from './NewsExcerpt';
import { NEWS_PHOTO_LIMIT } from './utils/newsPhotoSelection';
import { hasActivityMaterial } from './utils/newsSourceLinks';
import collectRelatedReports from './collectRelatedReports';
import useReportReader from './useReportReader';
import useFocusAfterRender from './ui/useFocusAfterRender';
import { observeVisualViewport, readVisualViewport } from './ui/visualViewport';
import { activityRequest } from './activityAssetsApi.js';
import { parseRecordId } from './utils/recordId';
import './ActivityLookup.css';

const REPORT_PREVIEW_LIMIT = 24;
const SOURCE_SWITCH_DELAY = 120;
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

function PhotoCoverage({ event, photoDetails, total, showPhotos }) {
  const matches = event?.matchedPhotoIds?.map(id => photoDetails.get(id)).filter(Boolean);
  if (!matches?.length) return null;

  const byAlbum = new Map();
  for (const photo of matches) {
    if (!byAlbum.has(photo.projectId)) byAlbum.set(photo.projectId, []);
    byAlbum.get(photo.projectId).push(photo);
  }

  return <div className="activity-lookup-coverage">
    <strong>覆盖所选 {matches.length} / {total} 张照片</strong>
    {showPhotos && <ul aria-label="命中照片">
      {event.albums.map(album => {
        const group = byAlbum.get(album.projectId);
        if (!group) return null;
        return <li key={album.projectId}>
          <span>{album.title} · {album.sectionName || '整册'}</span>
          <ul>
            {group.map(({ photoId, originalFilename }) => <li key={photoId}>
              {originalFilename && <span>{originalFilename}</span>}
              <span className="activity-lookup-photo-id">照片 #{photoId}</span>
            </li>)}
          </ul>
        </li>;
      })}
    </ul>}
  </div>;
}

function PhotoEvidenceNote() {
  return <p className="activity-lookup-photo-note">此处按相册和环节查找候选活动。刊用需核对报道配图。</p>;
}

function EventResult({ event, onOpenAlbum, onPreview, onPickReport, photoDetails, photoCount }) {
  const headingId = React.useId();
  const count = event.linkedCount ?? event.reports?.length ?? 0;
  return <article className="activity-lookup-event" aria-labelledby={headingId}>
    <h3 id={headingId}>{event.name}</h3>
    <div className="activity-lookup-meta">
      {event.date && <time dateTime={event.date}>{event.date}</time>}
      <span>{event.linkedCount == null ? '命中' : '已确认'} {count} 篇报道</span>
    </div>
    {event.reports?.map(({ id, title, url, channel }, index) =>
      <div key={id ?? index} className="activity-lookup-report">
        <span>{channel}</span>
        <ReportLink title={title} url={url} />
        {onPickReport && <Button size="small" onDemand aria-label={`选段 ${title || url}`}
          disabled={!parseRecordId(id)} onClick={() => onPickReport({ eventId: event.id, assetId: id })}>选段</Button>}
      </div>)}
    {photoDetails && <PhotoCoverage event={event} photoDetails={photoDetails} total={photoCount} showPhotos />}
    {!event.matchedPhotoIds && event.albums.map(album => {
      const range = album.sectionId == null ? '整册' : `环节 · ${album.sectionName || '待核实'}`;
      const label = <><Images size={16} aria-hidden="true" /><span>{album.title}<small>{range}</small></span></>;
      return onOpenAlbum
        ? <Button key={album.projectId} className="activity-lookup-album" onDemand
          onClick={() => onOpenAlbum(album.projectId, album.needsReview ? null : album.sectionId)}>{label}<ChevronRight size={16} aria-hidden="true" /></Button>
        : <div key={album.projectId} className="activity-lookup-album">{label}</div>;
    })}
    {!event.albums.length && <span className="activity-lookup-meta">暂无可查看的相册</span>}
    {onPreview && <Button onDemand id={`activity-preview-${event.id}`} aria-describedby={headingId}
      disabled={!count} onClick={() => onPreview(event)}>
      {count ? (onPickReport ? '选择报道' : '预览资料') : '暂无已确认资料'}
    </Button>}
  </article>;
}

function ReportResult({ lookupId, controlId, article, albums, onRead, onOpenAlbum, onWrite }) {
  const headingId = `${lookupId}-report-${article.eventId}-${article.id}`;
  return <article className="activity-lookup-event activity-lookup-hit" aria-labelledby={headingId}>
    <h3 id={headingId} className="activity-lookup-report"><ReportLink title={article.title} url={article.link} /></h3>
    {article.meta && <span className="activity-lookup-meta">{article.meta}</span>}
    {(article.excerpt || article.summary) && <p>{article.excerpt || article.summary}</p>}
    <WriteFromArticle article={{ ...article, albums,
      projectId: albums.length === 1 && !albums[0].needsReview ? albums[0].projectId : undefined }} onWrite={onWrite} />
    <ul className="activity-lookup-destinations">
      {albums.map(({ projectId, title, section, sectionName }) => {
        return <li key={projectId}>
          <Button className="activity-lookup-album" onDemand
            onClick={() => onOpenAlbum(projectId, section)}>
            <Images size={16} aria-hidden="true" /><span>{title}<small>{sectionName || '整册'}</small></span>
            <ChevronRight size={16} aria-hidden="true" />
          </Button>
          <Button id={controlId(article, projectId)} size="small" aria-haspopup="dialog" aria-label={`阅读正文：${title}`}
            onClick={() => onRead(article, projectId)}>阅读正文</Button>
        </li>;
      })}
    </ul>
  </article>;
}

function excerptBody(preview) {
  if (!preview?.url || !preview.text) return '';
  const text = preview.text.replace(/\r\n/g, '\n');
  const archive = /\n\n存档原文(?:（节选）)?\n/.exec(text);
  const body = archive ? text.slice(archive.index + archive[0].length) : text;
  return body.split('\n').map(line => line.trim()).filter(line => line && line !== preview.url).join('\n\n');
}

function matchedSummary(data, matchedIds) {
  const sources = [];
  let text = '';
  if (typeof data.text === 'string' && Array.isArray(data.sources)) {
    for (const source of data.sources) {
      const { start, end } = source;
      if (!matchedIds.has(parseRecordId(source.id)) || !source.version || !source.url ||
          !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > data.text.length) continue;
      const fragment = data.text.slice(start, end);
      if (!fragment.split(/\r?\n/).some(line => line.trim() === source.url)) continue;
      if (text) text += '\n\n';
      const offset = text.length;
      text += fragment;
      sources.push({ ...source, start: offset, end: text.length });
    }
  }
  return sources.length ? { ...data, text, sources }
    : { error: '命中报道的要点暂不可用，请从「取用范围」选择单篇报道。' };
}

export default function ActivityLookup({ scope, onSearch, initialQuery = '', startWithReports = false, intent, photoIds = [], onClose, onOpenAlbum, onWrite,
  onAppend, onPickReport, materialLength = 0, materialLimit, draftMaterial, attachedPhotoIds, attachedPhotoCount = 0, headers }) {
  const lookupId = React.useId();
  const pickingReport = Boolean(onPickReport);
  const writing = Boolean(onAppend || pickingReport);
  const photos = writing ? photoIds.join(',') : '';
  const direct = writing && Boolean(intent);
  const [mode, setMode] = React.useState(startWithReports ? 'search' : photos ? 'photos' : writing ? 'events' : 'search');
  const [keyword, setKeyword] = React.useState(initialQuery);
  const [search, setSearch] = React.useState(!direct && ((writing && !startWithReports) || initialQuery) ? { q: initialQuery } : null);
  const [lookupResults, setResults] = React.useState(null);
  const [selected, setSelected] = React.useState(() => direct
    ? { id: parseRecordId(intent.eventId), name: intent.name || '活动报道', assetId: parseRecordId(intent.assetId),
      albums: intent.projectId ? [{ projectId: intent.projectId }] : intent.matchAlbums }
    : null);
  const [catalog, setCatalog] = React.useState(null);
  const [checking, setChecking] = React.useState(false);
  const [excerptDraft, setExcerptDraft] = React.useState(null);
  const [excerptOpen, setExcerptOpen] = React.useState(false);
  const [photoDraft, setPhotoDraft] = React.useState(null);
  const [photoRevision, resetPhotos] = React.useReducer(value => value + 1, 0);
  const [appendError, setAppendError] = React.useState('');
  const latestDraft = React.useRef(null);
  React.useLayoutEffect(() => {
    latestDraft.current = { draftMaterial, onAppend, headers };
  }, [draftMaterial, onAppend, headers]);
  const confirmation = React.useRef(null);
  React.useLayoutEffect(() => () => confirmation.current?.abort(), []);
  const [preview, setPreview] = React.useState(null);
  const previewHeading = React.useRef(null);
  const focusAfterRender = useFocusAfterRender();
  const byPhoto = mode === 'photos';
  const results = byPhoto && lookupResults?.photoKey !== photos ? null : lookupResults;
  const matchedPhotos = results?.photos;
  const photoDetails = React.useMemo(() =>
    new Map((matchedPhotos || []).map(photo => [photo.photoId, photo])), [matchedPhotos]);
  const byReport = mode === 'search';
  const archiveResults = byReport && !writing;
  const publishedSearch = startWithReports && byReport && Boolean(onAppend);
  const { read, controlId, reader } = useReportReader('lookupReader', scope, archiveResults && results
    ? results.reports || [] : null);
  const lookupVisible = !reader;
  const [viewport, setViewport] = React.useState(null);
  React.useLayoutEffect(() => {
    if (!lookupVisible) return undefined;
    const update = () => {
      const { height, top } = readVisualViewport();
      const constrained = top > 0 || height < window.innerHeight - 1;
      setViewport(previous => {
        if (!constrained) return null;
        return previous?.height === height && previous.top === top ? previous : { height, top };
      });
    };
    update();
    return observeVisualViewport(update);
  }, [lookupVisible]);
  const canSearch = !byReport || Boolean(keyword.trim());
  const searchLabel = byReport ? '报道标题、正文、要点或链接' : '活动名称';

  React.useEffect(() => {
    if (!search) return;
    const controller = new AbortController();
    const { signal } = controller;
    const query = encodeURIComponent(search.q);
    const path = byPhoto ? `/events?photoIds=${photos}` : `/${mode}?q=${query}${byReport ? '&preview=1' : ''}`;
    activityRequest(path, { signal, headers }).then(data => {
      if (signal.aborted) return;
      setResults(archiveResults
        ? { reports: collectRelatedReports(data.events, search.q) }
        : { events: data.events, photos: data.photos, photoKey: photos });
      if (publishedSearch && data.events.length === 1 && /^https?:\/\//i.test(search.q)) {
        const [event] = data.events;
        const report = event.reports?.length === 1 && event.reports[0];
        const assetId = parseRecordId(report?.id);
        // A URL in the body of another article can also produce a search hit.
        if (assetId && report.url === search.q) setSelected({ ...event, assetId, singleReport: true });
      }
    }, error => {
      if (!signal.aborted) setResults({ error: error.message || '查询失败，请重试', photoKey: photos });
    });
    return () => controller.abort();
  }, [mode, search, byPhoto, byReport, photos, archiveResults, headers, publishedSearch]);

  const eventId = selected?.id;
  const assetId = selected?.assetId;
  const singleReport = direct || Boolean(selected?.singleReport);
  const matchedIds = selected?.matchedIds;
  const matchedOnly = matchedIds && !assetId;
  const path = eventId && '/events/' + eventId + '/material?versioned=1&' + (assetId ? 'assetId=' + assetId : 'sources=1&attribute=1');
  React.useLayoutEffect(() => {
    if (eventId && !direct) previewHeading.current?.focus();
  }, [eventId, direct]);

  React.useEffect(() => {
    if (!eventId || singleReport) return;
    const controller = new AbortController();
    const { signal } = controller;
    activityRequest('/events/' + eventId + '/material?versioned=1&sources=1&catalog=1', { signal, headers }).then(data => {
      if (signal.aborted) return;
      setCatalog(data);
      // Older servers may ignore catalog=1 and return the complete preview.
      if (!pickingReport && !matchedIds && typeof data.text === 'string') setPreview(data);
    }, error => {
      if (!signal.aborted) setCatalog({ error: error.message || '报道目录加载失败，请重试' });
    });
    return () => controller.abort();
  }, [eventId, singleReport, headers, matchedIds, pickingReport]);

  React.useEffect(() => {
    if (!singleReport && !assetId) return;
    if (!eventId || !assetId) {
      setPreview({ error: '报道链接无效，请重新选择' });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const load = () => activityRequest(path, { signal, headers }).then(data => {
      if (!signal.aborted) setPreview(data);
    }, error => {
      if (!signal.aborted) setPreview({ error: error.message || '资料加载失败，请重试' });
    });
    // Keep navigation to one specific report immediate. In the chooser,
    // let rapid option changes settle before starting a full-text request.
    const timer = singleReport ? null : setTimeout(load, SOURCE_SWITCH_DELAY);
    if (singleReport) void load();
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [eventId, path, singleReport, assetId, headers]);

  // A link may have been removed or its confirmed version replaced during preview.
  async function confirmAppend(previewOnly = false) {
    if (confirmation.current || (!canUseAll && (!suffix || overLimit))) return;
    const controller = new AbortController();
    const { signal } = controller;
    const options = { signal, headers };
    confirmation.current = controller;
    setChecking(true);
    setAppendError('');
    try {
      const ids = chosenPhotos?.ids || [];
      const projectId = chosenPhotos?.projectId;
      const verifyPath = preview?.version ? path + '&ifVersion=' + encodeURIComponent(preview.version) : path;
      const [reply, matching] = await Promise.all([
        activityRequest(verifyPath, options),
        ids.length ? readActivityPhotoMatches(projectId, assetId, options).catch(error => ({ error })) : null,
      ]);
      if (signal.aborted) return;
      if (latestDraft.current.headers !== headers) {
        setAppendError('当前工作空间已变化，请重新打开资料');
        return;
      }
      const unchanged = preview?.version && reply.unchanged === true;
      const latest = matchedOnly && !unchanged ? matchedSummary(reply, matchedIds) : reply;
      if (latest.error) { setPreview(latest); return; }
      if (preview && !preview.error && !unchanged && (latest.text !== preview.text || latest.title !== preview.title || latest.url !== preview.url ||
          latest.stale !== preview.stale || latest.hasOriginal !== preview.hasOriginal || latest.partial !== preview.partial ||
          (matchedOnly ? JSON.stringify(latest.sources) !== JSON.stringify(preview.sources)
            : (preview.version && (latest.version || ids.length) && latest.version !== preview.version)))) {
        if (!assetId && !matchedOnly) setCatalog({ sources: latest.sources || [] });
        setPreview({ ...latest, changed: true });
        return;
      }
      const confirmed = unchanged ? preview : latest;
      const addition = suffix || (confirmed.text?.trim() ? separator + confirmed.text : '');
      if (previewOnly || !addition || lengthAfterAppend(addition) > materialLimit) {
        setPreview(confirmed);
        return;
      }
      let additions = [];
      if (ids.length) {
        try {
          if (matching.error) throw matching.error;
          const picked = new Set(ids);
          const currentOrder = matching.ids.filter(id => picked.has(id));
          if (currentOrder.length !== ids.length || currentOrder.some((id, index) => id !== ids[index])) {
            throw Error('本册匹配已变化，请重新选择照片');
          }
          // Read the selected originals under the current grant only after
          // both the archived version and the ordered matches have passed.
          // Drafts need editor URLs. The station preview expires after five minutes.
          additions = await readActivityMatchedPhotos(projectId, ids, { ...options, projection: 'editor' });
          if (additions.length !== ids.length) throw Error('部分照片已不可用，请重新选择');
        } catch (error) {
          if (!signal.aborted) {
            setPhotoDraft(null);
            resetPhotos();
            setAppendError(error.message || '本册匹配照片无法复核，请重新选择');
          }
          return;
        }
      }
      if (signal.aborted) return;
      const selectedSources = assetId ? [{
        id: assetId, url: confirmed.url, title: confirmed.title, version: confirmed.version,
      }] : confirmed.sources || [];
      if (latestDraft.current.headers !== headers) {
        setAppendError('当前工作空间已变化，请重新打开资料');
        return;
      }
      if (latestDraft.current.draftMaterial !== draftMaterial) {
        setAppendError('写作材料已变化，请核对后重新追加');
        return;
      }
      const refs = selectedSources.map(source => {
        const ref = { eventId, assetId: source.id, url: source.url };
        if (!source.version) return ref;
        const fragment = assetId ? addition.trim() : confirmed.text.slice(source.start, source.end);
        // Keep the editable excerpts separately from their URL. Removing a
        // reference only removes its exact text, never a neighboring report.
        const excerpts = fragment.replace(/\r\n/g, '\n').split('\n').reduce((parts, line) => {
          if (line.trim() === source.url) parts.push([]);
          else parts.at(-1).push(line);
          return parts;
        }, [[]]).map(lines => lines.join('\n').trim()).filter(Boolean);
        return { ...ref, title: source.title, version: source.version, excerpts };
      });
      const accepted = latestDraft.current.onAppend(addition, refs, additions);
      if (accepted === false || typeof accepted === 'string') {
        setAppendError(accepted || '稿件或配图数量已变化，请核对后重新追加');
      } else onClose();
    } catch (error) {
      if (!signal.aborted) setPreview({ error: error.message || '资料已不可用，请重新选择' });
    } finally {
      if (confirmation.current === controller) confirmation.current = null;
      if (!signal.aborted) setChecking(false);
      controller.abort();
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
    if (archiveResults) onSearch?.(keyword.trim());
    setSearch({ q: keyword.trim() });
  }

  function previewEvent(event) {
    setAppendError('');
    const matchedIds = byReport ? new Set((event.reports || []).map(report => parseRecordId(report.id)).filter(Boolean)) : null;
    setSelected({ id: event.id, name: event.name, date: event.date, albums: event.albums, matchedIds });
  }

  function backToResults() {
    setAppendError('');
    setCatalog(null);
    setSelected(null);
    setPreview(null);
    focusAfterRender(() => document.getElementById(`activity-preview-${selected.id}`));
  }

  const sources = catalog?.sources || [];
  const sourceLabels = sources.map(source => [source.title || source.url, source.channel, source.publishedAt?.slice(0, 10),
    source.stale && '原文已更新'].filter(Boolean).join(' · '));
  const loading = direct || assetId ? !preview : !catalog;
  const canUseAll = !pickingReport && !assetId && !singleReport && (!preview || preview.error) && sources.length > 0;
  const text = preview?.text;
  const separator = materialLength ? '\n\n' : '';
  const lengthAfterAppend = addition => materialLength +
    (draftMaterial && hasActivityMaterial(draftMaterial, addition) ? 0 : addition.length);
  const fullLength = lengthAfterAppend(separator + (text || ''));
  const needsExcerpt = fullLength > materialLimit;
  const body = assetId && excerptBody(preview);
  const excerpt = excerptDraft?.preview === preview ? excerptDraft.text : '';
  // The verifier requires the approved URL on its own line, even for an excerpt.
  const material = excerpt ? excerpt + '\n\n' + preview.url : needsExcerpt ? '' : text;
  const chosenPhotos = photoDraft?.preview === preview ? photoDraft.selection : null;
  const albums = attachedPhotoIds && assetId && preview?.version && !preview.error ? (selected?.albums || []).flatMap(album => {
    const projectId = parseRecordId(album.projectId);
    return projectId && !album.needsReview ? [{ projectId, title: album.title || `相册 ${projectId}` }] : [];
  }) : [];
  const suffix = material?.trim() ? separator + material : '';
  const total = lengthAfterAppend(suffix);
  const overLimit = total > materialLimit;
  const footer = selected && <>
    {text?.trim() && <span className="activity-lookup-count" role={overLimit || needsExcerpt && !suffix ? 'alert' : 'status'}>
      {overLimit ? `摘录和来源共超出 ${total - materialLimit} 字，请缩短选择`
        : needsExcerpt && !suffix ? `超出 ${fullLength - materialLimit} 字，${body ? '请选段追加' : '请先选择一篇报道'}`
          : `追加后 ${total} / ${materialLimit} 字`}
    </span>}
    {direct ? <Button onClick={onClose}>取消</Button> : <Button disabled={checking} onClick={backToResults}>返回选择</Button>}
    {onAppend && <Button type="primary" disabled={(!canUseAll && !suffix) || overLimit || checking}
      onClick={() => confirmAppend()}>{checking ? '正在核对资料…' : '追加到写作材料'}</Button>}
  </>;

  if (reader) return <AlbumArticleReader {...reader} locateMatchedPhotos onWrite={onWrite} />;

  return <><Modal visible lockBackground className="activity-lookup"
    maskClassName={viewport ? 'activity-lookup-mask' : undefined}
    maskStyle={viewport ? { '--activity-viewport-height': `${viewport.height}px`, '--activity-viewport-top': `${viewport.top}px` } : undefined}
    title={selected ? (onPickReport ? '选择活动报道' : '预览活动资料') : writing ? '取用活动资料' : '按报道找相册'}
    onCancel={onClose} footer={footer || null}>
    {selected ? <section className="activity-lookup-preview" aria-busy={loading || checking}>
      <h3 tabIndex={-1} ref={previewHeading}>{selected.name}</h3>
      {selected.date && <time className="activity-lookup-meta" dateTime={selected.date}>{selected.date}</time>}
      {byPhoto && <>
        {results?.events && <PhotoCoverage event={results.events.find(event => event.id === selected.id)}
          photoDetails={photoDetails} total={photoIds.length} />}
        <PhotoEvidenceNote />
      </>}
      {!singleReport && !pickingReport && sources.length > 0 && <Select className="activity-lookup-source" aria-label="取用范围"
        value={assetId || ''} disabled={checking} onChange={value => {
          setAppendError('');
          setPreview(null);
          setSelected({ ...selected, assetId: parseRecordId(value) });
        }}>
        <option value="">{matchedIds ? '命中报道要点' : byPhoto ? '活动全部要点' : '全部要点'}</option>
        {sources.map((source, index) => <option key={source.id} value={source.id}>
          {sourceLabels[index]}{sourceLabels.indexOf(sourceLabels[index]) !== sourceLabels.lastIndexOf(sourceLabels[index]) ? ` · #${source.id}` : ''}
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
      {loading ? <p role="status">正在加载已确认资料…</p>
        : (preview?.error || catalog?.error) ? <p role="alert">{preview?.error || catalog?.error}</p>
        : onPickReport && sources.length ? sources.map((source, index) =>
          <Button className="activity-lookup-album" key={source.id} onDemand disabled={!parseRecordId(source.id)}
            onClick={() => onPickReport({ eventId, assetId: source.id })}>
            <span>选段</span><span>{sourceLabels[index]}</span><ChevronRight size={16} aria-hidden="true" />
          </Button>)
        : text?.trim() ? <p className="activity-lookup-text">{text}</p>
          : canUseAll ? <Button size="small" disabled={checking} onClick={() => confirmAppend(true)}>{matchedIds ? '预览命中报道要点' : '预览全部要点'}</Button>
            : <p role="status">暂无已确认资料可追加</p>}
      {appendError && <p role="alert">{appendError}</p>}
      {body && <div className="activity-lookup-actions">
        <Button size="small" disabled={checking} onClick={() => setExcerptOpen(true)}>选段追加</Button>
        {excerpt && <Button size="small" disabled={checking} onClick={() => setExcerptDraft(null)}>改为追加全文</Button>}
        {excerpt && <span role="status">已选摘录 {excerpt.length} 字</span>}
      </div>}
      {albums.length > 0 && <ActivityLookupPhotos key={`${selected.id}:${assetId}:${preview.version}:${photoRevision}`}
        albums={albums} assetId={assetId} headers={headers} attached={attachedPhotoIds}
        remaining={Math.max(0, NEWS_PHOTO_LIMIT - attachedPhotoCount)} disabled={checking}
        onPick={selection => setPhotoDraft({ preview, selection })} />}
    </section> : <>
      {writing && <SegmentedControl label="查找活动" value={mode} options={photos ? [{ value: 'photos', label: '按照片' }, ...SEARCH_MODES] : SEARCH_MODES}
        onChange={next => { if (next !== mode) updateKeyword('', next); }} />}
      {byPhoto ? <>
        <div className="activity-lookup-photo-filter">
          <span>已选 {photoIds.length} 张照片</span>
          <Button size="small" onClick={() => updateKeyword('', 'events')}>全部活动</Button>
        </div>
        <PhotoEvidenceNote />
      </> : <div className="activity-lookup-search">
        <Input aria-label={searchLabel} placeholder={searchLabel} autoComplete="off" showClear
          value={keyword} onChange={value => updateKeyword(value)} onEnterPress={submit} />
        <Button type="primary" onClick={submit} disabled={!canSearch}>搜索</Button>
      </div>}
      {!search ? <p role="status">{byReport ? '仅搜索当前空间已确认的报道' : '输入活动名称后点击搜索'}</p>
        : !results ? <p role="status">正在查找活动…</p>
        : results.error ? <p role="alert">{results.error}</p>
        : archiveResults ? (results.reports.length ? <>
          {results.reports.map(({ article, albums }) => <ReportResult key={`${article.eventId}:${article.id}`}
            lookupId={lookupId} controlId={controlId} article={article} albums={albums} onRead={read} onOpenAlbum={onOpenAlbum} onWrite={onWrite} />)}
          {results.reports.length === REPORT_PREVIEW_LIMIT &&
            <p role="status">最多展示 {REPORT_PREVIEW_LIMIT} 篇报道，可用更具体的关键词缩小范围。</p>}
        </> : <p role="status">未找到匹配的已确认报道</p>)
        : !results.events.length ? <p role="status">{byPhoto ? '所选照片暂无可推荐的活动，可查看全部活动或按报道查找' : byReport ? '未找到匹配的已确认报道' : '未找到匹配的活动'}</p>
        : results.events.map(event => <EventResult key={event.id} event={event}
          onOpenAlbum={onOpenAlbum} onPickReport={onPickReport}
          onPreview={writing && !(pickingReport && byReport) ? previewEvent : null}
          photoDetails={byPhoto ? photoDetails : null} photoCount={photoIds.length} />)}
    </>}
  </Modal>
    {excerptOpen && body && <ExcerptDialog label="选择报道原文段落" original={{ title: preview.title, body }}
      replaceLabel="确认选段" onUse={text => setExcerptDraft({ preview, text })} onClose={() => setExcerptOpen(false)} />}
  </>;
}
