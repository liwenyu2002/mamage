import { useRef, useState } from 'react';
import { Toast } from '../ui';
import { getToken, assertCurrentSession } from '../services/sessionToken';

export function useNewsImageDownload() {
  const active = useRef(false);
  const [downloading, setDownloading] = useState(false);
  async function download(source, baseName) {
    if (active.current) return;
    const token = getToken();
    active.current = true;
    setDownloading(true);
    try {
      const [{ downloadImagePack }, photos] = await Promise.all([
        import(/* webpackChunkName: "wechat-export" */ './wechatExport'),
        typeof source === 'string' ? import('./docModel').then(doc => doc.listRawPhotos(source)) : source,
      ]);
      assertCurrentSession(token);
      if (!photos?.length) { Toast.warning('当前内容没有可下载的图片'); return; }
      const count = await downloadImagePack({ photos, baseName });
      Toast.success(`已将 ${count} 张图片交给浏览器下载`);
    } catch (error) {
      Toast.error(error.message || '下载失败');
    } finally {
      active.current = false;
      setDownloading(false);
    }
  }
  return [downloading, download];
}
