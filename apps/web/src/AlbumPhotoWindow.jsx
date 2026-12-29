import React from 'react';
import './AlbumPhotoWindow.css';

const OVERSCAN = 400;
const SCROLL_STEP = 128;
const ANCHOR_LINE = 130;
const EMPTY_RANGE = { top: Infinity, bottom: -Infinity };
const galleryAnchors = new WeakMap();

function viewportKey() {
  return `${window.innerWidth}:${document.documentElement.style.zoom}`;
}

function measureTracks(element) {
  const style = getComputedStyle(element);
  const tracks = style.gridTemplateColumns.split(' ');
  if (!tracks.every(track => /^\d+(?:\.\d+)?px$/.test(track))) return null;
  const widths = tracks.map(parseFloat);
  const columnGap = parseFloat(style.columnGap) || 0;
  const rowGap = parseFloat(style.rowGap) || 0;
  const width = widths.reduce((sum, value) => sum + value, 0) + columnGap * (widths.length - 1);
  return width > 0 ? { widths, columnGap, rowGap, width } : null;
}

function placeItems(items, tracks, ratioFor, footerHeight) {
  const { widths, columnGap, rowGap } = tracks;
  const columns = widths.map(() => []);
  const bottoms = widths.map(() => 0);
  const weights = widths.map(() => 0);
  let left = 0;
  const offsets = widths.map(width => {
    const offset = left;
    left += width + columnGap;
    return offset;
  });
  const byIndex = new Map();
  items.forEach((item, position) => {
    const column = ratioFor ? weights.indexOf(Math.min(...weights)) : position % widths.length;
    const width = widths[column];
    const ratio = ratioFor ? ratioFor(item.src, item.idx) : 1;
    const height = width / ratio + footerHeight;
    const top = ratioFor ? bottoms[column] : Math.floor(position / widths.length) * (widths[0] + footerHeight + rowGap);
    const entry = { item, position, left: offsets[column], top, width, height, bottom: top + height };
    columns[column].push(entry);
    byIndex.set(item.idx, entry);
    bottoms[column] = entry.bottom + rowGap;
    weights[column] += 1 / Math.max(0.2, ratio);
  });
  return { columns, byIndex, height: Math.max(0, Math.max(...bottoms) - rowGap) };
}

function visibleEntries(layout, range, pins) {
  const entries = new Set();
  for (const column of range === EMPTY_RANGE ? [] : layout.columns) {
    let start = 0;
    let end = column.length;
    while (start < end) {
      const middle = Math.floor((start + end) / 2);
      if (column[middle].bottom < range.top) start = middle + 1;
      else end = middle;
    }
    for (let i = start; i < column.length && column[i].top <= range.bottom; i++) entries.add(column[i]);
  }
  for (const index of pins) {
    const entry = layout.byIndex.get(index);
    if (entry) entries.add(entry);
  }
  return [...entries].sort((a, b) => a.position - b.position);
}

const WindowCard = React.memo(function WindowCard({ entry, renderItem }) {
  const { item, top, left, width, height } = entry;
  const card = React.useMemo(() => renderItem(item.src, item.idx), [item, renderItem]);
  return React.cloneElement(card, {
    'data-window-photo': item.idx,
    style: { ...card.props.style, position: 'absolute', top, left, width, height },
  });
});

