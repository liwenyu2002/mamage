import React from 'react';
import { fetchPublicShare } from './services/shareService';
import { rewriteMediaUrlsDeep } from './services/request';

const notFound = { error: 'NOT_FOUND', message: '请向分享者核对链接是否完整。' };
const failed = { error: 'LOAD_FAILED', message: '分享内容暂时无法加载，请稍后重试。' };

function readShare({ ok, status, data }, code) {
  if (status === 404 || status === 400) return notFound;
  if (status === 410) return { error: data?.error || 'EXPIRED',
    message: data?.message || (data?.error === 'REVOKED' ? '分享者已撤销链接。' : '分享链接已过期。') };
  if (status === 403) return { error: 'FORBIDDEN', message: '请向分享者确认当前链接。' };
  if (!ok || !data || typeof data !== 'object') return failed;
  const value = rewriteMediaUrlsDeep(data);
  const expiresAt = value.expiresAt === undefined ? value.expires || null : value.expiresAt;
  const ttl = value.remainingSeconds ?? value.remaining_seconds;
  // Use the server's remaining duration when available, including on devices with an inaccurate clock.
  const availableUntil = Number.isFinite(ttl) ? Date.now() + Math.max(0, ttl) * 1000 : Date.parse(expiresAt);
  const meta = {
    shareCode: code, createdBy: value.createdBy ?? value.owner ?? null,
    creatorName: value.creatorName || value.creator || value.sharedBy || value.ownerName || null,
    createdAt: value.createdAt || value.created || null,
    expiresAt, availableUntil: Number.isFinite(availableUntil) ? availableUntil : null,
  };
  if (value.folder) {
    const { folder } = value;
    return folder.share && Array.isArray(folder.groups) && Array.isArray(folder.albums) ? { ...value, ...meta } : failed;
  }
  if (value.project) return { ...value, ...value.project, ...meta };
  if (Array.isArray(value)) return { title: '分享', photos: value, ...meta };
  const photos = [value.photos, value.list, value.images, value.items].find(Array.isArray);
  if (photos) return { ...value, title: value.title || value.projectName || '照片分享', photos, ...meta };
  // Older integrations sometimes returned a media array under a custom field.
  const legacy = Object.values(value).filter(Array.isArray).flat().filter(item => typeof item === 'string'
    || item?.url || item?.src || item?.fileUrl || item?.imageUrl || item?.thumbUrl);
  return legacy.length ? { title: value.title || '分享', photos: legacy, ...meta } : failed;
}

export async function loadPublicShare(code, projectId, signal) {
  const response = await fetchPublicShare(code, { projectId, signal });
  return readShare(response, code);
}

export function usePublicShare(code, projectId) {
  const [share, setShare] = React.useState(null);
  const [attempt, reload] = React.useReducer(value => value + 1, 0);
  React.useEffect(() => {
    if (!code) return undefined;
    const controller = new AbortController();
    setShare(null);
    loadPublicShare(code, projectId, controller.signal).then(result => {
      if (!controller.signal.aborted) setShare(result);
    }).catch(error => {
      if (!controller.signal.aborted) setShare({ ...failed, message: error?.status === 408
        ? '读取分享超时，请检查网络后重试。' : '网络连接失败，请检查网络后重试。' });
    });
    return () => controller.abort();
  }, [code, projectId, attempt]);
  const [, tick] = React.useReducer(value => value + 1, 0);
  const deadline = share?.availableUntil;
  React.useEffect(() => {
    if (!Number.isFinite(deadline)) return undefined;
    let timer;
    const update = () => {
      clearTimeout(timer);
      tick();
      const delay = deadline - Date.now();
      if (delay > 0) timer = setTimeout(update, Math.min(delay, 60000));
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', update); };
  }, [deadline]);
  const remainingSeconds = Number.isFinite(deadline) ? Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) : null;
  let result = code ? share : notFound;
  if (remainingSeconds === 0) result = { error: 'EXPIRED', message: '分享链接已过期。' };
  else if (remainingSeconds !== null) result = { ...share, remainingSeconds };
  return { result, reload };
}
