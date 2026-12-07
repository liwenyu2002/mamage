import React from 'react';
import { MenuContextTrigger } from '@ui-sdk/react/menu';
import { GlassDropdownMenu, GlassDropdownMenuContent, GlassDropdownMenuItem, GlassDropdownMenuTrigger } from '../components/liquid-glass/glass-dropdown-menu';
import { GlassMenuCheckboxItem } from '../components/liquid-glass/glass-menu';
import { IconMoreStroked } from '../ui/icons';

export default function CardActionMenu({ name, subject, triggerClass, triggerLabel, menuLabel, contextTrigger,
  open, setOpen, beforeOpen, disabled, actions }) {
  const labelId = React.useId();
  const triggerRef = React.useRef(null);
  const [localOpen, setLocalOpen] = React.useState(false);
  const menuOpen = open ?? localOpen;
  const updateOpen = setOpen ?? setLocalOpen;

  React.useEffect(() => {
    if (!menuOpen || !triggerRef.current) return;
    const offsets = new Map();
    for (let node = triggerRef.current.parentElement; node; node = node.parentElement) {
      offsets.set(node, [node.scrollLeft, node.scrollTop]);
    }
    const dismissOnScroll = event => {
      const node = event.target === document ? document.scrollingElement : event.target;
      const initial = offsets.get(node);
      if (initial && (node.scrollLeft !== initial[0] || node.scrollTop !== initial[1])) updateOpen(false);
    };
    window.addEventListener('scroll', dismissOnScroll, true);
    return () => window.removeEventListener('scroll', dismissOnScroll, true);
  }, [menuOpen, updateOpen]);
  const rows = actions.filter(Boolean);
  if (!rows.length) return contextTrigger ?? null;

  return <GlassDropdownMenu open={menuOpen} onOpenChange={next => {
    if (next) beforeOpen?.();
    updateOpen(next);
  }} over="edge" from="anchor" tempo="quick" modal={false}>
    {contextTrigger && <MenuContextTrigger render={contextTrigger} disabled={disabled} />}
    <GlassDropdownMenuTrigger ref={triggerRef} className={triggerClass} disabled={disabled} title="更多操作"
      aria-label={triggerLabel || `更多操作 ${name}`}><IconMoreStroked /></GlassDropdownMenuTrigger>
    <GlassDropdownMenuContent align="end" className="mamage-scrollable-glass-menu gallery-action-menu" aria-labelledby={labelId}>
      <span id={labelId} className="sr-only">{menuLabel || `${subject}操作 ${name}`}</span>
      {rows.map(({ label, ariaLabel, Icon, checked, className, disabled: itemDisabled, destructive, select }) => {
        const body = <>{Icon && <Icon />}<span>{label}</span></>;
        return checked == null
          ? <GlassDropdownMenuItem key={label} aria-label={ariaLabel} className={className} disabled={itemDisabled}
              destructive={destructive} onSelect={() => { void select(); }}>{body}</GlassDropdownMenuItem>
          : <GlassMenuCheckboxItem key={ariaLabel || label} value={ariaLabel || label} aria-label={ariaLabel}
              disabled={itemDisabled} checked={checked} closeOnSelect onCheckedChange={() => { void select(); }}>{body}</GlassMenuCheckboxItem>;
      })}
    </GlassDropdownMenuContent>
  </GlassDropdownMenu>;
}
