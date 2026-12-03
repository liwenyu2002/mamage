import React from 'react';
import { MotionModal } from './ui';
import './AlbumDetailsFields.css';

export default function AlbumFormModal({ visible, className = '', presentation, originRef, ...props }) {
  const attachMask = React.useCallback(node => {
    if (!node || presentation !== 'dock') return;
    const dialog = node.querySelector('[role="dialog"]');
    if (!dialog) return;
    const origin = originRef?.current?.getBoundingClientRect();
    const target = dialog.getBoundingClientRect();
    const size = origin?.width || 64;
    // Match the collapsed primary circle before the shared spring expands it.
    dialog.style.setProperty('--album-dock-scale-x', size / dialog.offsetWidth);
    dialog.style.setProperty('--album-dock-scale-y', size / dialog.offsetHeight);
    dialog.style.setProperty('--album-dock-offset-y', `${origin ? origin.bottom - target.bottom : 0}px`);
    dialog.style.setProperty('--album-dock-offset-x', `${origin ? origin.x + origin.width / 2 - (target.x + target.width / 2) : 0}px`);
  }, [presentation, originRef]);
  const [viewport, setViewport] = React.useState(null);
  React.useEffect(() => {
    if (!visible) return undefined;
    const updateViewport = () => {
      const current = window.visualViewport;
      setViewport({ height: current?.height || window.innerHeight, top: current?.offsetTop || 0 });
    };
    updateViewport();
    window.addEventListener('resize', updateViewport);
    window.visualViewport?.addEventListener('resize', updateViewport);
    window.visualViewport?.addEventListener('scroll', updateViewport);
    return () => {
      window.removeEventListener('resize', updateViewport);
      window.visualViewport?.removeEventListener('resize', updateViewport);
      window.visualViewport?.removeEventListener('scroll', updateViewport);
    };
  }, [visible]);

  return <MotionModal {...props} visible={visible} lockBackground
    className={`album-form-modal${presentation === 'dock' ? ' album-form-modal--dock' : ''} ${className}`}
    maskRef={attachMask} maskClassName={`album-form-mask${presentation === 'dock' ? ' album-form-mask--dock' : ''}`}
    maskStyle={viewport ? { height: viewport.height, top: viewport.top, bottom: 'auto', '--album-viewport-height': `${viewport.height}px` } : undefined} />;
}
