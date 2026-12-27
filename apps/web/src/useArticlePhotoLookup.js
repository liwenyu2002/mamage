import React from 'react';
import { activityRequest, isArticleAccessDenied } from './activityAssetsApi';
import { pollWhileVisible } from './services/visiblePolling';

export const articlePhotoPath = (albumId, articleId, cached = true) =>
  `/albums/${albumId}/article-photos?${cached ? 'cached=1&' : ''}assetId=${encodeURIComponent(articleId)}`;
const rowFor = (data, id) => data?.matches?.find?.(row => String(row.id) === String(id));
export const imageMatches = (data, id) => rowFor(data, id)?.imageMatches;

// Searching or opening an article must not start comparing a large album.
// One explicit request can start a job. Subsequent polls are read-only, even
// when the article changes, another API replica takes over or the job expires.
export default function useArticlePhotoLookup({ active, projectId, articleId, detail }) {
  const [request, refresh] = React.useReducer(n => n + 1, 0);
  const requestedFor = React.useRef(null);
  const [result, setResult] = React.useState(null);
  const lookup = () => {
    requestedFor.current = detail;
    setResult({ detail, label: '正在查找本册照片…' });
    refresh();
  };
  React.useEffect(() => {
    if (!active) {
      requestedFor.current = null;
      return;
    }
    let start = requestedFor.current === detail;
    const explicit = start;
    let pending = false;
    let delay = 2000;
    const deadline = Date.now() + 21 * 60_000;
    const show = state => setResult({ detail, ...state });
    if (start) show({ label: '正在查找本册照片…' });
    return pollWhileVisible(async signal => {
      if (Date.now() >= deadline) {
        show({ label: '查找超时', retry: true });
        return null;
      }
      const path = articlePhotoPath(projectId, articleId, !start);
      requestedFor.current = null;
      start = false;
      const data = await activityRequest(path, { signal });
      if (signal.aborted) return null;
      if (data?.pending || data?.state === 'pending' || rowFor(data, articleId)?.state === 'pending') {
        if (!pending) show(explicit ? { label: '正在查找本册照片…' } : { preparing: true });
        pending = true;
        const wait = Math.max(delay, Math.min(15000, Number(data.retryAfterMs) || 0));
        delay = Math.min(delay + 1000, 8000);
        return wait;
      }
      const row = rowFor(data, articleId);
      if (row) {
        const images = Object.fromEntries(detail.blocks
          .filter(b => b.type === 'image' && b.imageStatus !== 'missing' && row.imageMatches?.[b.key])
          .map(b => [b.key, row.imageMatches[b.key]]));
        const count = new Set(Object.values(images).map(String)).size;
        const partial = row.state === 'partial';
        const label = count ? `本册匹配 ${count} 张${partial ? '（部分）' : ''}`
          : row.state === 'ready' ? '未找到相同照片' : '部分配图暂时无法比对';
        show({ label, images, retry: !count || partial });
      } else if (data?.state === 'failed') {
        const label = { MATCH_TIMEOUT: '查找超时', MATCH_BUSY: '配图匹配繁忙', MATCH_CHANGED: '相册或报道已更新' }[data.error];
        show({ label: label || '暂时无法比对配图', retry: true, retryAfterMs: data.retryAfterMs });
      } else if (data?.state === 'miss') {
        show({ retry: true });
      } else if (data?.state === 'unavailable' && (explicit || pending)) {
        show({ label: '暂时无法读取配图' });
      } else {
        show({});
      }
      return null;
    }, null, error => {
      if (isArticleAccessDenied(error)) show({});
      else show({ label: error.status === 429 ? '配图匹配繁忙' : '暂时无法比对配图', retry: true });
    });
  }, [active, detail, projectId, articleId, request]);

  React.useEffect(() => {
    if (!result?.retry || !(result.retryAfterMs > 0)) return;
    const timer = setTimeout(() => setResult(prev => prev === result ? { ...prev, retryAfterMs: 0 } : prev),
      Math.min(result.retryAfterMs, 125000));
    return () => clearTimeout(timer);
  }, [result]);

  if (!active) return {};
  if (result?.detail !== detail || result.preparing) return { preparing: true };
  return { images: result.images, label: result.label, recheck: lookup,
    lookup: result.retry && !result.retryAfterMs ? lookup : null };
}
