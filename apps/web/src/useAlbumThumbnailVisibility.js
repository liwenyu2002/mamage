import React from 'react';

// Native lazy loading may fetch several screenfuls. Give catalog media a shared,
// smaller lookahead and keep its URLs attached once a card has been seen.
const viewports = new Map();

export default function useAlbumThumbnailVisibility(ref, { trackExit = false, inViewportOnly = false } = {}) {
  const [visibility, setVisibility] = React.useState('unseen');
  React.useEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    if (typeof IntersectionObserver === 'undefined') {
      setVisibility('near');
      return undefined;
    }
    const rootMargin = inViewportOnly ? '0px' : '56px 32px';
    if (!viewports.has(rootMargin)) {
      const listeners = new Map();
      const observer = new IntersectionObserver(entries => {
        for (const entry of entries) listeners.get(entry.target)?.(entry.isIntersecting);
      }, { rootMargin });
      viewports.set(rootMargin, { observer, listeners });
    }
    const { observer, listeners } = viewports.get(rootMargin);
    const onVisibility = near => {
      if (near) {
        setVisibility('near');
        if (!trackExit) {
          listeners.delete(node);
          observer.unobserve(node);
        }
      } else if (trackExit) {
        setVisibility(previous => previous === 'near' ? 'seen' : previous);
      }
    };
    listeners.set(node, onVisibility);
    observer.observe(node);
    return () => {
      listeners.delete(node);
      observer.unobserve(node);
    };
  }, [ref, trackExit, inViewportOnly]);
  return { shouldLoad: visibility !== 'unseen', nearViewport: visibility === 'near' };
}
