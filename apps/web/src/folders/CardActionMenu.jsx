import React from 'react';
import { createPortal } from 'react-dom';
import PopupMenu from '../ui/PopupMenu';
import { IconMoreStroked } from '../ui/icons';

export function positionCardMenu(menu, anchor, point) {
  const scale = Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
  menu.style.maxHeight = '';
  const height = menu.offsetHeight * scale;
  const width = menu.offsetWidth * scale;
  const below = point?.y ?? anchor.bottom + 6;
  const above = point?.y ?? anchor.top - 6;
  const top = Math.max(8, below + height <= innerHeight - 8 ? below : above - height);
  const left = Math.max(8, Math.min(point?.x ?? anchor.right - width, innerWidth - 8 - width));
  Object.assign(menu.style, { left: `${left / scale}px`, top: `${top / scale}px`,
    maxHeight: `${(innerHeight - top - 8) / scale}px` });
}

export default function CardActionMenu({ name, subject, triggerClass, open, setOpen, beforeOpen, disabled, actions }) {
  const trigger = React.useRef(null);
  const popup = React.useRef(null);
  const focusLast = React.useRef(false);
  const id = React.useId();
  const rows = actions.filter(Boolean);

  React.useLayoutEffect(() => {
    if (!open || !popup.current || !trigger.current) return;
    const button = trigger.current;
    const menu = popup.current;
    positionCardMenu(menu, button.getBoundingClientRect());
    const items = menu.querySelectorAll('button:enabled');
    items[focusLast.current ? items.length - 1 : 0]?.focus({ preventScroll: true });
    if (focusLast.current) menu.scrollTop = menu.scrollHeight;

    // Ignore scroll events already queued at open, and scrolling inside the menu itself.
    const ancestors = new Map();
    for (let node = button.parentElement; node; node = node.parentElement) {
      ancestors.set(node, [node.scrollLeft, node.scrollTop]);
    }
    const scroll = event => {
      const node = event.target === document ? document.scrollingElement : event.target;
      const initial = ancestors.get(node);
      if (initial && (node.scrollLeft !== initial[0] || node.scrollTop !== initial[1])) setOpen(false);
    };
    const outside = event => {
      if (!button.contains(event.target) && !menu.contains(event.target)) setOpen(false);
    };
    const dismiss = () => setOpen(false);
    document.addEventListener('pointerdown', outside);
    window.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [open, setOpen, rows.length]);

  function show(last = false) {
    beforeOpen?.();
    focusLast.current = last;
    setOpen(true);
  }
  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  if (!rows.length) return null;
  return <>
    <button ref={trigger} type="button" disabled={disabled} className={triggerClass} title="更多操作"
      aria-label={'更多操作 ' + name} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => open ? close() : show()} onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        show(event.key === 'ArrowUp');
      }}><IconMoreStroked /></button>
    {open && createPortal(<PopupMenu ref={popup} id={id} className="acp-collection-actions acp-collection-popup"
      aria-label={subject + '操作 ' + name} onEscape={close} onTab={close}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== trigger.current) setOpen(false); }}>
      {rows.map(({ label, ariaLabel, Icon, checked, className, select }) => <button type="button" key={label}
        role={checked == null ? 'menuitem' : 'menuitemcheckbox'} aria-checked={checked} aria-label={ariaLabel}
        className={className} onClick={() => { close(); select(); }}><Icon /><span>{label}</span></button>)}
    </PopupMenu>, document.body)}
  </>;
}
