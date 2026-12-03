import React from 'react';

import { formatVideoSemanticTime } from './utils/videoTime';

export default function VideoTimeline({ items, onSeek, selected, className = '', label = item => item.text }) {
  return <div className={`viewer-video-timeline ${className}`}>
    {items.map((item, index) => {
      const start = Number(item.start) || 0;
      const end = Math.max(start, Number(item.end) || start);
      const precise = selected === undefined ? start !== end && Math.floor(start) === Math.floor(end)
        : !Number.isInteger(start) || !Number.isInteger(end);
      return <button type="button" key={`${start}-${index}`} aria-pressed={selected === undefined ? undefined : item === selected}
        onClick={event => { event.stopPropagation(); onSeek(start, item); }}>
        <time>{formatVideoSemanticTime(start, precise)}{end > start && ' – ' + formatVideoSemanticTime(end, precise)}</time>
        <span>{label(item, index)}</span>
      </button>;
    })}
  </div>;
}
