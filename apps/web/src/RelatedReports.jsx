import React from 'react';
import { Images, Newspaper } from 'lucide-react';
import { GlassPopoverPanel } from './components/liquid-glass/glass-popover';
import { Button } from './ui';
import WriteFromArticle from './WriteFromArticle';
import { AlbumArticleReader as Reader } from './activityDialogs';
import { searchReports, ReportSnippet } from './ReportSearch';
import { useNavigationState } from './useNavigation';
import useReportReader from './useReportReader';
import useMaxWidth from './useMaxWidth';
import './RelatedReports.css';

const DISPLAY = 3;
const ALBUMS = 2;

export default function RelatedReports({ query, scope, onOpenAlbum, onWrite }) {
  const reportListId = React.useId();
  const [results, setResults] = React.useState(null);
  const { read, controlId, reader } = useReportReader('relatedReader', scope, results);
  const [expanded, setExpanded] = useNavigationState('relatedReportsExpanded', false);
  const limit = useMaxWidth(660) ? 1 : DISPLAY;
  // App keys the component by query and workspace. A slow or unavailable
  // report service must never delay, replace or change photo results.
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    searchReports(query, signal).then(reports => {
      if (!signal.aborted) setResults(reports);
    }).catch(() => { if (!signal.aborted) setResults([]); });
    return () => controller.abort();
  }, [query]);

  if (!results?.length) return null;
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
            <WriteFromArticle article={{ ...article, albums }} onWrite={onWrite} />
          </div>
          <h3 id={headingId}><button type="button" aria-haspopup="dialog" title={article.title} id={controlId(article, albums[0].projectId)}
            onClick={() => read(article, albums[0].projectId)}>{article.title}</button></h3>
          <ReportSnippet query={query} article={article} />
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
    {reader && <Reader {...reader} locateMatchedPhotos onWrite={onWrite} />}
  </section>;
}
