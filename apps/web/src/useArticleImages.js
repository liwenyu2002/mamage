import { useLayoutEffect, useMemo } from 'react';
import { request } from './services/request';

export const validImage = block => block?.type === 'image' && typeof block.key === 'string' && /^[a-f0-9]{64}$/.test(block.key);
export const archivedImage = block => validImage(block) && block.imageStatus !== 'missing';

// The article, the original layout and the matching strip can all show the
// same source image. Object URLs belong to one open edition in one album.
function imagePool(path, edition) {
  const available = new Set((edition?.blocks || []).filter(archivedImage).map(block => block.key));
  const targets = new Map();
  const queue = new Map();
  const loads = new Map();
  const urls = new Set();
  let observer, controller;
  let pending = 0;

  function drain() {
    while (pending < 4 && queue.size) {
      const [key, views] = queue.entries().next().value;
      queue.delete(key);
      if (!views.some(view => targets.has(view.target))) continue;
      const { signal } = controller;
      pending++;
      const result = request(`/api/activity-assets${path}/images/${key}`, {
        signal, cache: 'no-store', readResponse: response => response.blob(),
      }).then(blob => {
        if (signal.aborted) return;
        const url = URL.createObjectURL(blob);
        urls.add(url);
        return { url, blob };
      }).catch(error => {
        // A later visible copy may retry a transient failure. Never retry on a timer.
        const transient = error instanceof TypeError || error?.status === 408 || error?.status >= 500;
        if (!signal.aborted && transient) loads.delete(key);
        return { url: '' };
      }).finally(() => {
        if (signal.aborted) return;
        pending--;
        drain();
      });
      loads.set(key, result);
      for (const { show } of views) result.then(show);
    }
  }

  function load(target) {
    const entries = targets.get(target);
    if (!entries) return;
    observer?.unobserve(target);
    for (const entry of entries) {
      const { key } = entry;
      if (!available.has(key)) { entry.show(''); continue; }
      const show = result => {
        if (result && targets.get(target) === entries) entry.show(result.url, result.blob);
      };
      if (loads.has(key)) loads.get(key).then(show);
      else {
        if (!queue.has(key)) queue.set(key, []);
        queue.get(key).push({ target, show });
      }
    }
    drain();
  }

  function observe(body, images) {
    controller ||= new AbortController();
    if (!observer && 'IntersectionObserver' in window) {
      observer = new IntersectionObserver(entries => {
        for (const entry of entries) if (entry.isIntersecting) load(entry.target);
      }, { root: body, rootMargin: '200px 0px' });
    }
    for (const [target, entries] of images) {
      targets.set(target, entries);
      if (observer) observer.observe(target);
      else load(target);
    }
    return () => {
      for (const target of images.keys()) {
        observer?.unobserve(target);
        targets.delete(target);
      }
    };
  }

  function release() {
    observer?.disconnect();
    observer = null;
    controller?.abort();
    controller = null;
    pending = 0;
    targets.clear();
    queue.clear();
    loads.clear();
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
  }
  return { observe, release };
}

export default function useArticleImages(path, edition) {
  const pool = useMemo(() => imagePool(path, edition), [path, edition]);
  useLayoutEffect(() => pool.release, [pool]);
  return pool.observe;
}
