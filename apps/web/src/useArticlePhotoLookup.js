import React from 'react';
import { activityRequest, isArticleAccessDenied } from './activityAssetsApi';
import { pollWhileVisible } from './services/visiblePolling';

export const articlePhotoPath = (albumId, articleId, cached = true) =>
  `/albums/${albumId}/article-photos?${cached ? 'cached=1&' : ''}assetId=${encodeURIComponent(articleId)}`;
const rowFor = (data, id) => data?.matches?.find?.(row => String(row.id) === String(id));
const comparableImage = block => block?.type === 'image' && block.key && block.imageStatus !== 'missing';
const noComparison = state => state === 'unavailable' || state === 'empty';
export function imageMatches(data, id) {
  const row = rowFor(data, id);
  return noComparison(row?.state ?? data?.state) ? undefined : row?.imageMatches;
}

// Searching or opening an article must not start comparing a large album.
// One explicit request can start a job. Subsequent polls are read-only, even
// when the article changes, another API replica takes over or the job expires.
export default function useArticlePhotoLookup({ active, projectId, articleId, detail }) {
  const scope = React.useMemo(() => active && projectId && articleId && detail?.blocks?.some(comparableImage)
    ? { projectId, articleId, detail } : null, [active, projectId, articleId, detail]);
  const [request, refresh] = React.useReducer(n => n + 1, 0);
  const requestedFor = React.useRef(null);
  const [result, setResult] = React.useState(null);
  React.useEffect(() => {
    if (!scope) {
      requestedFor.current = null;
      return;
    }
    const { projectId, articleId, detail } = scope;
    let start = requestedFor.current === scope;
    const explicit = start;
    let disposed = false;
    const lookup = () => {
      if (disposed || requestedFor.current === scope) return;
      requestedFor.current = scope;
      refresh();
    };
    let pending = false;
    let delay = 2000;
    let nextReadAt = 0;
    const deadline = Date.now() + 21 * 60_000;
    const show = state => setResult({ scope, recheck: lookup, ...state });
    if (start) setResult({ scope, label: '正在查找本册照片…' });
    const stop = pollWhileVisible(async signal => {
      const now = Date.now();
      if (now >= deadline) {
        show({ label: '查找超时', retry: true });
        return null;
      }
      // The visibility poller wakes immediately when the tab becomes visible.
      if (now < nextReadAt) return nextReadAt - now;
      const path = articlePhotoPath(projectId, articleId, !start);
      requestedFor.current = null;
      start = false;
      const data = await activityRequest(path, { signal });
      if (signal.aborted) return null;
      const row = rowFor(data, articleId);
      if (data?.pending || data?.state === 'pending' || row?.state === 'pending') {
        if (!pending && !explicit) show({ preparing: true });
        pending = true;
        const wait = Math.max(delay, Math.min(15000, Number(data.retryAfterMs) || 0));
        nextReadAt = Date.now() + wait;
        delay = Math.min(delay + 1000, 8000);
        return wait;
      }
      const state = row?.state ?? data?.state;
      if (noComparison(state)) {
        // The reader can already be displaying archived images. Only the comparison is missing.
        const label = state === 'empty' ? '暂无可比对的配图' : '配图暂无法比对';
        show(row || explicit || pending ? { label, checkOriginal: true } : {});
      } else if (row) {
        const images = Object.fromEntries(detail.blocks
          .filter(b => comparableImage(b) && row.imageMatches?.[b.key])
          .map(b => [b.key, row.imageMatches[b.key]]));
        const count = new Set(Object.values(images).map(String)).size;
        const partial = state === 'partial';
        const label = count ? `本册匹配 ${count} 张${partial ? '（部分）' : ''}`
          : ['ready', 'available'].includes(state) ? '未找到相同照片' : '部分配图暂时无法比对';
        show({ label, images, retry: !count || partial });
      } else if (data?.state === 'failed') {
        const label = { MATCH_TIMEOUT: '查找超时', MATCH_BUSY: '配图匹配繁忙', MATCH_CHANGED: '相册或报道已更新' }[data.error];
        show({ label: label || '暂时无法比对配图', retry: true, retryAfterMs: data.retryAfterMs });
      } else if (data?.state === 'miss') {
        show({ retry: true });
      } else {
        show({});
      }
      return null;
    }, null, error => {
      if (isArticleAccessDenied(error)) show({});
      else show({ label: error.status === 429 ? '配图匹配繁忙' : '暂时无法比对配图', retry: true });
    });
    return () => {
      disposed = true;
      stop();
    };
  }, [scope, request]);

  React.useEffect(() => {
    if (!result?.retry || result.scope !== scope || !(result.retryAfterMs > 0)) return;
    const timer = setTimeout(() => setResult(prev => prev === result ? { ...prev, retryAfterMs: 0 } : prev),
      Math.min(result.retryAfterMs, 125000));
    return () => clearTimeout(timer);
  }, [result, scope]);

  if (!scope) return {};
  if (result?.scope !== scope || result.preparing) return { preparing: true };
  return { images: result.images, label: result.label, checkOriginal: result.checkOriginal, recheck: result.recheck,
    lookup: result.retry && !result.retryAfterMs ? result.recheck : null };
}
