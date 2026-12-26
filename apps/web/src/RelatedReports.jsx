import React from 'react';
import { Images, Newspaper, PenLine } from 'lucide-react';
import { GlassPopoverPanel } from './components/liquid-glass/glass-popover';
import { Button } from './ui';
import { activityRequest } from './activityAssetsApi';
import useMaxWidth from './useMaxWidth';
import { publicArticleUrl } from './utils/activityIntelImport';
import './RelatedReports.css';

const Reader = React.lazy(() => import('./AlbumArticleReader'));
const DISPLAY = 3;
const ALBUMS = 2;

// One confirmed article may be attached to a whole event and to several
// separately managed albums. Retain the exact source for each reading copy.
function collect(events, query) {
  const sources = new Map();
  const terms = query.toLowerCase().split(/\s+/).slice(0, 6);
  const matches = events.flatMap(event => event.albums.map(album => {
    const name = [event.name, album.title, album.sectionName].join(' ').toLowerCase();
    return { event, album, score: terms.filter(term => name.includes(term)).length };
  }));
  // Use the closest album's archive for both reading and writing.
  for (const { event, album } of matches.sort((a, b) => b.score - a.score)) {
    for (const report of event.reports || []) {
      if (!report.id) continue;
      const key = report.url || report.id;
      if (!sources.has(key)) {
        const article = { ...report, eventId: event.id, link: publicArticleUrl(report.url || ''),
          meta: [report.channel, report.publishedAt].filter(Boolean).join(' · ') };
        sources.set(key, { article, albums: new Map() });
      }
      const { albums } = sources.get(key);
      const section = album.needsReview ? null : album.sectionId;
      albums.set(`${album.projectId}:${section}`, { ...album, section });
    }
  }
  return [...sources.values()].map(({ article, albums }) => ({ article, albums: [...albums.values()] }));
}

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
      if (!signal.aborted && Array.isArray(data.events)) setResults(collect(data.events, query));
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
      {visible.map(({ article, albums }) => <GlassPopoverPanel key={article.id} className="related-reports__item">
        <div className="related-reports__top">
          <small>{article.meta}</small>
          {onWrite && <Button size="small" theme="borderless" onDemand icon={<PenLine size={14} />}
            onClick={() => onWrite(article)}>用于写稿</Button>}
        </div>
        <h3><button type="button" aria-haspopup="dialog" title={article.title} onClick={event => {
          opener.current = event.currentTarget;
          setReading({ article, projectId: albums[0].projectId });
        }}>{article.title}</button></h3>
        <Snippet query={query} article={article} />
        <div className="related-reports__albums" data-expanded={expanded}>
          {(expanded ? albums : albums.slice(0, ALBUMS)).map(({ projectId, title, section, sectionName }) =>
            <button type="button" key={`${projectId}:${section}`} onClick={() => onOpenAlbum(projectId, section)}>
              <Images size={14} aria-hidden="true" /><span>{title}{section && sectionName ? ' · ' + sectionName : ''}</span>
            </button>)}
        </div>
      </GlassPopoverPanel>)}
    </div>
    {reading && <React.Suspense fallback={null}><Reader {...reading} matchImage={() => null} onWrite={onWrite}
      onClose={() => {
        setReading(null);
        requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
      }} /></React.Suspense>}
  </section>;
}
