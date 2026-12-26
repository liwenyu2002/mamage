import React from 'react';
import { ChevronDown, ExternalLink, Newspaper } from 'lucide-react';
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

function ArticleList({ projectId, photos, onPreview, onReview }) {
  const [{ articles, canReview }, setList] = React.useState({});
  const [matches, setMatches] = React.useState(null);
  const [failed, setFailed] = React.useState(false);
  const indexes = React.useMemo(() => new Map(photos.map((photo, i) => [getPhotoRecordId(photo), i])), [photos]);

  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const root = `/albums/${projectId}/`;
    async function load() {
      const { articles: items, canReview } = await activityRequest(root + 'articles', { signal });
      if (signal.aborted) return;
      const linked = items.filter(item => item.state == null || item.state === 'linked');
      setList({ articles: linked, canReview });
      if (!linked.length) return;
      const data = await activityRequest(root + 'article-photos', { signal });
      if (!signal.aborted) setMatches(new Map(data.matches.map(row => [row.id, row])));
    }
    load().catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [projectId]);

  if (!articles) return <p role="status">{failed ? '文章暂时无法加载' : '加载中…'}</p>;
  if (!articles.length) return <p className="album-articles__empty">
    <span role="status">暂无相关文章</span>
    {canReview === true && onReview && <Button size="small" aria-haspopup="dialog" onClick={onReview}>查找报道</Button>}
  </p>;
  return articles.map(article => {
    const result = matches?.get(article.id) || (failed || matches ? { state: 'error' } : null);
    const matched = (result?.photoIds || []).map(id => indexes.get(String(id))).filter(i => i != null);
    const link = publicArticleUrl(article.url);
    return <article key={article.id}>
      <h3>{link ? <a href={link} target="_blank" rel="noopener noreferrer">
        {article.title} <ExternalLink size={14} aria-hidden="true" />
      </a> : article.title}</h3>
      <p>{[article.sourceLabel || article.channel, article.publishedAt, article.sectionName].filter(Boolean).join(' · ')}
        <span role="status">{matchText(result, matched.length)}</span>
      </p>
      {matched.length > 0 && <div className="album-articles__photos">
        {matched.map((index, n) => <button type="button" key={index}
          aria-label={`预览《${article.title}》配图 ${n + 1}`} onClick={() => onPreview(index, matched)}>
          <img src={photos[index].thumbSrc} alt="" loading="lazy" decoding="async" />
        </button>)}
      </div>}
    </article>;
  });
}

export default function AlbumArticles({ reviewing, toggleRef, ...props }) {
  const [open, setOpen] = React.useState(false);
  const id = React.useId();
  // Keep the disclosure open, but reload confirmed articles when the panel closes.
  if (reviewing) return null;
  return <section className="album-articles" aria-label="相关文章">
    <Button ref={toggleRef} size="small" icon={<Newspaper size={16} />} aria-expanded={open} aria-controls={id}
      onClick={() => setOpen(value => !value)}>
      相关文章<ChevronDown size={14} aria-hidden="true" />
    </Button>
    <div id={id} hidden={!open}>{open && <ArticleList {...props} />}</div>
  </section>;
}
