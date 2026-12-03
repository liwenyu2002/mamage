import React from 'react';

export function movePopupFocus(event) {
  const { key, currentTarget: popup } = event;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
  const items = [...popup.querySelectorAll('[role^="menuitem"], [role="option"]')]
    .filter(item => !item.matches(':disabled') && !item.closest('[hidden]') && item.closest('[role="menu"], [role="listbox"]') === popup);
  if (!items.length) return;
  event.preventDefault();
  event.stopPropagation();
  const index = items.indexOf(document.activeElement);
  const first = key === 'Home' || (key === 'ArrowDown' && index < 0);
  const last = key === 'End' || (key === 'ArrowUp' && index < 0);
  const next = first ? 0 : last ? items.length - 1 : (index + (key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
  const item = items[next];
  item.focus({ preventScroll: true });
  if (popup.scrollHeight > popup.clientHeight) {
    const bounds = popup.getBoundingClientRect(), row = item.getBoundingClientRect();
    const scale = bounds.height / popup.offsetHeight || 1;
    if (row.top < bounds.top) popup.scrollTop += (row.top - bounds.top) / scale;
    else if (row.bottom > bounds.bottom) popup.scrollTop += (row.bottom - bounds.bottom) / scale;
  }
}

export default React.forwardRef(function PopupMenu({ onEscape, onTab, ...props }, ref) {
  const keyDown = event => {
    if (event.key === 'Escape' && onEscape) {
      event.preventDefault();
      event.stopPropagation();
      onEscape();
    } else if (event.key === 'Tab') onTab?.();
    else movePopupFocus(event);
  };
  return <div {...props} ref={ref} role="menu" onKeyDown={keyDown} />;
});
