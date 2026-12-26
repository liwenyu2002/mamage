import React from 'react';
import { Modal } from './ui';
import { observeVisualViewport, readVisualViewport } from './ui/visualViewport';

export default function VideoEditorModal(props) {
  const mask = React.useRef(null);
  const [viewport, setViewport] = React.useState(null);
  React.useLayoutEffect(() => {
    const update = () => {
      const { height, top } = readVisualViewport();
      const constrained = window.matchMedia('(max-width: 768px)').matches &&
        (top > 0 || height < window.innerHeight - 1);
      setViewport(previous => {
        if (!constrained) return null;
        return previous?.height === height && previous.top === top ? previous : { height, top };
      });
    };
    update();
    return observeVisualViewport(update);
  }, []);

  React.useLayoutEffect(() => {
    if (!viewport) return;
    const body = mask.current?.querySelector('.mamage-modal-body');
    const field = document.activeElement;
    if (!body?.contains(field) || !field.matches('input, textarea, select')) return;
    const area = body.getBoundingClientRect();
    const bounds = field.getBoundingClientRect();
    if (bounds.top < area.top || bounds.height > area.height) body.scrollTop += bounds.top - area.top;
    else if (bounds.bottom > area.bottom) body.scrollTop += bounds.bottom - area.bottom;
  }, [viewport]);

  return <Modal {...props} maskRef={mask} maskClassName={viewport ? 've-keyboard-mask' : undefined}
    maskStyle={viewport ? { top: viewport.top, bottom: 'auto', height: viewport.height } : undefined} />;
}
