import React from 'react';
import { GlassTabs } from '../components/liquid-glass/glass-tabs';
import { GlassLayer, followGlass } from '../components/liquid-glass/glass-layer';
import { IconSliders } from './icons';
import { Check, ChevronDown, Layers, Menu, X } from 'lucide-react';
import { GlassPopover, GlassPopoverTrigger, GlassPopoverContent, GlassPopoverTitle, GlassPopoverClose } from '../components/liquid-glass/glass-popover';
import { DEFAULT_GLASS_BLUR, GLASS_APPEARANCE_KEY, GLASS_APPEARANCE_EVENT, GLASS_BLUR_LEVELS, readGlassAppearance, normalizeGlassAppearance,
  applyGlassAppearance, saveGlassAppearance } from './glassAppearance';

export function HeaderNavigationMenu({ open, onOpenChange, children }) {
  return <GlassPopover from="anchor" open={open} onOpenChange={onOpenChange} modal={false}>
    <GlassPopoverTrigger className="mamage-header-nav-trigger" aria-label="打开导航">
      <Menu aria-hidden="true" />
    </GlassPopoverTrigger>
    <GlassPopoverContent id="mamage-mobile-nav" className="mamage-header-nav-popover"
      align="start" over="edge" side="bottom" finalFocus="trigger">
      <div className="mamage-header-nav-popover-heading">
        <GlassPopoverTitle>导航</GlassPopoverTitle>
        <GlassPopoverClose variant="icon" aria-label="关闭导航"><X aria-hidden="true" /></GlassPopoverClose>
      </div>
      <div className="mamage-mobile-nav-list">{children}</div>
    </GlassPopoverContent>
  </GlassPopover>;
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
      const expandedSwitch = event.target instanceof Element && event.target.closest('.mamage-workspace-control[data-expanded="true"]');
      if (expandedSwitch && root.current?.contains(expandedSwitch)) return;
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

export function GlassAccountMenu({ label, triggerContent, compactContent, open: controlledOpen, onOpenChange, children }) {
  const compact = compactContent != null;
  const { root, trigger, open, setOpen, id } = useGlassDisclosure(controlledOpen, onOpenChange, compact);
  const [headHeight, setHeadHeight] = React.useState(46);
  React.useLayoutEffect(() => {
    // Reserve only the trigger's height; unfolding must not push the page down.
    const measure = () => setHeadHeight(trigger.current?.offsetHeight || 46);
    const observer = new ResizeObserver(measure);
    observer.observe(trigger.current);
    measure();
    return () => observer.disconnect();
  }, []);
  React.useLayoutEffect(() => { if (root.current) followGlass(root.current); }, [open, compact, root]);
  const panel = <div className="glass-unfold-body" id={id} aria-hidden={!open} inert={!open}>
    <div><div className={`mamage-user-menu-panel${compact ? ' mamage-header-glass' : ''}`} data-glass-host={compact && open ? '' : undefined} onClick={event => {
      if (event.target.closest('[data-account-action]')) setOpen(false);
    }}>
      {compact && open ? <GlassLayer swell={false} tint={.9} /> : null}
      {compact && <div className="mamage-account-summary">
        <div>{triggerContent}</div>
        <button type="button" aria-label="关闭账户面板" onClick={() => {
          setOpen(false);
          trigger.current?.focus({ preventScroll: true });
        }}><X aria-hidden="true" /></button>
      </div>}
      {children}
    </div></div>
  </div>;
  return <div className="mamage-user-menu" data-open={open} data-compact={compact} ref={root} style={{ '--account-head-height': `${headHeight}px` }}>
    <div className="mamage-account-surface mamage-header-glass" data-glass-host="">
      <GlassLayer swell={false} tint={open && !compact ? .9 : .6} />
      <button type="button" className="mamage-user-chip" ref={trigger} aria-label={label}
        aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>{compact ? compactContent : triggerContent}</button>
      {!compact ? panel : null}
    </div>
    {compact ? panel : null}
  </div>;
}

export function AccountWorkspacePicker({ value, options, onChange, disabled, menuOpen }) {
  const [expanded, setExpanded] = React.useState(false);
  const trigger = React.useRef(null);
  const listId = React.useId();
  const current = options.find(option => String(option.value) === String(value));
  React.useEffect(() => { if (!menuOpen) setExpanded(false); }, [menuOpen]);

  const close = () => {
    setExpanded(false);
    trigger.current?.focus({ preventScroll: true });
  };

  return <div className="mamage-workspace-control" data-expanded={expanded} onKeyDown={event => {
    if (!expanded || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }}>
    <button ref={trigger} type="button" data-workspace-row aria-label="切换工作空间" aria-describedby={`${listId}-current`}
      aria-expanded={expanded} aria-controls={listId} disabled={disabled} onClick={() => setExpanded(open => !open)}>
      <Layers aria-hidden="true" />
      <span className="mamage-workspace-value">
        <small>当前工作空间</small>
        <span id={`${listId}-current`} title={current?.label}>{current?.label || '历史相册'}</span>
      </span>
      <ChevronDown className="mamage-workspace-chevron" aria-hidden="true" />
    </button>
    <ul className="mamage-workspace-options" id={listId} aria-label="可切换的工作空间" hidden={!expanded}>
      {options.map(option => <li key={option.value}>
        <button type="button" data-workspace-row aria-current={option === current || undefined} disabled={disabled}
          onClick={() => option === current ? close() : onChange(option.value)}>
          <span>{option.label}</span>
          {option === current && <Check aria-hidden="true" />}
        </button>
      </li>)}
    </ul>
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
    <GlassPopover from="anchor" tempo="quick" modal={false} open={open} onOpenChange={onOpenChange}
      surfaceBlurScale={appearance.blur / DEFAULT_GLASS_BLUR}>
      <GlassPopoverTrigger className="glass-settings-trigger" title="显示设置" aria-label="显示设置">
        <IconSliders aria-hidden="true" />
      </GlassPopoverTrigger>
      <GlassPopoverContent className="mamage-header-settings-popover" over="edge" align="end"
        initialFocus="none" finalFocus="trigger">
        <div className="mamage-header-settings-heading">
          <GlassPopoverTitle>显示设置</GlassPopoverTitle>
          <GlassPopoverClose variant="icon" aria-label="关闭显示设置">
            <X aria-hidden="true" />
          </GlassPopoverClose>
        </div>
        <DisplaySettingsFields appearance={appearance} onChange={onChange} />
      </GlassPopoverContent>
    </GlassPopover>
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
