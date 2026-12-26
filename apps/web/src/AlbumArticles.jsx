import React from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Newspaper, PanelRightClose, Plus, Trash2, X } from 'lucide-react';
import { GlassPopoverPanel } from './components/liquid-glass/glass-popover';
import { Button } from './ui';
import AlbumArticleReader from './AlbumArticleReader';
import AlbumArticleEdit, { ArticleUndo } from './AlbumArticleEdit';
import ArticleAlbumSuggestions, { useArticleAlbums } from './ArticleAlbumSuggestions';
import { activityRequest } from './activityAssetsApi';
import { pollWhileVisible } from './services/visiblePolling';
import { publicArticleUrl } from './utils/activityIntelImport';
import { getPhotoRecordId } from './utils/photoMedia';
import './AlbumArticles.css';

function matchText(result, count) {
  if (!result) return '正在匹配配图…';
  if (result.state === 'unavailable') return '暂时无法读取配图';
  if (result.state === 'empty') return '原文没有配图';
  if (result.state === 'error') return '暂时无法匹配';
  if (count) return `本册匹配 ${count} 张${result.state === 'partial' ? '（部分）' : ''}`;
  if (result.state === 'partial' || result.photoIds?.length) return '部分图片暂无法比对';
  return '本册未找到同图';
}

const PREVIEWS = 3;

function matchedIndexes(result, indexes) {
  return (result?.photoIds || []).map(id => indexes.get(String(id))).filter(i => i != null);
}

