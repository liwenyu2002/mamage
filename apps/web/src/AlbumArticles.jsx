import React from 'react';
import { useNavigationLayer, useNavigationState } from './useNavigation';
import { createPortal } from 'react-dom';
import { ArrowUpRight, ChevronDown, Newspaper, PanelRightClose, Plus, Trash2, X } from 'lucide-react';
import { GlassPopoverPanel } from './components/liquid-glass/glass-popover';
import { Button } from './ui';
import { AlbumArticleReader } from './activityDialogs';
import { PhotoPublications } from './AlbumArticleUsage';
import { searchReports, ReportSnippet } from './ReportSearch';
import deferredDialog, { deferredPanel } from './ui/deferredDialog';
import ArticleAlbumSuggestions, { useArticleAlbums } from './ArticleAlbumSuggestions';
import { activityRequest, isArticleAccessDenied } from './activityAssetsApi';
import { pollWhileVisible } from './services/visiblePolling';
import { publicArticleUrl, xiaohongshuTitleSearch } from './utils/activityIntelImport';
import { xiaohongshuNoteUrl } from '../../server/lib/editor_shared/xiaohongshu.mjs';
import { getMediaKind, getPhotoRecordId } from './utils/photoMedia';
import './AlbumArticles.css';

const loadArticleEdit = () => import(/* webpackChunkName: "album-article-edit" */ './AlbumArticleEdit');
const AlbumArticleEdit = deferredDialog(loadArticleEdit, '关联文章');
const ArticleUndo = deferredPanel(async () => ({ default: (await loadArticleEdit()).ArticleUndo }), '撤销关联');

function matchText(result) {
  const count = result.matched.length;
  if (result.state === 'unavailable') return '配图暂无法比对';
  if (result.state === 'empty') return '未收录配图';
  if (result.state === 'error') return '暂时无法匹配';
  if (count) return `本册匹配 ${count} 张${result.state === 'partial' ? '（部分）' : ''}`;
  if (result.state === 'partial' || result.missingPhotos) return '部分图片暂无法比对';
  return '本册未找到同图';
}

const PREVIEWS = 3;

function resolveMatch(list, article, indexes) {
  // The search endpoint verifies each illustration against the complete album.
  // Only offer a viewer shortcut if that exact photo is in the current page.
  if (list.query) {
    const index = indexes.get(String(article.matchedPhotoId));
    return { matched: index == null ? [] : [index] };
  }
  const result = list.matches?.get(String(article.id));
  if (!result) return { state: 'error', matched: [] };
  const { state, photoIds, imageMatches } = result;
  if (['empty', 'unavailable'].includes(state)) return { state, matched: [] };
  if (!['ready', 'available', 'partial'].includes(state) || !Array.isArray(photoIds)) return { state: 'error', matched: [] };
  const ids = new Set(photoIds.map(String));
  const matched = Array.from(ids, id => indexes.get(id)).filter(i => i != null);
  return { state, matched, imageMatches, missingPhotos: matched.length < ids.size };
}

function articleDetails(article) {
  const link = publicArticleUrl(article.url || '', article.channel);
  const note = !!xiaohongshuNoteUrl(link);
  const sourceLabel = note ? '小红书' : article.sourceLabel;
  const source = sourceLabel || article.channel;
  const meta = [source, article.publishedAt, article.sectionName].filter(Boolean).join(' · ');
  return {
    ...article, link, meta, sourceLabel, url: note ? link : article.url,
    noteSearch: note && xiaohongshuTitleSearch(article.title),
    linkOnly: note && !article.sourceLabel && !article.edition && !article.fromWeb,
  };
}

