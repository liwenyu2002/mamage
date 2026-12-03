import React from 'react';
import { beginDrag } from './pointerDrag';

// The card's insert target and its favorite/remove controls are sibling buttons.
export default function ComposerCardAction({ label, title, onClick, drag }) {
  return <button className="wxc-card-action" type="button" aria-label={label} title={title || label} onClick={onClick}
    onPointerDown={event => {
      // A pointer pick must keep the current contentEditable insertion point.
      if (event.pointerType !== 'touch') event.preventDefault();
      if (drag) beginDrag(event, drag);
    }}
    onDragStart={event => event.preventDefault()} />;
}
