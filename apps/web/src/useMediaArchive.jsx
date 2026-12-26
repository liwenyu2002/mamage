import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Toast } from './ui';
import { assertCurrentSession, getToken, tabWorkspaceHeaders } from './services/sessionToken';

// Only the button subscribes to per-photo progress. Keep the active job with
// its editor so changing views neither restarts the ZIP nor redraws the paper.
function archiveTask() {
  const controller = new AbortController();
  const listeners = new Set();
  let count = '';
  return {
    signal: controller.signal,
    cancel: () => controller.abort(),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => count,
    onProgress({ done, total }) {
      if (controller.signal.aborted || !total) return;
      count = `${done}/${total}`;
      for (const listener of listeners) listener();
    },
  };
}

export function ArchiveCount({ task }) {
  return useSyncExternalStore(task.subscribe, task.snapshot) || '准备中';
}

export function CancelArchive({ task }) {
  return <Button size="small" onClick={task.cancel}>取消打包 <ArchiveCount task={task} /></Button>;
}

export function useMediaArchive(workspaceId, platform) {
  const running = useRef(null);
  const [task, setTask] = useState(null);
  useEffect(() => {
    setTask(null);
    return () => {
      const previous = running.current;
      running.current = null;
      previous?.cancel();
    };
  }, [workspaceId, platform]);

  async function start(prepare) {
    if (running.current) return;
    const token = getToken();
    const workspace = tabWorkspaceHeaders(token);
    const request = archiveTask();
    running.current = request;
    setTask(request);
    try {
      const [delivery, data] = await Promise.all([
        import(/* webpackChunkName: "media-delivery" */ './utils/mediaDelivery'), prepare(),
      ]);
      if (request.signal.aborted) return;
      assertCurrentSession(token);
      if (workspace !== tabWorkspaceHeaders(token)) throw new Error('工作空间已切换，请重新打包');
      const withText = platform === 'xiaohongshu' || platform === 'weibo';
      if (!withText && !data.photos?.length) return Toast.warning('当前内容没有可下载的图片');
      const download = withText ? delivery.downloadMediaDelivery : delivery.downloadImagePack;
      const count = await download({ ...data, platform, workspaceId, signal: request.signal, onProgress: request.onProgress });
      if (!request.signal.aborted) Toast.success(withText ? (count ? `已打包文案和 ${count} 张照片` : '已打包文案')
        : `已打包 ${count} 张图片，按正文顺序编号`);
    } catch (error) {
      if (!request.signal.aborted) Toast.error(error.message || '打包失败，请重试');
    } finally {
      if (running.current === request) {
        running.current = null;
        setTask(null);
      }
    }
  }
  return [task, start];
}