function ArticleCard({ article, result, query, photos, onPreview, onRead, onRemove, relatedAlbums }) {
  const { matched } = result;
  const { link, meta, noteSearch } = article;
  const external = article.linkOnly && !query && ['empty', 'unavailable'].includes(result.state);
  const metaId = React.useId();
  const source = article.sourceLabel || (query && link && new URL(link).hostname) || article.channel;
  return <article>
    <div className="album-articles__heading">
      <h3>{external ? <a href={link} target="_blank" rel="noopener noreferrer" aria-describedby={metaId}>
        {article.title} <ArrowUpRight size={14} aria-hidden="true" />
      </a> : <button type="button" aria-haspopup="dialog" aria-describedby={metaId} title={article.title} data-article-heading={article.id}
        onClick={event => onRead(article, event.currentTarget)}>{article.title}</button>}</h3>
      {link && !external && <a href={link} title="打开原文" aria-label={`打开《${article.title}》原文`}
        aria-describedby={metaId} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={17} aria-hidden="true" /></a>}
      {onRemove && <button type="button" className="album-articles__remove" aria-haspopup="dialog"
        title="移除关联" aria-label={`移除《${article.title}》的关联`} aria-describedby={metaId}
        onClick={event => onRemove(article, event.currentTarget)}><Trash2 size={15} aria-hidden="true" /></button>}
    </div>
    <p>
      <span id={metaId} title={meta}>{source}
        {article.publishedAt && <>{source && ' · '}<time>{article.publishedAt}</time></>}
        {article.sectionName && ` · ${article.sectionName}`}</span>
      {!query && !external && <span role="status">{matchText(result)}
        {link && !noteSearch && ['unavailable', 'empty'].includes(result.state) && <>，<a href={link} target="_blank"
          rel="noopener noreferrer">查看原文</a></>}
      </span>}
    </p>
    {noteSearch && <p><a href={noteSearch} target="_blank" rel="noopener noreferrer">按标题搜索</a></p>}
    {query && <ReportSnippet article={article} query={query}
      onOpenPhoto={matched.length && onPreview ? () => onPreview(matched[0], matched) : undefined} />}
    {!query && matched.length > 0 && <div className="album-articles__photos">
      {matched.slice(0, PREVIEWS).map((index, n) => <button type="button" key={index}
        aria-label={`预览《${article.title}》配图 ${n + 1}，共 ${matched.length} 张`}
        onClick={() => onPreview(index, matched)}>
        <img src={photos[index].thumbSrc} alt="" loading="lazy" decoding="async" />
        {n === PREVIEWS - 1 && matched.length > PREVIEWS &&
          <span aria-hidden="true">+{matched.length - PREVIEWS}</span>}
      </button>)}
    </div>}
    {relatedAlbums && <ArticleAlbumSuggestions albums={relatedAlbums} assetId={article.id} />}
  </article>;
}

function useArticles(projectId, enabled, reviewing, photos, revision, query, inspectionRevision) {
  const [list, setList] = React.useState({});
  const lastRead = React.useRef(null);
  const photoIds = React.useMemo(() => enabled && !query
    ? photos.map(photo => `${getPhotoRecordId(photo)}:${photo.timelineSectionId ?? ''}`).join(',') : '', [enabled, photos, query]);
  const request = React.useMemo(() => JSON.stringify([projectId, query, revision, photoIds]), [projectId, query, revision, photoIds]);

  React.useEffect(() => {
    if (!enabled) {
      if (reviewing) lastRead.current = null;
      setList({});
      return;
    }
    // Restore the list and its permissions together, only after validating the cache.
    const last = lastRead.current;
    if (last?.request === request && last.inspectionRevision === inspectionRevision && last.until > Date.now()) {
      setList(last.list);
      return;
    }
    lastRead.current = null;
    const root = `/albums/${projectId}/`;
    let next;
    let delay = 2000;
    let until;
    setList(previous => ({
      request, inspectionRevision,
      refreshing: previous.request === request && Boolean(previous.articles?.length || previous.refreshing),
    }));
    return pollWhileVisible(async signal => {
      // A filtered photo page is never the album manifest. Read only the
      // matching reports and locate photos on demand in the article reader.
      if (query) {
        const reports = await searchReports(query, signal, projectId);
        if (signal.aborted) return null;
        const articles = reports.flatMap(({ article, albums }) => {
          const album = albums.find(item => String(item.projectId) === String(projectId));
          return album ? [articleDetails({ ...article, sectionId: album.sectionId, sectionName: album.sectionName })] : [];
        });
        next = { projectId, articles, query };
      } else if (!next) {
        const { articles: items, canReview, canSuggestAlbums, pendingWeb, editableEvents = [] } =
          await activityRequest(root + 'articles', { signal });
        if (signal.aborted) return null;
        // The album endpoint normally omits state and only returns linked articles.
        const linked = items.filter(item => item.state == null || item.state === 'linked').map(articleDetails);
        next = { projectId, articles: linked, canReview, canSuggestAlbums, pendingWeb, editableEvents };
        // Publish linked titles and photo maps together, even on a cold read.
        if (linked.length) setList(previous => ({ ...previous, preparing: true, canReview, editableEvents }));
        until = Date.now() + 21 * 60_000; // Allow a final read after the server's 20-minute limit.
      }
      if (!query && next.articles.length) {
        const data = await activityRequest(root + 'article-photos', { signal }).catch(error => {
          // A previous album may still be using both workers. Respect other rate limits.
          if (error.status === 429 && error.details?.error === 'MATCH_BUSY') return { pending: true };
          throw error;
        });
        if (signal.aborted) return null;
        if (data.pending || data.state === 'pending' || data.matches?.some(row => row.state === 'pending')) {
          if (Date.now() >= until) throw Error('MATCH_TIMEOUT');
          const wait = delay;
          delay = Math.min(6000, delay + 1000);
          return wait;
        }
        const matches = new Map(data.matches.map(row => [String(row.id), row]));
        if (next.articles.some(article => !matches.has(String(article.id)))) throw Error('MATCH_CHANGED');
        next = { ...next, matches };
      }
      const complete = { ...next, request, inspectionRevision, settled: true };
      setList(complete);
      lastRead.current = { request, inspectionRevision, list: complete, until: Date.now() + 60_000 };
      return null;
    }, null, error => {
      const failure = { failed: true, settled: true, request, inspectionRevision };
      if (!next || isArticleAccessDenied(error)) setList(failure);
      else setList({ ...failure, retryable: true, canReview: next.canReview, editableEvents: next.editableEvents });
    });
  }, [projectId, enabled, reviewing, query, request, inspectionRevision]);
  if (!enabled || list.request !== request) return {};
  // Keep the rail mounted while checking the current album again, with no stale articles or matches.
  if (list.inspectionRevision !== inspectionRevision) return { refreshing: Boolean(list.articles?.length || list.refreshing) };
  return list;
}

