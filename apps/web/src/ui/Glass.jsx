import React from 'react';
import { GlassTabs } from '../components/liquid-glass/glass-tabs';
import { IconSliders } from './icons';
import { Check, ChevronDown, ChevronLeft, ChevronRight, Layers, Menu, X } from 'lucide-react';
import { GlassPopover, GlassPopoverTrigger, GlassPopoverContent, GlassPopoverTitle, GlassPopoverClose } from '../components/liquid-glass/glass-popover';
import { ControlGlass } from './controlGlass';
import { GLASS_APPEARANCE_KEY, GLASS_APPEARANCE_EVENT, GLASS_BLUR_LEVELS, readGlassAppearance, normalizeGlassAppearance,
  applyGlassAppearance, saveGlassAppearance } from './glassAppearance';

function HeaderPopover({ open, onOpenChange, children }) {
  // An outside press normally closes the popup on pointerdown. Keep the row
  // still until pointerup so the adjacent button receives the same click.
  const pendingPress = React.useRef(null);
  React.useEffect(() => () => {
    pendingPress.current?.abort();
    pendingPress.current = null;
  }, [open]);
  function changeOpen(next, { reason, event }) {
    if (reason === 'focus-out' && pendingPress.current) return;
    if (reason === 'outside-press' && event?.type === 'pointerdown' && event.target?.closest?.('.mamage-topbar button')) {
      pendingPress.current?.abort();
      const press = new AbortController();
      pendingPress.current = press;
      const release = () => {
        press.abort();
        pendingPress.current = null;
        onOpenChange(false);
      };
      for (const type of ['pointerup', 'pointercancel', 'blur']) {
        window.addEventListener(type, release, { signal: press.signal });
      }
      return;
    }
    onOpenChange(next);
  }
  return <GlassPopover opening="grow" tempo="quick" softwarePanelPixelRatio={0} surfaceBlurScale={1.7}
    open={open} onOpenChange={changeOpen} modal={false}>{children}</GlassPopover>;
}

export function HeaderNavigationMenu({ open, onOpenChange, children, brand = false }) {
  return <HeaderPopover open={open} onOpenChange={onOpenChange}>
    <GlassPopoverTrigger aria-label="打开导航"
      className={`mamage-header-nav-trigger mamage-header-glass${brand ? ' mamage-brand-button mamage-nav-home' : ''}`}>
      {brand ? <><span>MaMage</span><ChevronDown size={15} aria-hidden="true" /></> : <Menu aria-hidden="true" />}
    </GlassPopoverTrigger>
    <GlassPopoverContent id="mamage-mobile-nav" className="mamage-header-grow mamage-header-nav-popover mamage-scrollable-glass-menu"
      align="start" over="edge" side="bottom" finalFocus="trigger">
      <div className="mamage-header-nav-popover-heading">
        <GlassPopoverTitle>导航</GlassPopoverTitle>
        <GlassPopoverClose variant="icon" aria-label="关闭导航"><X aria-hidden="true" /></GlassPopoverClose>
      </div>
      <div className="mamage-mobile-nav-list">{children}</div>
    </GlassPopoverContent>
  </HeaderPopover>;
}

export function GlassReveal({ open, children, className = '' }) {
  return <div className={`glass-reveal ${className}`} data-open={Boolean(open)} aria-hidden={!open} inert={!open ? '' : undefined}>
    {children}
  </div>;
}

function useGlassDisclosure(controlledOpen, onOpenChange, compact) {
  const [localOpen, setLocalOpen] = React.useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = React.useCallback(value => {
    const next = typeof value === 'function' ? value(open) : value;
    setLocalOpen(next); onOpenChange?.(next);
  }, [open, onOpenChange]);
  React.useEffect(() => setLocalOpen(false), [compact]);
  const root = React.useRef(null);
  const trigger = React.useRef(null);
  const id = React.useId();
  React.useEffect(() => {
    if (!open) return undefined;
    const outside = event => { if (!root.current?.contains(event.target)) setOpen(false); };
    const escape = event => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation();
      setOpen(false); trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open, setOpen]);
  return { root, trigger, open, setOpen, id };
}

