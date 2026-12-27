import React from 'react';
import { ChevronDown, Clapperboard, FileText } from 'lucide-react';
import { GlassDropdownMenu, GlassDropdownMenuContent, GlassDropdownMenuTrigger } from './components/liquid-glass/glass-dropdown-menu';
import {
  GlassMenuGroup,
  GlassMenuItem,
  GlassMenuLabel,
  GlassMenuRadioGroup,
  GlassMenuRadioItem,
  GlassMenuSeparator,
} from './components/liquid-glass/glass-menu';
import './MediaStudioNav.css';
import { setMediaStudioStationSlot } from './mediaStudioStationSlot';
import { getNavigation, navigate } from './utils/navigation';

const PRELOAD_DELAY = 180;

export default function MediaStudioNav({ platforms, active, monitorPath, onSelect, onPreload }) {
  const menuLabelId = React.useId();
  const ActiveIcon = active.editor === 'video' ? Clapperboard : FileText;
  const intent = React.useRef(null);
  const cancelPreload = React.useCallback(platform => {
    if (!intent.current || (platform && intent.current.platform !== platform)) return;
    clearTimeout(intent.current.timer);
    intent.current = null;
  }, []);
  React.useEffect(() => cancelPreload, [active.key, onPreload, cancelPreload]);

  const schedulePreload = platform => {
    cancelPreload();
    if (!onPreload || platform.editor === 'writer' || platform.editor === active.editor || navigator.connection?.saveData) return;
    const route = getNavigation().getSnapshot();
    const timer = setTimeout(() => {
      intent.current = null;
      if (route === getNavigation().getSnapshot()) onPreload(platform);
    }, PRELOAD_DELAY);
    intent.current = { platform, timer };
  };

  const option = (platform) => {
    const Icon = platform.editor === 'video' ? Clapperboard : FileText;
    return (
      <GlassMenuRadioItem key={platform.key} label={platform.label} value={platform.key} closeOnSelect
        onPointerEnter={event => { if (event.pointerType !== 'touch') schedulePreload(platform); }}
        onPointerLeave={() => cancelPreload(platform)} onPointerCancel={() => cancelPreload(platform)}
        onFocus={() => schedulePreload(platform)} onBlur={() => cancelPreload(platform)}
        render={({ onClick, ...props }) => (
          <a {...props} href={platform.path} aria-current={platform.key === active.key ? 'page' : undefined}
            onClick={event => {
              cancelPreload();
              if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              onClick?.(event);
              event.preventDefault();
              // The shell preloads on selection, so notify it only after draft guards accept the route.
              const fromMonitor = platform.editor === 'wechat' && new URLSearchParams(location.search).get('view') === 'monitor';
              if ((platform.key !== active.key || fromMonitor) && navigate(platform.path)) onSelect(platform);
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
      <GlassDropdownMenu over="edge" from="anchor" tempo="quick" onOpenChange={open => { if (!open) cancelPreload(); }}>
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
              {monitorPath && <GlassMenuItem label="推文观察" onSelect={() => { navigate(monitorPath); }}>
                <FileText aria-hidden="true" />推文观察
              </GlassMenuItem>}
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
