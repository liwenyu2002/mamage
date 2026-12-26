import React from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Newspaper, PanelRightClose, X } from 'lucide-react';
import { GlassPopoverPanel } from './components/liquid-glass/glass-popover';
import { Button } from './ui';
import { activityRequest } from './activityAssetsApi';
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

function ArticleCard({ article, result, indexes, photos, onPreview }) {
  const matched = (result?.photoIds || []).map(id => indexes.get(String(id))).filter(i => i != null);
  const link = publicArticleUrl(article.url);
  const meta = [article.sourceLabel || article.channel, article.publishedAt, article.sectionName].filter(Boolean).join(' · ');
  const heading = <>
    <h3>{article.title}</h3>
    {link && <ArrowUpRight size={16} aria-hidden="true" />}
  </>;
  return <article>
    {link ? <a href={link} title={article.title} target="_blank" rel="noopener noreferrer">{heading}</a> : heading}
    <p>
      <span title={meta}>{meta}</span>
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
  </article>;
}

function useArticles(projectId, enabled, reviewing, photos) {
  const [list, setList] = React.useState({});
  const lastRead = React.useRef(null);
  const photoIds = React.useMemo(() => enabled
    ? photos.map(photo => `${getPhotoRecordId(photo)}:${photo.timelineSectionId ?? ''}`).join(',') : '', [enabled, photos]);

  React.useEffect(() => {
    if (reviewing) {
      lastRead.current = null;
      setList({});
      return;
    }
    if (!enabled) return;
    // Keep a successful result for quick toggles in this album only. Recheck after edits.
    const last = lastRead.current;
    if (last?.projectId === projectId && last.photoIds === photoIds && last.until > Date.now()) return;
    lastRead.current = null;
    const controller = new AbortController();
    const { signal } = controller;
    const root = `/albums/${projectId}/`;
    async function load() {
      const { articles: items, canReview } = await activityRequest(root + 'articles', { signal });
      if (signal.aborted) return;
      const linked = items.filter(item => item.state == null || item.state === 'linked');
      setList({ articles: linked, canReview });
      if (linked.length) {
        const data = await activityRequest(root + 'article-photos', { signal });
        if (signal.aborted) return;
        setList({ articles: linked, canReview, matches: new Map(data.matches.map(row => [row.id, row])) });
      }
      lastRead.current = { projectId, photoIds, until: Date.now() + 60_000 };
    }
    setList({});
    load().catch(() => { if (!signal.aborted) setList(prev => ({ ...prev, failed: true })); });
    return () => controller.abort();
  }, [projectId, enabled, reviewing, photoIds]);
  return list;
}

function ArticleList({ list, photos, onPreview, onReview }) {
  const { articles, canReview, matches, failed } = list;
  const indexes = React.useMemo(() => new Map(photos.map((photo, i) => [getPhotoRecordId(photo), i])), [photos]);
  if (!articles) return <p role="status">{failed ? '文章暂时无法加载' : '加载中…'}</p>;
  if (!articles.length) return <p className="album-articles__empty">
    <span role="status">暂无相关文章</span>
    {canReview === true && onReview && <Button size="small" aria-haspopup="dialog" onClick={onReview}>查找报道</Button>}
  </p>;
  return articles.map(article => <ArticleCard key={article.id} article={article} photos={photos} indexes={indexes}
    result={matches?.get(article.id) || (failed || matches ? { state: 'error' } : null)} onPreview={onPreview} />);
}

export default function AlbumArticles({ projectId, compact, photos, onPreview, previewing, reviewing, toggleRef, onReview }) {
  const id = React.useId();
  const [manualOpen, setOpen] = React.useState(null);
  const automatic = manualOpen == null && !compact && photos.length > 0;
  const enabled = !reviewing && (automatic || manualOpen === true);
  const list = useArticles(projectId, enabled, reviewing, photos);
  const open = enabled && (manualOpen === true || Boolean(list.articles?.length));

  // On phones the panel floats over the grid. Dismiss without stealing Escape from the photo viewer.
  React.useEffect(() => {
    if (!compact || !open || previewing) return;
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
  }, [compact, open, previewing, toggleRef]);

  if (reviewing) return null;
  const panel = <GlassPopoverPanel className="album-articles" role="region" aria-label="相关文章" data-compact={compact}
    data-open={open} onKeyDown={event => {
      if (open && event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        toggleRef.current?.focus({ preventScroll: true });
      }
    }}>
    <button className="album-articles__toggle" type="button" ref={toggleRef} aria-expanded={open} aria-controls={id}
      aria-label="相关文章" title={open ? '收起相关文章' : '展开相关文章'} onClick={() => setOpen(!open)}>
      <Newspaper size={16} aria-hidden="true" />
      <span>{compact && !open ? '文章' : '相关文章'}</span>
      {open && (compact ? <X size={17} /> : <PanelRightClose size={16} />)}
    </button>
    <div className="album-articles__list" id={id} hidden={!open}>
      {open && <ArticleList list={list} photos={photos} onPreview={onPreview} onReview={onReview} />}
    </div>
  </GlassPopoverPanel>;
  return compact ? createPortal(panel, document.body) : panel;
}