function ArticleList({ list, reports, photos, onPreview, onReview, onRead, onEdit, onRetry }) {
  const { articles, canReview, failed } = list;
  const relatedAlbums = useArticleAlbums(list.projectId, list.canSuggestAlbums, articles);
  if (list.retryable) return <p className="album-articles__empty">
    <span role="status">配图暂时无法加载</span>
    <Button size="small" onClick={onRetry}>重试</Button>
  </p>;
  if (!articles) return <p role="status">{failed ? '文章暂时无法加载' : '加载中…'}</p>;
  const pendingLabel = canReview === true && list.pendingWeb > 0 ? `核对新报道 · ${list.pendingWeb}` : null;
  if (!articles.length) return <p className="album-articles__empty">
    {!pendingLabel && <span role="status">{list.query ? '本册没有匹配的报道' : '暂无相关文章'}</span>}
    {canReview === true && onReview && <Button size="small" type={pendingLabel ? 'primary' : undefined}
      aria-haspopup="dialog" onClick={onReview}>{pendingLabel || '查找报道'}</Button>}
  </p>;
  return <>
    {reports.map(({ article, result }) => <ArticleCard key={article.id} query={list.query} article={article} photos={photos} onRead={onRead}
      relatedAlbums={relatedAlbums}
      onRemove={canReview === true && list.editableEvents.some(item => item.id === article.eventId) ? onEdit : null}
      result={result} onPreview={onPreview} />)}
    {pendingLabel && onReview && <Button size="small" theme="borderless" aria-haspopup="dialog" onClick={onReview}>
      {pendingLabel}
    </Button>}
  </>;
}

