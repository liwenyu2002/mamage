import React from 'react';

const FIRST_THUMBNAIL_LIMIT = 6;
const FIRST_THUMBNAIL_HEAD_START_MS = 180;

export function prioritizeVisibleGalleryThumbnails(gallery, signal) {
  if (!gallery || signal.aborted) return;
  return new Promise(resolve => {
    const pending = new Map();
    let frame;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      cancelAnimationFrame(frame);
      clearTimeout(deadline);
      signal.removeEventListener('abort', finish);
      window.removeEventListener('scroll', finish, true);
      document.removeEventListener('visibilitychange', finish);
      for (const restore of pending.values()) restore();
      pending.clear();
      resolve();
    };
    const deadline = setTimeout(finish, FIRST_THUMBNAIL_HEAD_START_MS);
    signal.addEventListener('abort', finish, { once: true });
    window.addEventListener('scroll', finish, { capture: true, passive: true });
    document.addEventListener('visibilitychange', finish);

    // Let React commit the first page and its virtual window before measuring real cards.
    const measure = tries => {
      const thumbnails = [...gallery.querySelectorAll('img[data-gallery-thumbnail]')];
      if (!thumbnails.length && tries > 0) {
        frame = requestAnimationFrame(() => measure(tries - 1));
        return;
      }
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const right = left + (viewport?.width ?? window.innerWidth);
      const bottom = top + (viewport?.height ?? window.innerHeight);
      const visible = thumbnails.map(image => ({ image, rect: image.closest('.detail-photo-item')?.getBoundingClientRect() }))
        .filter(({ rect }) => rect?.width && rect.height && rect.right > left && rect.left < right && rect.bottom > top && rect.top < bottom)
        .sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left)
        .slice(0, FIRST_THUMBNAIL_LIMIT);
      for (const { image } of visible) {
        if (image.complete) continue;
        const done = () => {
          restore();
          pending.delete(image);
          if (!pending.size) finish();
        };
        const restore = () => {
          image.removeEventListener('load', done);
          image.removeEventListener('error', done);
          image.removeAttribute('fetchpriority');
          image.loading = 'lazy';
        };
        pending.set(image, restore);
        image.addEventListener('load', done);
        image.addEventListener('error', done);
        image.fetchPriority = 'high';
        image.loading = 'eager';
      }
      if (!pending.size) finish();
    };
    frame = requestAnimationFrame(() => measure(2));
  });
}

export function useGalleryImageRatios(images) {
  const [loadedRatios, setLoadedRatios] = React.useState({});
  const imagesRef = React.useRef(images);
  const pending = React.useRef(new Map());
  const frame = React.useRef(null);

  React.useLayoutEffect(() => {
    imagesRef.current = images;
  }, [images]);

  React.useLayoutEffect(() => {
    return () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      pending.current.clear();
    };
  }, []);

  const handleGalleryImageLoad = React.useCallback((index, src, event) => {
    const { naturalWidth, naturalHeight } = event.target;
    const ratio = naturalWidth && naturalHeight ? naturalWidth / naturalHeight : 0;
    const key = `${index}|${src}`;
    pending.current.set(key, { index, src, ratio });
    // Image load events can arrive in separate tasks before the same paint.
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      const batch = pending.current;
      pending.current = new Map();
      const currentImages = imagesRef.current;
      setLoadedRatios(previous => {
        let next = previous;
        for (const [loadedKey, { index: loadedIndex, src: loadedSrc, ratio: loadedRatio }] of batch) {
          if (currentImages[loadedIndex] !== loadedSrc || previous[loadedKey] === loadedRatio) continue;
          if (next === previous) next = { ...previous };
          next[loadedKey] = loadedRatio;
        }
        return next;
      });
    });
  }, []);

  React.useEffect(() => {
    setLoadedRatios(previous => {
      const next = {};
      images.forEach((src, index) => {
        const key = `${index}|${src}`;
        if (Object.hasOwn(previous, key)) next[key] = previous[key];
      });
      return Object.keys(next).length === Object.keys(previous).length ? previous : next;
    });
  }, [images]);

  return [loadedRatios, handleGalleryImageLoad];
}

export function useGalleryPreviewWarmup(previousSrc, nextSrc) {
  const images = React.useRef(new Map());

  React.useEffect(() => {
    const warm = images.current;
    const neighbors = new Set([previousSrc, nextSrc]);
    for (const [src, image] of warm) {
      if (neighbors.has(src)) continue;
      image.removeAttribute('src');
      warm.delete(src);
    }
    for (const src of neighbors) {
      if (!src || warm.has(src)) continue;
      const image = new Image();
      image.fetchPriority = 'low';
      image.src = src;
      warm.set(src, image);
    }
  }, [previousSrc, nextSrc]);

  React.useEffect(() => {
    const warm = images.current;
    return () => {
      for (const image of warm.values()) image.removeAttribute('src');
      warm.clear();
    };
  }, []);
}
