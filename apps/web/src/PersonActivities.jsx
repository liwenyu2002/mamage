import React from 'react';
import { ArrowUpRight, ChevronDown, Images, Newspaper } from 'lucide-react';
import { Button } from './ui';
import PhotoAlbumLink from './PhotoAlbumLink';
import { activityRequest } from './activityAssetsApi';
import { publicArticleUrl } from './utils/activityIntelImport';
import { navigate } from './utils/navigation';
import { parseRecordId } from './utils/recordId';
import './PersonActivities.css';

function Activity({ event, onLeave }) {
  const heading = React.useId();
  return <article aria-labelledby={heading}>
    <header>
      <h3 id={heading}>{event.name}</h3>
      {event.date && <time dateTime={event.date}>{event.date}</time>}
      <span>档案关联照片 {event.photoCount} 张</span>
    </header>
    <div className="person-activities-albums">
      {event.albums.map(album => {
        const projectId = parseRecordId(album.projectId);
        const sectionId = album.needsReview ? null : parseRecordId(album.sectionId);
        return <PhotoAlbumLink key={`${projectId}:${sectionId}`} projectId={projectId}
          onNavigate={href => {
            const initialViews = sectionId ? { activitySection: { projectId, sectionId } } : {};
            if (navigate(href, { initialViews })) onLeave();
          }}>
          <Images size={15} aria-hidden="true" /> {album.title || '查看相册'}
          {sectionId && ` · ${album.sectionName || '查看环节'}`}
        </PhotoAlbumLink>;
      })}
    </div>
    {event.reports.map(report => {
      const url = publicArticleUrl(report.url || '');
      return <div key={report.id} className="person-activities-report">
        <span>{[report.channel, report.publishedAt].filter(Boolean).join(' · ') || '活动报道'}</span>
        {url ? <a href={url} target="_blank" rel="noopener noreferrer">
          {report.title || '查看原文'} <ArrowUpRight size={14} aria-hidden="true" />
        </a> : report.title}
      </div>;
    })}
    {!event.reports.length && <span>暂无关联报道</span>}
  </article>;
}

const PAGE_SIZE = 3;

function ActivityList({ personId, onLeave }) {
  const [result, setResult] = React.useState(null);
  const pending = React.useRef(null);
  const limit = React.useRef(PAGE_SIZE);

  const load = React.useCallback((nextLimit = limit.current) => {
    if (pending.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    limit.current = nextLimit;
    setResult(null);
    activityRequest(`/events?personId=${personId}`, { signal }).then(data => {
      if (!signal.aborted) setResult(Array.isArray(data?.events) ? { ...data, limit: nextLimit } : { error: true });
    }, error => {
      if (!signal.aborted) setResult({ error: true, denied: error.status === 403 });
    }).finally(() => {
      if (pending.current === controller) pending.current = null;
    });
  }, [personId]);

  React.useEffect(() => {
    const cancel = () => {
      pending.current?.abort();
      pending.current = null;
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') load();
      else {
        cancel();
        setResult(null);
      }
    };
    limit.current = PAGE_SIZE;
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      cancel();
    };
  }, [load]);

  if (!result) return <p role="status">正在读取相关活动…</p>;
  if (result.denied) return <p role="alert">暂无权限查看相关活动</p>;
  if (result.error) return <p role="alert">相关活动读取失败
    <Button size="small" theme="borderless" onClick={() => load()}>重试</Button>
  </p>;

  return <>
    {result.events.length ? <p>仅按档案关联照片列出活动，不能据此认定本人参与、发言或报道使用了这些照片。</p>
      : <p role="status">暂无相关活动和报道</p>}
    {result.events.slice(0, result.limit).map(event => <Activity key={event.id} event={event} onLeave={onLeave} />)}
    {result.limit < result.events.length && <Button theme="borderless" size="small"
      onClick={() => load(result.limit + PAGE_SIZE)}>显示更多活动</Button>}
    {result.truncated && <p role="status">仅显示部分相关活动</p>}
  </>;
}

export default function PersonActivities({ personId, onLeave }) {
  const [expanded, setExpanded] = React.useState(false);
  return <section className="person-activities" aria-label="相关活动和报道">
    <button className="person-activities-toggle" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <Newspaper size={16} aria-hidden="true" />相关活动和报道<ChevronDown size={16} aria-hidden="true" />
    </button>
    {expanded && <ActivityList personId={personId} onLeave={onLeave} />}
  </section>;
}
