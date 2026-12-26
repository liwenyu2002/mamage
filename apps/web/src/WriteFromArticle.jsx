import React from 'react';
import { ChevronDown } from 'lucide-react';
import { Button } from './ui';
import { MEDIA_STUDIO_PLATFORMS } from './utils/mediaPlatforms';
import { GlassDropdownMenu, GlassDropdownMenuContent, GlassDropdownMenuItem, GlassDropdownMenuTrigger } from './components/liquid-glass/glass-dropdown-menu';
import './WriteFromArticle.css';

export default function WriteFromArticle({ article, onWrite }) {
  if (!onWrite || !article?.eventId) return null;
  return <div className="article-writer" role="group" aria-label="使用这篇报道">
    <Button size="small" theme="borderless" onDemand title="作为新闻稿材料"
      onClick={() => onWrite(article)}>用于写稿</Button>
    <GlassDropdownMenu over="edge" from="anchor" tempo="quick">
      <GlassDropdownMenuTrigger asChild>
        <button type="button" className="article-writer-target" aria-label="选择写稿平台">
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      </GlassDropdownMenuTrigger>
      <GlassDropdownMenuContent align="end" className="mamage-scrollable-glass-menu" aria-label="选择写稿平台">
        {MEDIA_STUDIO_PLATFORMS.map(channel => <GlassDropdownMenuItem key={channel.key} onSelect={() => onWrite(article, channel.key)}>
          {channel.editor === 'video' ? '视频发布文案' : channel.name}
        </GlassDropdownMenuItem>)}
      </GlassDropdownMenuContent>
    </GlassDropdownMenu>
  </div>;
}
