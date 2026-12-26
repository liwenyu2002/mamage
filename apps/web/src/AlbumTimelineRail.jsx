import React from 'react';
import { ChevronDown, ChevronsLeftRight, ChevronsRightLeft, Clock3 } from 'lucide-react';
import { GlassPopoverPanel } from './components/liquid-glass/glass-popover';
import './AlbumTimelineRail.css';

function shortTime(value) {
  // Album dates are local wall times. Keep custom labels and avoid timezone conversions.
  return value?.replace(/^\d{4}-(\d\d)-(\d\d)[ T](\d\d:\d\d)(?::\d\d)?$/, '$1/$2 $3');
}

export default function AlbumTimelineRail({ groups, mobile, photoDragActive, fileDragActive, dropKey, setDropKey, onDrop }) {
  const [expanded, setExpanded] = React.useState(false);
  const [current, setCurrent] = React.useState(groups[0]?.domId);
  const list = React.useRef(null);
  const listId = React.useId();
  const dragging = photoDragActive || fileDragActive;

  // Observe only the band below the sticky navigation. Scroll updates stay in the rail.
  React.useEffect(() => {
    const sections = groups.map(group => document.getElementById(group.domId)).filter(Boolean);
    if (!sections.length || typeof IntersectionObserver === 'undefined') return;
    let observer;
    function observe() {
      observer?.disconnect();
      const zoom = parseFloat(document.documentElement.style.zoom) || 1;
      const top = Math.round(parseFloat(getComputedStyle(sections[0]).scrollMarginTop) * zoom) + 2;
      const bottom = Math.max(0, window.innerHeight - top - 36);
      observer = new IntersectionObserver(entries => {
        const active = entries.find(entry => entry.isIntersecting);
        if (active) setCurrent(active.target.id);
      }, { rootMargin: `-${top}px 0px -${bottom}px 0px` });
      sections.forEach(section => observer.observe(section));
    }
    observe();
    window.addEventListener('resize', observe);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', observe);
    };
  }, [groups, mobile]);

  React.useEffect(() => {
    const rail = list.current;
    const link = rail.querySelector('[aria-current]');
    if (!link || (expanded && mobile)) return;
    // Keep the active link in view without scrolling the surrounding album.
    if (mobile) {
      const end = link.offsetLeft + link.offsetWidth + 12; // clear the trailing fade
      if (link.offsetLeft < rail.scrollLeft) rail.scrollLeft = link.offsetLeft;
      else if (end > rail.scrollLeft + rail.clientWidth) rail.scrollLeft = end - rail.clientWidth;
    } else {
      if (link.offsetTop < rail.scrollTop) rail.scrollTop = link.offsetTop;
      else if (link.offsetTop + link.offsetHeight > rail.scrollTop + rail.clientHeight)
        rail.scrollTop = link.offsetTop + link.offsetHeight - rail.clientHeight;
    }
  }, [current, expanded, mobile]);

  const Expand = mobile ? ChevronDown : expanded ? ChevronsRightLeft : ChevronsLeftRight;
  const action = expanded ? '收起时间轴' : '展开完整时间轴';
  return <GlassPopoverPanel className="detail-timeline-rail" role="navigation" aria-label="时间轴快速导航"
    data-file-drop-zone="1" data-expanded={expanded} data-dragging={dragging}>
    <div className="detail-timeline-rail-header">
      <Clock3 size={15} aria-hidden="true" />
      <span>{dragging ? (fileDragActive ? '上传到环节' : '移入环节') : '时间轴'}</span>
      <button type="button" aria-controls={listId} aria-expanded={expanded} aria-label={action}
        title={action} onClick={() => setExpanded(value => !value)}>
        <Expand size={16} aria-hidden="true" />
      </button>
    </div>
    <div id={listId} className="detail-timeline-rail-list" ref={list}>
      {groups.map(group => {
        const key = group.key || group.id || group.name;
        return <a key={group.domId} href={`#${group.domId}`}
          className={`detail-timeline-rail-item${dragging && dropKey === key ? ' is-drag-over' : ''}`}
          aria-current={current === group.domId ? 'location' : undefined}
          title={group.sectionTime ? `${group.name} · ${group.sectionTime}` : group.name}
          onClick={event => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            // A native hash change triggers route scroll restoration. Jump within
            // this album after the mobile list has folded, keeping Back for the album.
            event.preventDefault();
            setCurrent(group.domId);
            if (mobile) setExpanded(false);
            requestAnimationFrame(() => {
              const section = document.getElementById(group.domId);
              section?.focus({ preventScroll: true });
              section?.scrollIntoView({ block: 'start' });
            });
          }}
          onDragOver={event => {
            if (!dragging) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = fileDragActive ? 'copy' : 'move';
            if (dropKey !== key) setDropKey(key);
          }}
          onDragLeave={() => setDropKey(prev => prev === key ? null : prev)}
          onDrop={event => onDrop(event, group)}>
          <span className="detail-timeline-rail-text">
            <span>{group.name}</span>
            {group.sectionTime && <time>{shortTime(group.sectionTime)}</time>}
          </span>
          <span className="detail-timeline-rail-count">{group.items.length}</span>
        </a>;
      })}
    </div>
  </GlassPopoverPanel>;
}
