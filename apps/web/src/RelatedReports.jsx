import React from 'react';
import { Images, Newspaper } from 'lucide-react';
import { GlassPopoverPanel } from './components/liquid-glass/glass-popover';
import { Button } from './ui';
import WriteFromArticle from './WriteFromArticle';
import { activityRequest } from './activityAssetsApi';
import useMaxWidth from './useMaxWidth';
import collectRelatedReports from './collectRelatedReports';
import './RelatedReports.css';

const Reader = React.lazy(() => import('./AlbumArticleReader'));
const DISPLAY = 3;
const ALBUMS = 2;

function Snippet({ query, article }) {
  const { excerpt, summary } = article;
  const terms = /^https?:\/\//i.test(query) ? [] : query.toLowerCase().split(/\s+/).slice(0, 6);
  const fields = [excerpt, summary].filter(Boolean).map(s => s.replace(/\s+/g, ' ').trim());
  const text = fields.find(value => terms.some(word => value.toLowerCase().includes(word))) || fields[0];
  if (!text) return null;
  const lower = text.toLowerCase();
  const term = terms.find(word => lower.includes(word));
  const index = term ? lower.indexOf(term) : -1;
  return <p>{index < 0 ? text : <>{text.slice(0, index)}<mark>{text.slice(index, index + term.length)}</mark>
    {text.slice(index + term.length)}</>}</p>;
}

export default function RelatedReports({ query, onOpenAlbum, onWrite }) {
  const reportListId = React.useId();
  const [results, setResults] = React.useState([]);
  const [reading, setReading] = React.useState(null);
  const [expanded, setExpanded] = React.useState(false);
  const limit = useMaxWidth(660) ? 1 : DISPLAY;
  const opener = React.useRef(null);
  // App keys the component by query and workspace. A slow or unavailable
  // report service must never delay, replace or change photo results.
  React.useEffect(() => {
    if (!query || query.length > 8192) return;
    const controller = new AbortController();
    const { signal } = controller;
    activityRequest(`/search?preview=1&q=${encodeURIComponent(query)}`, { signal }).then(data => {
      if (!signal.aborted && Array.isArray(data.events)) setResults(collectRelatedReports(data.events, query));
    }).catch(() => { /* The explicit report lookup remains available with retry. */ });
    return () => controller.abort();
  }, [query]);

  if (!results.length) return null;
  const visible = expanded ? results : results.slice(0, limit);
  const more = results.length > limit || results.some(hit => hit.albums.length > ALBUMS);
  return <section className="related-reports" aria-label="相关报道">
    <div className="related-reports__heading">
      <h2><Newspaper size={16} aria-hidden="true" />相关报道</h2>
      {more && <Button size="small" theme="borderless" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '展开更多'}</Button>}
    </div>
    <div className="related-reports__grid">
      {visible.map(({ article, albums }) => {
        const key = `${article.eventId}:${article.id}`;
        const headingId = `${reportListId}-title-${key}`;
        const albumId = `${reportListId}-album-${key}`;
        return <GlassPopoverPanel key={key} className="related-reports__item" role="group"
          aria-labelledby={`${headingId} ${albumId}`}>
          <div className="related-reports__top">
            <small>{article.meta}</small>
            <WriteFromArticle article={article} onWrite={onWrite} />
          </div>
          <h3 id={headingId}><button type="button" aria-haspopup="dialog" title={article.title} onClick={event => {
            opener.current = event.currentTarget;
            setReading({ article, projectId: albums[0].projectId });
          }}>{article.title}</button></h3>
          <Snippet query={query} article={article} />
          <div className="related-reports__albums" data-expanded={expanded}>
            {(expanded ? albums : albums.slice(0, ALBUMS)).map(({ projectId, title, section, sectionName }, index) =>
              <button type="button" key={`${projectId}:${section}`} onClick={() => onOpenAlbum(projectId, section)}>
                <Images size={14} aria-hidden="true" /><span id={index === 0 ? albumId : undefined}>
                  {title}{section && sectionName ? ' · ' + sectionName : ''}
                </span>
              </button>)}
          </div>
        </GlassPopoverPanel>;
      })}
    </div>
    {reading && <React.Suspense fallback={null}><Reader {...reading} locateMatchedPhotos onWrite={onWrite}
      onClose={() => {
        setReading(null);
        requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
      }} /></React.Suspense>}
  </section>;
}
