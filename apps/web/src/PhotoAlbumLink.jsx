import React from 'react';
import { buildPhotoFocusUrl } from './utils/photoFocus';

export default function PhotoAlbumLink({ projectId, photoId, demo, onNavigate, children, className, ...props }) {
  const href = buildPhotoFocusUrl(projectId, photoId, { demo });
  if (!href) return <span className={className}>{children}</span>;
  return <a {...props} href={href} className={className} onClick={event => {
    if (!onNavigate || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onNavigate(href);
  }}>{children}</a>;
}
