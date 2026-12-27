import React from 'react';
import { getNavigation } from './utils/navigation';
import { readPhotoFocusIntent } from './utils/photoFocus';

export default function useNavigation() {
  const navigation = getNavigation();
  return React.useSyncExternalStore(navigation.subscribe, navigation.getSnapshot);
}

export function useNavigationState(name, initialValue) {
  const { entry } = useNavigation();
  const initial = React.useRef(initialValue);
  const value = Object.prototype.hasOwnProperty.call(entry.views || {}, name) ? entry.views[name] : initial.current;
  const set = React.useCallback(update => {
    const nav = getNavigation(), views = nav.getSnapshot().entry.views || {};
    const previous = Object.prototype.hasOwnProperty.call(views, name) ? views[name] : initial.current;
    nav.setView(name, typeof update === 'function' ? update(previous) : update);
  }, [name]);
  return [value, set];
}

export function useNavigationScroll(contentRef) {
  const route = useNavigation();
  React.useEffect(() => {
    // The album owns the scroll position until it has loaded and centered
    // the requested photo. A late history restore can otherwise undo that.
    if (readPhotoFocusIntent(route.url)) return undefined;
    if (route.kind === 'initial' && !route.entry.scroll) return undefined;
    const { x = 0, y = 0 } = route.entry.scroll || {};
    let frame, observer, stopped = false;
    const stop = () => { stopped = true; cancelAnimationFrame(frame); observer?.disconnect(); };
    const restore = () => {
      if (stopped) return;
      const moved = Math.abs(window.scrollX - x) >= 2 || Math.abs(window.scrollY - y) >= 2;
      if (moved) window.scrollTo({ left: x, top: y, behavior: 'instant' });
      if (!x && !y) stop();
    };
    // The previous route can still provide enough height on the first frame. Keep watching
    // until loading placeholders and paginated content have replaced it or the user takes over.
    observer = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(restore); });
    observer.observe(document.body);
    // A viewport-sized body can keep its box size while route content grows past it.
    if (contentRef.current) observer.observe(contentRef.current);
    frame = requestAnimationFrame(restore);
    const timer = setTimeout(stop, 5000);
    window.addEventListener('wheel', stop, { passive: true });
    window.addEventListener('touchstart', stop, { passive: true });
    window.addEventListener('pointerdown', stop);
    window.addEventListener('keydown', stop);
    return () => {
      stop();
      clearTimeout(timer);
      window.removeEventListener('wheel', stop);
      window.removeEventListener('touchstart', stop);
      window.removeEventListener('pointerdown', stop);
      window.removeEventListener('keydown', stop);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在历史条目切换时恢复滚动
  }, [route.entry.key]);
}

// The layer's value lives in this tab only. Back and Forward restore its
// history position. Neither operation persists private data in history.state.
export function useNavigationLayer(name, scope) {
  useNavigation();
  const nav = getNavigation();
  const open = React.useCallback((value, options) => nav.pushLayer(name, scope, value, options), [name, scope, nav]);
  const close = React.useCallback(() => nav.closeLayer(name, scope), [name, scope, nav]);
  return [nav.layer(name, scope), open, close];
}
