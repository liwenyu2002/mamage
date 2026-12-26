import React from 'react';
import { ChevronDown, Clapperboard, FileText } from 'lucide-react';
import { GlassDropdownMenu, GlassDropdownMenuContent, GlassDropdownMenuTrigger } from './components/liquid-glass/glass-dropdown-menu';
import {
  GlassMenuGroup,
  GlassMenuLabel,
  GlassMenuRadioGroup,
  GlassMenuRadioItem,
  GlassMenuSeparator,
} from './components/liquid-glass/glass-menu';
import './MediaStudioNav.css';
import { setMediaStudioStationSlot } from './mediaStudioStationSlot';

export default function MediaStudioNav({ platforms, active, onSelect, onPreload }) {
  const menuLabelId = React.useId();
  const ActiveIcon = active.editor === 'video' ? Clapperboard : FileText;

  const option = (platform) => {
    const Icon = platform.editor === 'video' ? Clapperboard : FileText;
    return (
      <GlassMenuRadioItem key={platform.key} label={platform.label} value={platform.key} closeOnSelect
        onPointerEnter={() => onPreload?.(platform)} onFocus={() => onPreload?.(platform)}
        render={({ onClick, ...props }) => (
          <a {...props} href={platform.path} aria-current={platform.key === active.key ? 'page' : undefined}
            onClick={event => {
              if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              onClick?.(event);
              event.preventDefault();
              onSelect(platform);
            }} />
        )}>
        <Icon aria-hidden="true" />
        {platform.label}
      </GlassMenuRadioItem>
    );
  };

  return (
    <nav className="media-studio-nav" aria-label="媒体平台" data-glass-theme="dark">
      <div className="media-studio-nav-title">全媒体编辑台</div>
      <GlassDropdownMenu over="edge" from="anchor" tempo="quick">
        <GlassDropdownMenuTrigger className="media-studio-trigger" data-glass-fill=""
          aria-label={`切换编辑类型，当前${active.label}`}>
          <ActiveIcon aria-hidden="true" />
          {active.label}
          <ChevronDown aria-hidden="true" />
        </GlassDropdownMenuTrigger>
        <GlassDropdownMenuContent align="start" className="media-studio-menu mamage-scrollable-glass-menu" aria-labelledby={menuLabelId}>
          <span id={menuLabelId} hidden>切换编辑类型</span>
          <GlassMenuRadioGroup name="media-platform" value={active.key}>
            <GlassMenuGroup>
              <GlassMenuLabel>文本内容</GlassMenuLabel>
              {platforms.filter(platform => platform.editor !== 'video').map(option)}
            </GlassMenuGroup>
            <GlassMenuSeparator />
            <GlassMenuGroup aria-label="视频">
              {platforms.filter(platform => platform.editor === 'video').map(option)}
            </GlassMenuGroup>
          </GlassMenuRadioGroup>
        </GlassDropdownMenuContent>
      </GlassDropdownMenu>
      <div className="media-studio-station-slot" ref={setMediaStudioStationSlot} />
    </nav>
  );
}
