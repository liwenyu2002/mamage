import React from 'react';
import { ChevronRight } from 'lucide-react';

function reportSource(article) {
  const host = article.link && new URL(article.link).hostname;
  const media = article.sourceLabel || article.channel;
  return [media, host !== media && host].filter(Boolean).join(' · ') || '来源未注明';
}

// Only build the reverse lookup for the photo currently open in the viewer.
function publicationsForPhoto(reports, index) {
  const entries = new Map();
  let pending = false, incomplete = false;
  for (const { article, result } of reports) {
    if (result.state === 'pending') pending = true;
    if (result.missingPhotos || ['partial', 'unavailable', 'error'].includes(result.state)) incomplete = true;
    if (!result.matched.includes(index)) continue;
    // Multiple events can cite the same edition. Keep distinct editions at the same URL.
    const key = article.link ? JSON.stringify([article.link, article.edition, article.title, article.publishedAt]) : article.id;
    if (!entries.has(key)) entries.set(key, { article, source: reportSource(article) });
  }
  return { entries, pending, incomplete: incomplete || pending };
}

function ReportSource({ article, source, onRead }) {
  const { title, publishedAt } = article;
  return <button type="button" className="article-usage__report" data-article-id={article.id} aria-haspopup="dialog"
    aria-label={`查看匹配依据：${source}《${title}》${publishedAt || ''}`} title={title}
    onClick={event => onRead(article, event.currentTarget)}>
    <strong>{source}</strong>
    <ChevronRight size={15} aria-hidden="true" />
    <span>{title}</span>
    {publishedAt && <time>{publishedAt}</time>}
  </button>;
}

function PhotoReportSources({ entries, onRead }) {
  return [...entries.values()].map(entry => <ReportSource key={entry.article.id} {...entry} onRead={onRead} />);
}

// The details panel is inside the viewer's focus trap. Only show exact
// photo matches, and only fetch on request when the article rail is folded.
export function PhotoPublications({ reports, index, list, enabled, checked, onCheck, onRead }) {
  const { entries, pending, incomplete } = React.useMemo(() => publicationsForPhoto(reports, index), [reports, index]);
  if (!enabled) return <button className="viewer-publications__check" type="button"
    onClick={onCheck}>查找刊用报道</button>;
  if (!checked && !entries.size) return null;
  if (!entries.size) {
    if (!list.articles || incomplete) {
      return <span role="status">{list.failed ? '刊用线索暂不可用' :
        !list.articles || pending ? '正在比对刊用照片…' : '部分报道尚未完成比对'}</span>;
    }
    return <span role="status">暂未找到使用这张照片的报道</span>;
  }
  return <section className="article-usage viewer-publications" aria-label="这张照片的刊用线索">
    <h3>刊用线索 <span>{entries.size} 篇{incomplete ? '（部分）' : ''}</span></h3>
    <PhotoReportSources entries={entries} onRead={onRead} />
  </section>;
}
