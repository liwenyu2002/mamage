import { useEffect, useRef, useState } from 'react';
import { Toast } from '../ui';
import { getToken, assertCurrentSession, tabWorkspaceHeaders } from '../services/sessionToken';

export function useNewsImageDownload(workspaceId) {
  const active = useRef(null);
  const [downloading, setDownloading] = useState(false);
  useEffect(() => () => active.current?.abort(), [workspaceId]);

  async function download(source, baseName, photoIdFor) {
    if (active.current) return;
    const token = getToken();
    const workspace = tabWorkspaceHeaders(token);
    const controller = new AbortController();
    active.current = controller;
    setDownloading(true);
    try {
      const [{ downloadImagePack }, photos] = await Promise.all([
        import('../utils/mediaDelivery'),
        typeof source === 'string' ? import('./docModel').then(({ listRawPhotos }) => {
          const placements = listRawPhotos(source);
          return photoIdFor ? placements.map(photo => ({ ...photo, photoId: photoIdFor(photo.url) })) : placements;
        }) : source,
      ]);
      if (controller.signal.aborted) return;
      assertCurrentSession(token);
      if (workspace !== tabWorkspaceHeaders(token)) throw new Error('工作空间已切换，请重新打包');
      if (!photos?.length) { Toast.warning('当前内容没有可下载的图片'); return; }
      const count = await downloadImagePack({ photos, baseName, workspaceId, signal: controller.signal });
      Toast.success(`已打包 ${count} 张图片，按正文顺序编号`);
    } catch (error) {
      if (!controller.signal.aborted) Toast.error(error.message || '下载失败');
    } finally {
      active.current = null;
      setDownloading(false);
    }
  }
  return [downloading, download];
}