export default function AlbumPhotoWindow({ items, renderItem, keyForIndex, className, columns, ratioFor, focusIndex, anchorIndex, openerIndex, showAll, footerHeight = 0 }) {
  const root = React.useRef(null);
  const pendingTab = React.useRef(null);
  const previousLayout = React.useRef(null);
  const syncVisibleRange = React.useRef(null);
  const [tracks, setTracks] = React.useState(null);
  const [range, setRange] = React.useState({ top: 0, bottom: 0 });
  const [focusedIndex, setFocusedIndex] = React.useState(null);
  const [draggedIndex, setDraggedIndex] = React.useState(null);
  const layout = React.useMemo(() => tracks && placeItems(items, tracks, ratioFor, footerHeight), [items, tracks, ratioFor, footerHeight]);

  React.useLayoutEffect(() => {
    const node = root.current;
    const gallery = node.closest('.detail-gallery') || node;
    return () => {
      // A refresh or unmount can cancel resize restoration before it updates
      // the viewport key. Don't let that old key block future anchor samples.
      if (galleryAnchors.get(gallery)?.node === node) galleryAnchors.delete(gallery);
    };
  }, [items]);

  React.useLayoutEffect(() => {
    const previous = previousLayout.current;
    previousLayout.current = { items, layout, tracks };
    if (!layout || !previous?.layout || previous.items !== items || previous.layout === layout || focusIndex != null) return;
    const node = root.current;
    const gallery = node.closest('.detail-gallery') || node;
    const anchor = galleryAnchors.get(gallery);
    const next = anchor?.node === node && anchor.items === items && layout.byIndex.get(anchor.index);
    if (!next) return;
    // Earlier timeline sections also change height. Restore from the position
    // sampled before reflow, after the new positions have been committed.
    let frame;
    let settleTimer;
    const viewportChanged = anchor.viewport !== viewportKey();
    const events = ['pointerdown', 'wheel', 'touchstart', 'keydown'];
    const cleanup = () => {
      cancelAnimationFrame(frame);
      clearTimeout(settleTimer);
      for (const event of events) window.removeEventListener(event, interrupt);
    };
    const interrupt = () => {
      cleanup();
      if (galleryAnchors.get(gallery) === anchor) {
        anchor.viewport = viewportKey();
        syncVisibleRange.current?.();
      }
    };
    const restore = () => {
      const rect = node.getBoundingClientRect();
      const scale = rect.width / tracks.width;
      const top = Math.max(anchor.top, anchor.line - next.height * scale + 1);
      const delta = rect.top + next.top * scale - top;
      if (scale && Math.abs(delta) > 1) window.scrollBy({ top: delta, behavior: 'instant' });
      syncVisibleRange.current?.();
    };
    const finish = () => {
      if (galleryAnchors.get(gallery) === anchor) anchor.viewport = viewportKey();
      restore();
      cleanup();
    };
    for (const event of events) window.addEventListener(event, interrupt, { passive: true });
    // A zoom or rotation can put this section entirely outside the old range.
    // Commit its visible cards before paint, then correct any late sidebar resize.
    restore();
    frame = requestAnimationFrame(() => {
      // Route restoration can apply its saved offset as the resized document commits.
      frame = requestAnimationFrame(() => {
        if (!viewportChanged) {
          finish();
          return;
        }
        restore();
        frame = requestAnimationFrame(restore);
        // Rotation can resize the gallery again when the compact sidebar mounts.
        settleTimer = setTimeout(finish, 180);
      });
    });
    return cleanup;
  }, [items, layout, tracks, focusIndex]);

  React.useLayoutEffect(() => {
    const node = root.current;
    const gallery = node.closest('.detail-gallery') || node;
    let frame = 0;
    let geometry = null;
    let nearViewport = true;
    const viewport = window.visualViewport;
    const updateRange = () => {
      frame = 0;
      if (!geometry) return;
      const rect = node.getBoundingClientRect();
      const scale = rect.width / geometry.width;
      if (!scale) return;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
      const committed = previousLayout.current;
      const zoom = Number(document.documentElement.style.zoom) || 1;
      const saved = galleryAnchors.get(gallery);
      const dimensions = viewportKey();
      if ((!saved || saved.viewport === dimensions) && committed?.layout && committed.tracks === geometry &&
        Math.abs(rect.width / zoom - geometry.width) < 2) {
        const line = Math.min(viewportTop + ANCHOR_LINE, (viewportTop + viewportBottom) / 2);
        const offset = (line - rect.top) / scale;
        const [entry] = offset >= 0 && offset < committed.layout.height
          ? visibleEntries(committed.layout, { top: offset, bottom: offset + geometry.rowGap }, []) : [];
        if (entry) galleryAnchors.set(gallery, { node, items: committed.items, index: entry.item.idx,
          top: rect.top + entry.top * scale, line, viewport: dimensions });
        else if (saved?.node === node) galleryAnchors.delete(gallery);
      }
      const top = Math.floor(((viewportTop - rect.top) / scale - OVERSCAN) / SCROLL_STEP) * SCROLL_STEP;
      const bottom = Math.ceil(((viewportBottom - rect.top) / scale + OVERSCAN) / SCROLL_STEP) * SCROLL_STEP;
      if (bottom < 0 || top > rect.height / scale) {
        setRange(EMPTY_RANGE);
        return;
      }
      setRange(previous => previous.top === top && previous.bottom === bottom ? previous : { top, bottom });
      return true;
    };
    const scheduleRange = () => { if (!frame) frame = requestAnimationFrame(updateRange); };
    const syncRange = () => {
      cancelAnimationFrame(frame);
      return updateRange();
    };
    syncVisibleRange.current = syncRange;
    const onScroll = () => { if (nearViewport) scheduleRange(); };
    const onResize = () => {
      const next = measureTracks(node);
      if (!next) return;
      const dimensions = viewportKey();
      if (!geometry || geometry.viewport !== dimensions || geometry.rowGap !== next.rowGap || geometry.columnGap !== next.columnGap ||
        geometry.widths.length !== next.widths.length || geometry.widths.some((width, i) => width !== next.widths[i])) {
        geometry = { ...next, viewport: dimensions };
        setTracks(geometry);
      }
      scheduleRange();
    };
    onResize();
    if (frame) cancelAnimationFrame(frame);
    updateRange();
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(onResize);
    resize?.observe(node);
    const intersection = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      nearViewport = entries[entries.length - 1].isIntersecting;
      if (nearViewport) scheduleRange();
      // A queued exit can describe the old geometry from before anchor restoration.
      // Recheck just the active section instead of unmounting its visible cards.
      else if (galleryAnchors.get(gallery)?.node === node) nearViewport = Boolean(syncRange());
      else {
        cancelAnimationFrame(frame);
        frame = 0;
        setRange(EMPTY_RANGE);
      }
    }, { rootMargin: '1000px 0px' });
    intersection?.observe(node);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    viewport?.addEventListener('resize', scheduleRange);
    viewport?.addEventListener('scroll', scheduleRange);
    return () => {
      syncVisibleRange.current = null;
      if (frame) cancelAnimationFrame(frame);
      resize?.disconnect();
      intersection?.disconnect();
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
      viewport?.removeEventListener('resize', scheduleRange);
      viewport?.removeEventListener('scroll', scheduleRange);
    };
  }, [className, columns]);

  const cardIndex = React.useCallback(target => {
    const card = target?.closest?.('[data-window-photo]');
    return card && root.current?.contains(card) ? Number(card.dataset.windowPhoto) : null;
  }, []);
  const buttons = card => [...(card?.querySelectorAll('button:not([disabled]):not([tabindex="-1"])') ?? [])];
  const handleTab = event => {
    if (event.key !== 'Tab' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const card = event.target.closest('[data-window-photo]');
    const position = layout?.byIndex.get(cardIndex(event.target))?.position;
    if (position === undefined) return;
    const cardButtons = buttons(card);
    const atEdge = event.shiftKey ? event.target === card || event.target === cardButtons[0]
      : event.target === cardButtons.at(-1);
    if (!atEdge) return;
    const next = items[position + (event.shiftKey ? -1 : 1)];
    if (!next || root.current.querySelector(`[data-window-photo="${next.idx}"]`)) return;
    event.preventDefault();
    pendingTab.current = { from: event.target, index: next.idx, reverse: event.shiftKey };
    setFocusedIndex(next.idx);
  };
  React.useLayoutEffect(() => {
    const tab = pendingTab.current;
    if (!tab) return;
    pendingTab.current = null;
    if (document.activeElement !== tab.from) return;
    const card = root.current.querySelector(`[data-window-photo="${tab.index}"]`);
    const cardButtons = buttons(card);
    const target = tab.reverse ? cardButtons.at(-1) : cardButtons[0];
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [focusedIndex]);

  React.useLayoutEffect(() => {
    // A refresh can move the focused photo without firing a new focus event.
    if (!pendingTab.current) setFocusedIndex(cardIndex(document.activeElement));
  }, [items, cardIndex]);

  const entries = layout && (showAll ? [...layout.byIndex.values()] : visibleEntries(layout, range,
    [focusIndex, anchorIndex, openerIndex, focusedIndex, draggedIndex, cardIndex(pendingTab.current?.from)]));
  return <div ref={root} className={`${className} album-photo-window${layout && ratioFor ? ' album-photo-window--masonry' : ''}`}
    data-photo-window-pending={!layout || undefined} style={{ '--masonry-cols': columns, minHeight: layout?.height }}
    onFocusCapture={event => setFocusedIndex(cardIndex(event.target))}
    onBlurCapture={event => setFocusedIndex(cardIndex(event.relatedTarget))}
    onDragStart={event => { if (!event.defaultPrevented) setDraggedIndex(cardIndex(event.target)); }}
    onDragEndCapture={() => setDraggedIndex(null)} onKeyDown={handleTab}>
    {entries?.map(entry => <WindowCard key={keyForIndex(entry.item.idx)} entry={entry} renderItem={renderItem} />)}
  </div>;
}
