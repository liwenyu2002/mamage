import React from 'react';
import { ArrowUpRight, BookOpen } from 'lucide-react';
import { Button } from './ui';
import { publicArticleUrl } from './utils/activityIntelImport';
import './NewsFactReview.css';

const LABELS = { name: '人名', date: '日期', location: '地点', number: '数字' };

function Source({ source }) {
  const link = publicArticleUrl(source.url || '');
  const title = [source.channel, source.title].filter(Boolean).join(' · ');
  return <span className="news-review-source">
    {link ? <a href={link} target="_blank" rel="noopener noreferrer">{title} <ArrowUpRight size={13} /></a> : title}
    {source.summaryOnly ? ' · 仅摘要' : source.partial ? ' · 节选' : ''}
    {source.stale && ' · 原文已更新'}
  </span>;
}

function ActivitySources({ activity }) {
  if (!activity) return null;
  if (activity.status === 'ambiguous') return <p>材料涉及多个场次，未合并核对。可在「取用活动资料」中选择本场报道。</p>;
  if (activity.status === 'source_changed') return <p>引用报道已更新或无法取用，请移除旧摘录后重新选取报道。</p>;
  if (!activity.sources?.length) return <p>关联报道暂不可用，本次只检查了稿件和写作材料。</p>;
  return <details>
    <summary><BookOpen size={14} aria-hidden="true" />
      {activity.mode === 'photos' ? '按选图对照' : '按材料对照'} {activity.sources.length} 篇报道
      {activity.incomplete && ' · 部分可用'}
    </summary>
    {activity.sources.map(source => <Source source={source} key={source.assetId} />)}
  </details>;
}

export default function NewsFactReview({ check, collapsed, onCollapse, onLocate }) {
  if (!check) return null;
  const { activity, issues = [], forbiddenHits = check.hits || [] } = check;
  const count = issues.length + forbiddenHits.length;
  if (!count && !activity) return null;
  if (count && collapsed) return <Button size="small" theme="borderless" onClick={() => onCollapse(false)}>展开待核对项</Button>;
  const locate = issue => onLocate && <Button size="small" theme="borderless" className="news-fact-locate"
    onClick={() => onLocate(issue)}>定位原文</Button>;
  return <section className="news-fact-review" aria-label="稿件核对" data-warnings={count > 0}>
    {count > 0 && <>
      <div className="news-fact-heading">
        <strong>{count} 项待核对</strong>
        <Button size="small" theme="borderless" onClick={() => onCollapse(true)}>收起</Button>
      </div>
      <ul>
        {issues.map((issue, index) => {
          const ref = issue.assetId && activity?.sources?.find(s => s.assetId === issue.assetId);
          return <li key={index}>
            <strong>{issue.target === 'title' && '标题 · '}{issue.message || `请核对${LABELS[issue.type] || issue.type}`}</strong>
            {ref ? <>
              <p><span>稿件</span>{issue.snippet || issue.found}</p>
              <p><span>依据</span>{issue.evidence || issue.expect}</p>
              <Source source={ref} />
            </> : <p>
              {issue.message ? issue.snippet || issue.found :
                `材料中为「${issue.expect}」${issue.found ? '，稿件中为「' + issue.found + '」' : '，请核实正文'}`}
            </p>}
            {locate(issue)}
          </li>;
        })}
        {forbiddenHits.map((hit, index) => <li key={`word-${index}`}>
          <strong>{hit.target === 'title' && '标题 · '}命中禁用词「{hit.word}」</strong><p>{hit.snippet}</p>
          {locate(hit)}
        </li>)}
      </ul>
    </>}
    <ActivitySources activity={activity} />
  </section>;
}