export default function AlbumArticles({ projectId, albumTitle, scope, compact, query, onSearchReports, photos, inspector, onPreview, previewing, reviewing, toggleRef, onReview, onWrite }) {
  const id = React.useId();
  const [manualOpen, setOpen] = useNavigationState('articleRail', null);
  const [visit, openReader, closeReader] = useNavigationLayer('albumReader', scope);
  const [editing, setEditing] = React.useState(null);
  const [removed, setRemoved] = React.useState(null);
  const [revision, refresh] = React.useReducer(n => n + 1, 0);
  const opener = React.useRef(null);
  const photoOpener = React.useRef(null);
  const readerSnapshot = React.useRef(null);
  const automatic = manualOpen == null && !compact && Boolean(query || photos.length);
  const [checked, checkPhoto] = useNavigationState('checkPublication', false);
  const showInspector = !query && previewing && inspector?.outlet && inspector.photoId;
  const railEnabled = automatic || manualOpen === true || visit?.projectId === projectId;
  const enabled = !reviewing && (railEnabled || Boolean(showInspector && checked));
  const inspectionOutlet = enabled && showInspector ? inspector.outlet : null;
  const [inspection, setInspection] = React.useState({ outlet: null, revision: 0 });
  // One fresh album match read per inspector opening, shared across its slides and the rail.
  if (inspection.outlet !== inspectionOutlet) {
    setInspection({ outlet: inspectionOutlet, revision: inspection.revision + Number(Boolean(inspectionOutlet)) });
  }
  const list = useArticles(projectId, enabled, reviewing, photos, revision, query, inspection.revision);
  const inspectorCurrent = list.inspectionRevision === inspection.revision && list.settled;
  const verifiedReader = enabled && visit?.projectId === projectId && list.articles?.find(item => item.id === visit.assetId);
  // Reuse the already-open reader during the short inspection check. The rail
  // and inspector use only fresh data, and the retained reader stays inert.
  const heldReader = list.refreshing && readerSnapshot.current?.visit === visit &&
    (!list.articles || verifiedReader) ? readerSnapshot.current : null;
  const reading = verifiedReader || heldReader?.article;
  React.useEffect(() => {
    if (enabled && visit && !reading && (list.articles || list.failed)) closeReader();
  }, [enabled, visit, reading, list.articles, list.failed, closeReader]);
  const pendingReview = list.canReview === true && list.pendingWeb > 0 && Boolean(onReview);
  const open = railEnabled && enabled && (manualOpen === true || pendingReview ||
    Boolean(list.articles?.length || list.refreshing || list.preparing || list.retryable));
  const indexes = React.useMemo(() => {
    const map = new Map();
    if (list.matches || list.query) photos.forEach((photo, i) => {
      const id = getPhotoRecordId(photo);
      if (id && getMediaKind(photo) === 'image') map.set(id, i);
    });
    return map;
  }, [photos, list.matches, list.query]);
  const reports = React.useMemo(() => (list.articles || []).map(article => ({
    article,
    result: resolveMatch(list, article, indexes),
  })), [list, indexes]);

  function readFromPhoto(article) {
    if (openReader({ projectId, assetId: article.id, position: 0 }, { omitParams: ['photoId'] })) {
      photoOpener.current = { photoId: inspector.photoId, articleId: String(article.id) };
      inspector.remember();
    }
  }
  const read = React.useCallback((article, button) => {
    opener.current = { button, heading: button.dataset.articleHeading };
    openReader({ projectId, assetId: article.id, position: 0 });
  }, [openReader, projectId]);

  // A report-only hit is useful even when no photo metadata matched the
  // query. Reuse the visible rail without issuing an additional request.
  React.useEffect(() => {
    const count = list.articles?.length;
    if (!onSearchReports || !open || !query || list.query !== query || !count) return;
    onSearchReports({ query, count, inline: compact, show(button) {
      if (count === 1) read(list.articles[0], button);
      else {
        toggleRef.current?.focus({ preventScroll: true });
        toggleRef.current?.scrollIntoView({ block: 'center' });
      }
    } });
    return () => onSearchReports(null);
  }, [onSearchReports, open, query, list, read, toggleRef, compact]);
  function edit(article, button) {
    opener.current = { button };
    setEditing({ article, events: list.editableEvents });
  }
  function saved(undo = null) {
    setEditing(null);
    setOpen(true);
    setRemoved(undo);
    opener.current = { button: toggleRef.current };
    refresh();
  }
  const modalOpen = Boolean(reading || editing);
  // The dialog unmounts before React removes inert from the rail, including its mobile portal.
  React.useLayoutEffect(() => {
    if (modalOpen || !opener.current) return;
    const { button, heading } = opener.current;
    const replacement = heading && Array.from(toggleRef.current?.closest('.album-articles')
      ?.querySelectorAll('button[data-article-heading]') || []).find(entry => entry.dataset.articleHeading === heading);
    const target = button?.isConnected ? button : replacement;
    if (!target && list.refreshing) return;
    (target || toggleRef.current)?.focus({ preventScroll: true });
    opener.current = null;
  }, [modalOpen, toggleRef, list.articles, list.refreshing]);

  // The viewer and its portal remount after returning from the article. A
  // reference to the old button is no longer usable. Keep the viewer's
  // default focus if the photo, edition or access changed in the meantime.
  React.useLayoutEffect(() => {
    if (visit || !showInspector || !photoOpener.current) return;
    const { photoId, articleId } = photoOpener.current;
    if (inspector.photoId === photoId && !inspectorCurrent) return;
    photoOpener.current = null;
    if (inspector.photoId !== photoId) return;
    const buttons = inspector.outlet.querySelectorAll('button[data-article-id]');
    const button = Array.from(buttons).find(item => item.dataset.articleId === articleId);
    button?.focus({ preventScroll: true });
  }, [visit, showInspector, inspector, inspectorCurrent]);

  // Use the same verified, ordered result in the reader and the card.
  const freshResult = verifiedReader && reports.find(report => report.article.id === verifiedReader.id)?.result;
  React.useLayoutEffect(() => {
    if (list.refreshing) return;
    readerSnapshot.current = verifiedReader ? { visit, article: verifiedReader, result: freshResult, indexes } : null;
  }, [verifiedReader, visit, freshResult, indexes, list.refreshing]);
  const result = heldReader ? heldReader.result : freshResult;
  const readerIndexes = heldReader ? heldReader.indexes : indexes;
  const sequence = result?.matched || [];
  function matchImage(key) {
    const photoId = result?.imageMatches?.[key];
    const index = readerIndexes.get(String(photoId));
    if (index == null || !sequence.includes(index)) return null;
    return { photoId, preview: () => onPreview(index, sequence) };
  }

  // Keep a compact search result in the page flow, even with zero photos.
  const inline = Boolean(compact && query);
  const floating = compact && !inline;
  // On phones the panel floats over the grid. Dismiss without stealing Escape from the photo viewer.
  React.useEffect(() => {
    if (!floating || !open || previewing || modalOpen) return;
    const panel = toggleRef.current?.closest('.album-articles');
    const outside = event => {
      if (panel?.contains(event.target)) return;
      // Dismissing on a thumbnail shouldn't also launch the photo viewer.
      if (event.target.closest?.('.detail-gallery')) {
        event.preventDefault();
        event.stopPropagation();
      }
      setOpen(false);
    };
    document.addEventListener('click', outside, true);
    return () => document.removeEventListener('click', outside, true);
  }, [floating, open, previewing, modalOpen, toggleRef, setOpen]);

  if (reviewing) return null;
  const panel = <GlassPopoverPanel className="album-articles" role="region" aria-label="相关文章" data-compact={compact}
    data-inline={inline} data-open={open} inert={modalOpen} onKeyDown={event => {
      if (open && !previewing && !modalOpen && event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        toggleRef.current?.focus({ preventScroll: true });
      }
    }}>
    <div className="album-articles__bar">
      <button className="album-articles__toggle" type="button" ref={toggleRef} aria-expanded={open} aria-controls={id}
        aria-label="相关文章" title={open ? '收起相关文章' : '展开相关文章'} onClick={() => setOpen(!open)}>
        <Newspaper size={16} aria-hidden="true" />
        <span>{floating && !open ? '文章' : '相关文章'}</span>
        {query && open && list.articles && <span className="album-articles__count">{list.articles.length} 篇</span>}
        {inline ? <ChevronDown size={16} aria-hidden="true" /> :
          open && (compact ? <X size={17} /> : <PanelRightClose size={16} />)}
      </button>
      {open && list.canReview === true && <button type="button" title="添加相关文章" aria-label="添加相关文章"
        className="album-articles__add" aria-haspopup="dialog" onClick={event => edit(null, event.currentTarget)}>
        <Plus size={17} aria-hidden="true" />
      </button>}
    </div>
    <div className="album-articles__list" id={id} hidden={!open}>
      {open && removed && <ArticleUndo key={removed.url} projectId={projectId} removed={removed} onRestore={saved} />}
      {open && <ArticleList list={list} reports={reports} photos={photos} onPreview={onPreview} onReview={onReview}
        onRead={read} onEdit={edit} onRetry={refresh} />}
    </div>
  </GlassPopoverPanel>;
  return <>
    {floating ? createPortal(panel, document.body) : panel}
    {showInspector && createPortal(<PhotoPublications reports={reports} list={inspectorCurrent ? list : {}}
      index={inspectorCurrent ? indexes.get(inspector.photoId) : undefined}
      enabled={enabled} checked={checked || enabled && (!inspectorCurrent || list.failed)}
      onCheck={() => checkPhoto(true)} onRead={readFromPhoto} />, inspector.outlet)}
    {editing && <AlbumArticleEdit {...editing} projectId={projectId} onSaved={saved}
      onClose={stale => { setEditing(null); if (stale) refresh(); }} />}
    {reading && <AlbumArticleReader key={reading.id} projectId={projectId} albumLabel={albumTitle} article={reading}
      matchImage={query ? undefined : matchImage} locateMatchedPhotos={Boolean(query)} previewing={previewing || Boolean(heldReader)} onWrite={onWrite} onRefreshMatches={refresh} visit={visit} onClose={closeReader} />}
  </>;
}
