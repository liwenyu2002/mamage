import React from 'react';
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { getOriginalFilename } from './utils/photoMedia';

const PAGE = 10;

function reportSource(article) {
  const host = article.link && new URL(article.link).hostname;
  const media = article.sourceLabel || article.channel;
  return [media, host !== media && host].filter(Boolean).join(' · ') || '来源未注明';
}

export function photoUsage(reports) {
  const byPhoto = new Map();
  let pending = false, partial = false, unavailable = false;
  for (const { article, result } of reports) {
    if (result.state === 'pending') pending = true;
    if (result.state === 'partial' || result.missingPhotos) partial = true;
    if (result.state === 'unavailable' || result.state === 'error') unavailable = true;
    // Several events can cite a single publication. Keep distinct pinned
    // editions at the same address, even when their titles still match.
    const key = article.link ? JSON.stringify([article.link, article.edition, article.title, article.publishedAt]) : article.id;
    const source = reportSource(article);
    for (const index of result.matched) {
      if (!byPhoto.has(index)) byPhoto.set(index, new Map());
      const sources = byPhoto.get(index);
      if (!sources.has(key)) sources.set(key, { article, source });
    }
  }
  const sequence = [...byPhoto.keys()];
  const incomplete = pending || partial || unavailable;
  let status = '未匹配到同图';
  if (sequence.length) status = `匹配 ${sequence.length} 张${incomplete ? '（部分）' : ''}`;
  else if (pending) status = '待比对';
  else if (partial) status = '比对不完整';
  else if (unavailable) status = '比对暂不可用';
  return { byPhoto, sequence, status, incomplete };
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
export function PhotoPublications({ usage, index, list, enabled, checked, onCheck, onRead }) {
  const entries = usage.byPhoto.get(index);
  if (!enabled) return <button className="viewer-publications__check" type="button"
    onClick={onCheck}>查找刊用报道</button>;
  if (!checked && !entries) return null;
  if (!entries) {
    if (!list.articles || usage.incomplete) {
      return <span role="status">{list.failed ? '刊用线索暂不可用' :
        !list.articles || usage.status === '待比对' ? '正在比对刊用照片…' : '部分报道尚未完成比对'}</span>;
    }
    return <span role="status">暂未找到使用这张照片的报道</span>;
  }
  return <section className="article-usage viewer-publications" aria-label="这张照片的刊用线索">
    <h3>刊用线索 <span>{entries.size} 篇{usage.incomplete ? '（部分）' : ''}</span></h3>
    <PhotoReportSources entries={entries} onRead={onRead} />
  </section>;
}

// Collapse consecutive photos only if the exact set of editions is identical.
// Traversal stays in the same order as the viewer, including after filtering.
function publicationGroups(page, byPhoto) {
  const groups = [];
  for (const index of page) {
    const entries = byPhoto.get(index);
    const key = JSON.stringify(Array.from(entries.keys()));
    const previous = groups.at(-1);
    if (previous?.key === key) previous.photos.push(index);
    else groups.push({ key, entries, photos: [index] });
  }
  return groups;
}

function UsageList({ byPhoto, sequence, photos, onPreview, onRead }) {
  const [offset, setOffset] = React.useState(0);
  const [query, setQuery] = React.useState('');
  const many = sequence.length > PAGE;
  const filtered = React.useMemo(() => {
    const term = query.toLowerCase().trim();
    if (!many || !term) return sequence;
    const includes = value => value?.toLowerCase().includes(term);
    return sequence.filter(index => includes(getOriginalFilename(photos[index])) ||
      [...byPhoto.get(index).values()].some(({ article, source }) => includes(article.title) || includes(source)));
  }, [byPhoto, sequence, photos, many, query]);
  const start = offset < filtered.length ? offset : 0;
  const end = Math.min(start + PAGE, filtered.length);
  const groups = publicationGroups(filtered.slice(start, end), byPhoto);
  const filename = index => getOriginalFilename(photos[index]) || `照片 ${index + 1}`;
  return <>
    {many && <div className="article-usage__filter">
      <input type="search" aria-label="筛选刊用线索" placeholder="文件名、报道或来源" value={query}
        onChange={event => { setQuery(event.target.value); setOffset(0); }} />
      <div>
        <button type="button" aria-label="上一页刊用照片" disabled={!start}
          onClick={() => setOffset(start - PAGE)}><ChevronLeft size={16} /></button>
        <span role="status">{filtered.length ? `${start + 1}–${end} / ${filtered.length}` : '未找到匹配照片'}</span>
        <button type="button" aria-label="下一页刊用照片" disabled={end === filtered.length}
          onClick={() => setOffset(end)}><ChevronRight size={16} /></button>
      </div>
    </div>}
    {groups.map(({ entries, photos: indexes }) => {
      const grouped = indexes.length > 1;
      const sources = <div><PhotoReportSources entries={entries} onRead={onRead} /></div>;
      return <div key={indexes[0]} className="article-usage__photo" data-grouped={grouped}
        role="group" aria-label={grouped ? `同一组报道的 ${indexes.length} 张照片` : filename(indexes[0])}>
        {grouped && sources}
        <div className="article-usage__previews">
          {indexes.map(index => <button type="button" className="article-usage__preview" key={index}
            aria-label={`预览本册照片：${filename(index)}`} aria-haspopup="dialog" title={filename(index)}
            onClick={() => onPreview(index, filtered)}>
            <img src={photos[index].thumbSrc} alt="" loading="lazy" decoding="async" />
            <span>{filename(index)}</span>
          </button>)}
        </div>
        {!grouped && sources}
      </div>;
    })}
  </>;
}

export default function AlbumArticleUsage({ usage, photos, onPreview, onRead }) {
  const [expanded, setExpanded] = React.useState(false);
  const id = React.useId();
  const { byPhoto, sequence, status } = usage;
  return <div className="article-usage">
    <button type="button" className="article-usage__toggle" aria-expanded={expanded} aria-controls={id}
      onClick={() => setExpanded(!expanded)}>
      照片刊用线索
      <span role="status">{status}</span>
      <ChevronDown size={14} aria-hidden="true" />
    </button>
    <div id={id} hidden={!expanded}>
      {expanded && <>
        <p>仅统计已确认报道与本册的同图匹配，同一张照片只计一次。匹配不代表已获授权。
          {sequence.length > 0 && '点击报道查看依据。'}</p>
        <UsageList byPhoto={byPhoto} sequence={sequence} photos={photos} onPreview={onPreview} onRead={onRead} />
      </>}
    </div>
  </div>;
}
