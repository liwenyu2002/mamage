import React from 'react';
import { ArrowUpRight, ChevronDown } from 'lucide-react';
import { Button, Toast } from './ui';

function originalUrl(url) {
  try {
    const link = new URL(url);
    if (!link.username && !link.password && ['https:', 'http:'].includes(link.protocol)) return link.href;
  } catch { /* An optional original link may be absent in an imported draft. */ }
}

export default function PublicationClips({ items, material, styleText, disabled, onRemove }) {
  return <section className="news-published-clips" aria-label="已发稿参考">
    {items.map((clip, index) => {
      const url = originalUrl(clip.url);
      const edited = !(clip.kind === 'style' ? styleText : material).includes(clip.text);
      return <details key={[index, clip.title, clip.platform, clip.kind].join(':')}>
        <summary>
          <span>{clip.kind === 'style' ? '只借写法' : '写作材料'} · {clip.platformName}</span>
          {clip.publishedOn && <time dateTime={clip.publishedOn}>发布于 {clip.publishedOn}</time>}
          <strong>{clip.title}</strong>
          <ChevronDown size={16} aria-hidden />
        </summary>
        {edited && <small>材料已有修改，以下为摘录时的原文。</small>}
        <div className="news-published-text" tabIndex={0}>{clip.text}</div>
        <div className="news-published-tools">
          {url && <a href={url} target="_blank" rel="noopener noreferrer">查看原文 <ArrowUpRight size={14} /></a>}
          <Button size="small" theme="borderless" disabled={disabled} onClick={() => {
            const error = onRemove(clip);
            if (error) Toast.warning(error);
          }}>移除参考</Button>
        </div>
      </details>;
    })}
  </section>;
}
