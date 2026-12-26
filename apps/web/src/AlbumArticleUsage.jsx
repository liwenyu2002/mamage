import React from 'react';
import { ChevronDown } from 'lucide-react';
import { getOriginalFilename } from './utils/photoMedia';

function photoUsage(reports) {
  const byPhoto = new Map();
  let pending = false, partial = false, unavailable = false;
  for (const { article, result } of reports) {
    if (result.state === 'pending') pending = true;
    if (result.state === 'partial' || result.missingPhotos) partial = true;
    if (result.state === 'unavailable' || result.state === 'error') unavailable = true;
    for (const index of result.matched) {
      if (!byPhoto.has(index)) byPhoto.set(index, new Map());
      // One story can be linked through several events in the same album.
      const sources = byPhoto.get(index);
      const key = article.link || article.id;
      if (!sources.has(key)) sources.set(key, article);
    }
  }
  const sequence = [...byPhoto.keys()];
  const incomplete = pending || partial || unavailable;
  let status = '未匹配到同图';
  if (sequence.length) status = `匹配 ${sequence.length} 张${incomplete ? '（部分）' : ''}`;
  else if (pending) status = '待比对';
  else if (partial) status = '比对不完整';
  else if (unavailable) status = '比对暂不可用';
  return { byPhoto, sequence, status };
}

function ReportSource({ article, onRead }) {
  const { title, sourceLabel, channel, publishedAt, link } = article;
  const host = link && new URL(link).hostname;
  const media = sourceLabel || channel;
  const source = [media, host !== media && host].filter(Boolean).join(' · ') || '来源未注明';
  return <button type="button" className="article-usage__report" aria-haspopup="dialog"
    aria-label={`查看匹配依据：${source}《${title}》${publishedAt || ''}`} title={title}
    onClick={event => onRead(article, event.currentTarget)}>
    <strong>{source}</strong>
    <span>{title}</span>
    {publishedAt && <time>{publishedAt}</time>}
  </button>;
}

export default function AlbumArticleUsage({ reports, photos, onPreview, onRead }) {
  const [expanded, setExpanded] = React.useState(false);
  const id = React.useId();
  const { byPhoto, sequence, status } = React.useMemo(() => photoUsage(reports), [reports]);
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
        {sequence.map((index, n) => {
          const photo = photos[index];
          const name = getOriginalFilename(photo) || `照片 ${n + 1}`;
          return <div key={index} className="article-usage__photo" role="group" aria-label={name}>
            <button type="button" className="article-usage__preview" aria-label={`预览本册照片：${name}`}
              aria-haspopup="dialog" title={name} onClick={() => onPreview(index, sequence)}>
              <img src={photo.thumbSrc} alt="" loading="lazy" decoding="async" />
              <span>{name}</span>
            </button>
            <div>
              {[...byPhoto.get(index).values()].map(article =>
                <ReportSource key={article.id} article={article} onRead={onRead} />)}
            </div>
          </div>;
        })}
      </>}
    </div>
  </div>;
}