export function GlassAccountMenu({ label, triggerContent, compactContent, open, onOpenChange, workspace, children }) {
  const compact = compactContent != null;
  const [showWorkspaces, setShowWorkspaces] = React.useState(false);
  const switcher = React.useRef(null);
  const back = React.useRef(null);
  const current = workspace?.options.find(option => String(option.value) === String(workspace.value));
  const showWorkspaceList = showWorkspaces && workspace;
  const changeView = next => {
    setShowWorkspaces(next);
    requestAnimationFrame(() => (next ? back : switcher).current?.focus({ preventScroll: true }));
  };

  return <div className="mamage-user-menu" data-open={open} data-compact={compact}>
    <GlassPopover rendering="css" modal={false} open={open} onOpenChange={next => {
      if (next) setShowWorkspaces(false);
      onOpenChange?.(next);
    }}>
      <GlassPopoverTrigger asChild>
        <button type="button" className="mamage-user-chip mamage-header-glass" data-glass-host="" aria-label={label}>
          <ControlGlass material="clear" />
          <span>{compact ? compactContent : triggerContent}</span>
        </button>
      </GlassPopoverTrigger>
      <GlassPopoverContent className="mamage-header-nav-popover mamage-account-popover mamage-scrollable-glass-menu"
        align="end" over="edge" side="bottom" sideOffset={6} initialFocus="none" finalFocus="trigger">
        <div className="mamage-header-nav-popover-heading">
          <div className="mamage-account-heading-main">
            {showWorkspaceList && <button ref={back} type="button" className="mamage-account-back"
              aria-label="返回账户菜单" onClick={() => changeView(false)}><ChevronLeft aria-hidden="true" /></button>}
            <GlassPopoverTitle className={showWorkspaceList ? '' : 'mamage-account-summary'}>
              {showWorkspaceList ? '切换工作空间' : triggerContent}
            </GlassPopoverTitle>
          </div>
          <GlassPopoverClose variant="icon" aria-label="关闭账户面板"><X aria-hidden="true" /></GlassPopoverClose>
        </div>
        {showWorkspaceList ? <ul className="mamage-mobile-nav-list mamage-workspace-options" aria-label="可切换的工作空间">
          {workspace.options.map(option => <li key={option.value}>
            <button type="button" className={`mamage-mobile-nav-item${option === current ? ' is-active' : ''}`}
              aria-current={option === current || undefined} disabled={workspace.disabled} data-glass-pick=""
              onClick={() => option === current ? changeView(false) : workspace.onChange(option.value)}>
              <span>{option.label}</span>
              {option === current && <Check aria-hidden="true" />}
            </button>
          </li>)}
        </ul> : <div className="mamage-user-menu-panel" onClick={event => {
          if (event.target.closest('[data-account-action]')) onOpenChange?.(false);
        }}>
          {workspace && <button ref={switcher} type="button" data-workspace-row className="mamage-workspace-control"
            aria-label="切换工作空间" aria-describedby="mamage-account-current-workspace"
            disabled={workspace.disabled} onClick={() => changeView(true)}>
            <Layers aria-hidden="true" />
            <span className="mamage-workspace-value">
              <small>当前工作空间</small>
              <span id="mamage-account-current-workspace" title={current?.label}>{current?.label || '历史相册'}</span>
            </span>
            <ChevronRight aria-hidden="true" />
          </button>}
          {children}
        </div>}
      </GlassPopoverContent>
    </GlassPopover>
  </div>;
}

export function useViewerAppearance() {
  const [appearance, setAppearance] = React.useState(() => readGlassAppearance());
  React.useEffect(() => {
    const sync = event => {
      if (event.type === 'storage' && event.key !== GLASS_APPEARANCE_KEY && event.key !== null) return;
      const next = event.type === GLASS_APPEARANCE_EVENT ? normalizeGlassAppearance(event.detail) : readGlassAppearance();
      applyGlassAppearance(next);
      setAppearance(next);
    };
    window.addEventListener('storage', sync);
    window.addEventListener(GLASS_APPEARANCE_EVENT, sync);
    return () => { window.removeEventListener('storage', sync); window.removeEventListener(GLASS_APPEARANCE_EVENT, sync); };
  }, []);
  const update = patch => {
    setAppearance(saveGlassAppearance({ ...appearance, ...patch }));
  };
  return { appearance, update, surfaceProps: { 'data-glass-theme': appearance.dark ? 'dark' : 'light', style: { '--glass-blur': `${appearance.blur}px` } } };
}

const blurOptions = GLASS_BLUR_LEVELS.map(({ value, label }) => ({ value: String(value), label }));

function DisplaySettingsFields({ appearance, onChange, darkLabel = '深色外观' }) {
  return <div className="glass-settings-fields">
    <label>{darkLabel}<input type="checkbox" checked={appearance.dark}
      onChange={event => onChange({ dark: event.target.checked })} /></label>
    <div className="glass-settings-blur">
      <span>玻璃模糊</span>
      <GlassTabs aria-label="玻璃模糊" className="mamage-glass-blur-tabs" size="sm" options={blurOptions}
        value={String(appearance.blur)} onValueChange={blur => onChange({ blur: Number(blur) })} />
    </div>
  </div>;
}

export function HeaderDisplaySettings({ appearance, onChange, open, onOpenChange }) {
  return <div className="glass-settings-slot mamage-header-settings-slot">
    <HeaderPopover open={open} onOpenChange={onOpenChange}>
      <GlassPopoverTrigger className="glass-settings-trigger mamage-header-glass" title="显示设置" aria-label="显示设置">
        <IconSliders aria-hidden="true" />
      </GlassPopoverTrigger>
      <GlassPopoverContent className="mamage-header-grow mamage-header-settings-popover" over="edge" align="end"
        initialFocus="none" finalFocus="trigger">
        <div className="mamage-header-settings-heading">
          <GlassPopoverTitle>显示设置</GlassPopoverTitle>
          <GlassPopoverClose variant="icon" aria-label="关闭显示设置">
            <X aria-hidden="true" />
          </GlassPopoverClose>
        </div>
        <DisplaySettingsFields appearance={appearance} onChange={onChange} />
      </GlassPopoverContent>
    </HeaderPopover>
  </div>;
}

export function ViewerDisplaySettings({ appearance, onChange, darkLabel = '深色外观', compact = false, open: controlledOpen, onOpenChange }) {
  const { root, trigger, open, setOpen, id } = useGlassDisclosure(controlledOpen, onOpenChange, compact);
  const button = <button type="button" ref={trigger} className="glass-settings-trigger" data-glass={compact ? 'clear' : undefined}
    aria-label="显示设置" title="显示设置" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}><IconSliders /></button>;
  return <div className={`glass-settings-slot${open ? ' is-open' : ''}${compact ? ' is-compact' : ''}`} ref={root}>
    {compact ? button : null}
    <div className={`glass-settings${open ? ' is-open' : ''}`} data-glass={open ? 'readable' : 'clear'}>
      <div className="glass-settings-head">
        <strong aria-hidden={!open}>{open ? '显示设置' : ''}</strong>
        {!compact ? button : null}
      </div>
      <div className="glass-settings-body" id={id} aria-hidden={!open} inert={!open}>
        <div><DisplaySettingsFields appearance={appearance} onChange={onChange} darkLabel={darkLabel} /></div>
      </div>
    </div>
  </div>;
}
