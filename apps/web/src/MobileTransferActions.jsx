import React from 'react';
import { GlassButton } from './components/liquid-glass/glass-button';

// Keep the two common actions within one thumb step of the launcher.
const offsets = [[-59, 0], [0, -59], [-112, 0], [-98, -58], [-58, -98], [0, -112]];

export default function MobileTransferActions({ actions, dock, panelStyle, panelBelow, panelRef, panelId }) {
  const { side, size, top, viewport } = dock;
  const { zoom } = viewport;
  const compact = viewport.width < 190 * zoom
    || Math.max(top - viewport.top, viewport.bottom - top - size) < 124 * zoom;
  return (
    <section id={panelId} ref={panelRef} tabIndex={-1} aria-label="中转站操作"
      className={`station-fan${compact ? ' is-compact' : ''}`} style={compact ? panelStyle : undefined}>
      {actions.map(({ label, title, Icon, run, busy, danger }, index) => {
        const [x, y] = offsets[index];
        return (
          <div key={label} className="station-fan-slot" style={{
            '--fan-x': `${side === 'left' ? -x : x}px`,
            '--fan-y': `${panelBelow ? -y : y}px`,
          }}>
            <GlassButton pull={false} tempo="quick" className={`station-fan-button${danger ? ' is-danger' : ''}`}
              title={title} disabled={busy} onClick={run}>
              <span className="station-fan-label"><Icon aria-hidden="true" />{label}</span>
            </GlassButton>
          </div>
        );
      })}
    </section>
  );
}
