import React from 'react';
import { ArrowUpRight, Images, Newspaper } from 'lucide-react';
import { GlassPopoverPanel } from './components/liquid-glass/glass-popover';
import { Button, Modal } from './ui';
import useArticleImages, { validImage } from './useArticleImages';
import WriteFromArticle from './WriteFromArticle';
import { AlbumArticleReader as Reader } from './activityDialogs';
import { searchReports, ReportSnippet } from './ReportSearch';
import { useNavigationState } from './useNavigation';
import useReportReader from './useReportReader';

// Search can share a row with an album. Measure the space inside this section,
// since viewport width alone cannot tell how many cards fit beside it.
function useReportColumns(ready) {
  const grid = React.useRef(null);
  const [columns, setColumns] = React.useState(1);
  React.useLayoutEffect(() => {
    const node = grid.current;
    if (!node) return;
    const measure = () => setColumns(Math.min(3, Math.max(1, Math.floor((node.clientWidth + 12) / 316))));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ready]);
  return [grid, columns];
}

const ALBUMS = 2;

function Illustration({ article, albumId, onOpenPhoto }) {
  const { key, caption } = article.illustration;
  const edition = React.useMemo(() => ({ blocks: [{ type: 'image', key }] }), [key]);
  const observe = useArticleImages(`/albums/${albumId}/articles/${article.id}`, edition);
  const target = React.useRef(null);
  const [url, setUrl] = React.useState(null);
  const [open, setOpen] = React.useState(false);
  React.useEffect(() => observe(null, new Map([[target.current, [{ key, show: setUrl }]]])), [observe, key]);
  const photo = Number.isSafeInteger(article.matchedPhotoId) && article.matchedPhotoId > 0 && onOpenPhoto;
  const candidate = article.matchKinds?.includes('photoCandidate');
  if (url === '') return null;
  return <>
    <button type="button" ref={target} className="related-reports__image" disabled={!url}
      aria-label={photo ? `查看《${article.title}》的${candidate ? '系统匹配照片' : '出镜照片'}` : `放大报道配图，${caption}`}
      aria-haspopup="dialog" onClick={() => photo ? onOpenPhoto(article.matchedPhotoId) : setOpen(true)}>
      {url && <img src={url} alt="" decoding="async" onError={() => setUrl('')} />}
    </button>
    {open && url && <Modal visible lockBackground title="报道配图" width={760} footer={null} onCancel={() => setOpen(false)}>
      <figure className="related-reports__figure">
        <img src={url} alt={caption} />
        <figcaption>{caption}</figcaption>
      </figure>
    </Modal>}
  </>;
}

export default function RelatedReports({ query, scope, onOpenAlbum, onOpenPhoto, onWrite }) {
  const reportListId = React.useId();
  const [results, setResults] = React.useState(null);
  const { read, controlId, reader } = useReportReader('relatedReader', scope, results);
  const [expanded, setExpanded] = useNavigationState('relatedReportsExpanded', false);
  const [grid, columns] = useReportColumns(Boolean(results?.length));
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
  const distinct = results.filter(hit => !hit.additionalEdition);
  const collapsed = distinct.slice(0, columns);
  const visible = expanded ? results : collapsed;
  const displayColumns = Math.min(columns, visible.length);
  const more = expanded || results.length > collapsed.length || collapsed.some(hit => hit.albums.length > ALBUMS);
  return <section className="related-reports" aria-label="相关报道" data-single={distinct.length === 1} data-expanded={expanded}>
    <div className="related-reports__heading">
      <h2><Newspaper size={15} aria-hidden="true" />相关报道</h2>
      {more && <Button size="small" theme="borderless" aria-expanded={expanded} aria-controls={reportListId}
        onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '展开更多'}</Button>}
    </div>
    <div className="related-reports__grid" id={reportListId} ref={grid}
      style={{ gridTemplateColumns: `repeat(${displayColumns}, minmax(0, 1fr))` }}>
      {visible.map(({ article, albums }) => {
        const key = `${article.eventId}:${article.id}`;
        const headingId = `${reportListId}-title-${key}`;
        const detailId = `${reportListId}-detail-${key}`;
        const albumId = `${reportListId}-album-${key}`;
        const title = article.title?.trim() || '阅读报道';
        return <GlassPopoverPanel key={key} className="related-reports__item" role="group"
          aria-labelledby={`${headingId} ${albumId}`}>
          {validImage({ key: article.illustration?.key, type: 'image' }) &&
            <Illustration key={article.illustration.key} article={article} albumId={albums[0].projectId} onOpenPhoto={onOpenPhoto} />}
          {article.meta && <small className="related-reports__meta" title={article.meta}>{article.meta}</small>}
          <div className="related-reports__headline">
            <h3 id={headingId}><button type="button" aria-haspopup="dialog" aria-describedby={detailId}
              title={title} id={controlId(article, albums[0].projectId)}
              onClick={() => read(article, albums[0].projectId)}>{title}</button></h3>
            {article.link && <a href={article.link} title="打开原文" aria-label={`打开《${title}》原文`}
              target="_blank" rel="noopener noreferrer"><ArrowUpRight size={16} aria-hidden="true" /></a>}
          </div>
          <div className="related-reports__detail" id={detailId}>
            <ReportSnippet query={query} article={article} onOpenPhoto={onOpenPhoto} compact />
          </div>
          <div className="related-reports__albums" data-expanded={expanded}>
            {(expanded ? albums : albums.slice(0, ALBUMS)).map(({ projectId, title, section, sectionName }, index) => {
              const label = section && sectionName ? `${title} · ${sectionName}` : title;
              return <button type="button" key={`${projectId}:${section}`} title={label} onClick={() => onOpenAlbum(projectId, section)}>
                <Images size={14} aria-hidden="true" /><span id={index === 0 ? albumId : undefined}>{label}</span>
              </button>;
            })}
          </div>
          <WriteFromArticle article={{ ...article, albums }} onWrite={onWrite} />
        </GlassPopoverPanel>;
      })}
    </div>
    {reader && <Reader {...reader} locateMatchedPhotos onWrite={onWrite} />}
  </section>;
}
