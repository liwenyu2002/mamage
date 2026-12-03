import { useCallback, useEffect, useRef } from 'react';

export const orderKey = item => String(typeof item === 'object' ? item.id : item);

export function reorderItems(items, sourceId, targetId, position) {
  const from = items.findIndex(item => orderKey(item) === sourceId);
  if (from < 0 || sourceId === targetId || !items.some(item => orderKey(item) === targetId)) return items;
  const next = items.slice();
  const [item] = next.splice(from, 1);
  const to = next.findIndex(entry => orderKey(entry) === targetId) + (position === 'after' ? 1 : 0);
  if (from === to) return items;
  next.splice(to, 0, item);
  return next;
}

export function replaceOrderedItems(items, next) {
  const rank = new Map(next.map((item, i) => [orderKey(item), i]));
  const ordered = items.filter(item => rank.has(orderKey(item)))
    .sort((a, b) => rank.get(orderKey(a)) - rank.get(orderKey(b)));
  let index = 0;
  return items.map(item => rank.has(orderKey(item)) ? ordered[index++] : item);
}

export default function useAlbumSortLayout() {
  const active = useRef(null);
  const frame = useRef(null);
  const restoring = useRef(new Set());

  const finishLayout = useCallback(() => {
    const layout = active.current;
    if (!layout) return;
    active.current = null;
    layout.animations.forEach(animation => animation.cancel());
    layout.ghost.remove();
    for (const { node } of layout.slots) {
      node.style.transform = 'none';
      restoring.current.add(node);
    }
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      const busy = new Set(active.current?.slots.map(slot => slot.node));
      layout.slots[0]?.node.getBoundingClientRect();
      for (const node of restoring.current) {
        if (busy.has(node)) continue;
        node.style.removeProperty('transform');
        node.style.removeProperty('transition');
      }
      restoring.current.clear();
    });
  }, []);
  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    active.current?.animations.forEach(animation => animation.cancel());
    active.current?.ghost.remove();
  }, []);

  const startLayout = (event, list) => {
    const card = event.currentTarget.closest('[data-sort-list]');
    const container = card.parentElement;
    const slots = [...container.children].filter(node => node.dataset.sortList === list && node.dataset.sortId)
      .map(node => ({ id: node.dataset.sortId, node, left: node.offsetLeft, top: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight }));
    const ghost = card.cloneNode(true);
    for (const attribute of ['data-sort-list', 'data-sort-id', 'data-collection-id']) ghost.removeAttribute(attribute);
    ghost.classList.add('acp-drag-ghost');
    ghost.setAttribute('aria-hidden', 'true');
    const bounds = card.getBoundingClientRect();
    Object.assign(ghost.style, { position: 'fixed', left: '-10000px', top: '0', width: bounds.width + 'px', height: bounds.height + 'px', margin: '0', transform: 'none', transition: 'none' });
    card.closest('.acp-page').appendChild(ghost);
    event.dataTransfer.setDragImage(ghost, event.clientX - bounds.left, event.clientY - bounds.top);
    requestAnimationFrame(() => ghost.remove());
    for (const { node } of slots) node.style.transition = 'none';
    active.current = { list, container, slots, animations: new Map(), ghost };
  };

  const previewLayout = (sourceId, target) => {
    const layout = active.current;
    if (!layout) return;
    const { slots, animations } = layout;
    const order = target ? reorderItems(slots, sourceId, target.id, target.position) : slots;
    const frames = order.map((slot, i) => ({ node: slot.node, from: getComputedStyle(slot.node).transform,
      to: 'translate3d(' + (slots[i].left - slot.left) + 'px,' + (slots[i].top - slot.top) + 'px,0)' }));
    animations.forEach(animation => animation.cancel());
    animations.clear();
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (const { node, from, to } of frames) {
      node.style.transform = to;
      if (!reduceMotion) animations.set(node, node.animate([{ transform: from }, { transform: to }], { duration: 190, easing: 'cubic-bezier(.2,.8,.2,1)' }));
    }
  };

  const slotAt = (event, list) => {
    const layout = active.current;
    if (!layout?.slots.length || layout.list !== list) return null;
    const { slots, container } = layout;
    const bounds = container.getBoundingClientRect();
    if (!bounds.width || !bounds.height || event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) return null;
    const x = (event.clientX - bounds.left) * container.offsetWidth / bounds.width + container.scrollLeft;
    const y = (event.clientY - bounds.top) * container.offsetHeight / bounds.height + container.scrollTop;
    const distance = slot => (x - slot.left - slot.width / 2) ** 2 + (y - slot.top - slot.height / 2) ** 2;
    const slot = slots.reduce((near, current) => distance(current) < distance(near) ? current : near);
    const vertical = list === 'collections' && (slots.length < 2 || slots[1].top > slots[0].top);
    return { slot, fraction: vertical ? (y - slot.top) / slot.height : (x - slot.left) / slot.width };
  };
  return { startLayout, finishLayout, previewLayout, slotAt };
}
