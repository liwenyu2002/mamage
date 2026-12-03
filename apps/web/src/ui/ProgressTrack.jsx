import React from 'react';

export default function ProgressTrack({ className, label, value, max = 100 }) {
  const current = Number.isFinite(value) && max > 0 ? Math.min(max, Math.max(0, value)) : null;
  return <div className={current === null ? className + ' is-indeterminate' : className}
    role="progressbar" aria-label={label} aria-valuemin={current === null ? undefined : 0}
    aria-valuemax={current === null ? undefined : max} aria-valuenow={current ?? undefined}>
    <span style={current === null ? undefined : { width: `${current / max * 100}%` }} />
  </div>;
}