function ArticleCard({ article, result, indexes, photos, onPreview, onRead, onRemove, relatedAlbums }) {
  const matched = matchedIndexes(result, indexes);
  const link = publicArticleUrl(article.url || '');
  const metaId = React.useId();
  const source = article.sourceLabel || article.channel;
  const meta = [source, article.publishedAt, article.sectionName].filter(Boolean).join(' · ');
  return <article>
    <div className="album-articles__heading">
      <h3><button type="button" aria-haspopup="dialog" aria-describedby={metaId} title={article.title}
        onClick={event => onRead({ ...article, link, meta }, event.currentTarget)}>{article.title}</button></h3>
      {link && <a href={link} title="打开原文" aria-label={`打开《${article.title}》原文`}
        aria-describedby={metaId} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={17} aria-hidden="true" /></a>}
      {onRemove && <button type="button" className="album-articles__remove" aria-haspopup="dialog"
        title="移除关联" aria-label={`移除《${article.title}》的关联`} aria-describedby={metaId}
        onClick={event => onRemove(article, event.currentTarget)}><Trash2 size={15} aria-hidden="true" /></button>}
    </div>
    <p>
      <span id={metaId} title={meta}>{source}
        {article.publishedAt && <>{source && ' · '}<time>{article.publishedAt}</time></>}
        {article.sectionName && ` · ${article.sectionName}`}</span>
      <span role="status">{matchText(result, matched.length)}</span>
    </p>
    {matched.length > 0 && <div className="album-articles__photos">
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

function useArticles(projectId, enabled, reviewing, photos, revision) {
  const [list, setList] = React.useState({});
  const lastRead = React.useRef(null);
  const photoIds = React.useMemo(() => enabled
    ? photos.map(photo => `${getPhotoRecordId(photo)}:${photo.timelineSectionId ?? ''}`).join(',') : '', [enabled, photos]);

  React.useEffect(() => {
    if (!enabled) {
      if (reviewing) lastRead.current = null;
      setList({});
      return;
    }
    // Restore the list and its permissions together, only after validating the cache.
    const last = lastRead.current;
    if (last?.projectId === projectId && last.revision === revision && last.photoIds === photoIds && last.until > Date.now()) {
      setList(last.list);
      return;
    }
    lastRead.current = null;
    const root = `/albums/${projectId}/`;
    let next;
    let delay = 2000;
    let until;
    setList({});
    return pollWhileVisible(async signal => {
      if (!next) {
        const { articles: items, canReview, canSuggestAlbums, pendingWeb, editableEvents = [] } =
          await activityRequest(root + 'articles', { signal });
        if (signal.aborted) return null;
        const linked = items.filter(item => item.state == null || item.state === 'linked');
        next = { projectId, articles: linked, canReview, canSuggestAlbums, pendingWeb, editableEvents };
        setList(next);
        until = Date.now() + 21 * 60_000; // Allow a final read after the server's 20-minute limit.
      }
      if (next.articles.length) {
        const data = await activityRequest(root + 'article-photos', { signal }).catch(error => {
          // A previous album may still be using both workers. Respect other rate limits.
          if (error.status === 429 && error.details?.error === 'MATCH_BUSY') return { pending: true };
          throw error;
        });
        if (signal.aborted) return null;
        if (data.pending === true) {
          if (Date.now() >= until) throw Error('MATCH_TIMEOUT');
          const wait = delay;
          delay = Math.min(6000, delay + 1000);
          return wait;
        }
        next = { ...next, matches: new Map(data.matches.map(row => [row.id, row])) };
        setList(next);
      }
      lastRead.current = { projectId, photoIds, revision, list: next, until: Date.now() + 60_000 };
      return null;
    }, null, error => {
      if ([401, 403, 404].includes(error.status)) setList({ failed: true });
      else setList(prev => ({ ...prev, failed: true }));
    });
  }, [projectId, enabled, reviewing, photoIds, revision]);
  return list;
}

function ArticleList({ list, photos, indexes, onPreview, onReview, onRead, onEdit }) {
  const { articles, canReview, matches, failed } = list;
  const relatedAlbums = useArticleAlbums(list.projectId, list.canSuggestAlbums, articles);
  if (!articles) return <p role="status">{failed ? '文章暂时无法加载' : '加载中…'}</p>;
  if (!articles.length) return <p className="album-articles__empty">
    <span role="status">暂无相关文章</span>
    {canReview === true && onReview && <Button size="small" aria-haspopup="dialog" onClick={onReview}>查找报道</Button>}
  </p>;
  return <>
    {articles.map(article => <ArticleCard key={article.id} article={article} photos={photos} indexes={indexes} onRead={onRead}
      relatedAlbums={relatedAlbums}
      onRemove={canReview === true && list.editableEvents.some(item => item.id === article.eventId) ? onEdit : null}
      result={matches?.get(article.id) || (failed || matches ? { state: 'error' } : null)} onPreview={onPreview} />)}
    {list.pendingWeb > 0 && onReview && <Button size="small" theme="borderless" aria-haspopup="dialog" onClick={onReview}>
      核对新报道 · {list.pendingWeb}
    </Button>}
  </>;
}

export default function AlbumArticles({ projectId, compact, photos, onPreview, previewing, reviewing, toggleRef, onReview, onWrite }) {
  const id = React.useId();
  const [manualOpen, setOpen] = React.useState(null);
  const [reading, setReading] = React.useState(null);
  const [editing, setEditing] = React.useState(null);
  const [removed, setRemoved] = React.useState(null);
  const [revision, refresh] = React.useReducer(n => n + 1, 0);
  const opener = React.useRef(null);
  const automatic = manualOpen == null && !compact && photos.length > 0;
  const enabled = !reviewing && (automatic || manualOpen === true);
  const list = useArticles(projectId, enabled, reviewing, photos, revision);
  const open = enabled && (manualOpen === true || Boolean(list.articles?.length));
  const indexes = React.useMemo(() => new Map(list.matches ? photos.map((photo, i) => [getPhotoRecordId(photo), i]) : []),
    [photos, list.matches]);

  function read(article, button) {
    opener.current = button;
    setReading(article);
  }
  function edit(article, button) {
    opener.current = button;
    setEditing({ article, events: list.editableEvents });
  }
  function saved(undo = null) {
    setEditing(null);
    setOpen(true);
    setRemoved(undo);
    opener.current = toggleRef.current;
    refresh();
  }
  const modalOpen = Boolean(reading || editing);
  // The dialog unmounts before React removes inert from the rail, including its mobile portal.
  React.useLayoutEffect(() => {
    if (modalOpen || !opener.current) return;
    (opener.current.isConnected ? opener.current : toggleRef.current)?.focus({ preventScroll: true });
    opener.current = null;
  }, [modalOpen, toggleRef]);

  // Matching can finish after the reader opens. Use the same filtered order as the card.
  const result = reading && list.matches?.get(reading.id);
  const sequence = matchedIndexes(result, indexes);
  function matchImage(key) {
    const photoId = result?.imageMatches?.[key];
    const index = indexes.get(String(photoId));
    if (index == null || !sequence.includes(index)) return null;
    return { thumbSrc: photos[index].thumbSrc, preview: () => onPreview(index, sequence) };
  }

  // On phones the panel floats over the grid. Dismiss without stealing Escape from the photo viewer.
  React.useEffect(() => {
    if (!compact || !open || previewing || modalOpen) return;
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
  }, [compact, open, previewing, modalOpen, toggleRef]);

  if (reviewing) return null;
  const panel = <GlassPopoverPanel className="album-articles" role="region" aria-label="相关文章" data-compact={compact}
    data-open={open} inert={modalOpen} onKeyDown={event => {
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
        <span>{compact && !open ? '文章' : '相关文章'}</span>
        {open && (compact ? <X size={17} /> : <PanelRightClose size={16} />)}
      </button>
      {open && list.canReview === true && <button type="button" title="添加相关文章" aria-label="添加相关文章"
        className="album-articles__add" aria-haspopup="dialog" onClick={event => edit(null, event.currentTarget)}>
        <Plus size={17} aria-hidden="true" />
      </button>}
    </div>
    <div className="album-articles__list" id={id} hidden={!open}>
      {open && removed && <ArticleUndo key={removed.url} projectId={projectId} removed={removed} onRestore={saved} />}
      {open && <ArticleList list={list} photos={photos} indexes={indexes} onPreview={onPreview} onReview={onReview}
        onRead={read} onEdit={edit} />}
    </div>
  </GlassPopoverPanel>;
  return <>
    {compact ? createPortal(panel, document.body) : panel}
    {editing && <AlbumArticleEdit {...editing} projectId={projectId} onSaved={saved}
      onClose={stale => { setEditing(null); if (stale) refresh(); }} />}
    {reading && <AlbumArticleReader key={reading.id} projectId={projectId} article={reading}
      matchImage={matchImage} previewing={previewing} onWrite={onWrite} onClose={() => setReading(null)} />}
  </>;
}
