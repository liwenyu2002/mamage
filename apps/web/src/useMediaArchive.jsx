import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Modal, Toast } from './ui';
import { assertCurrentSession, getToken, tabWorkspaceHeaders } from './services/sessionToken';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';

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
    onProgress({ done, total, label }) {
      if (controller.signal.aborted || !(total || label)) return;
      count = label || `${done}/${total}`;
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
  const [editorToken] = useState(getToken);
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
      const checkScope = () => {
        assertCurrentSession(token);
        if (workspace !== tabWorkspaceHeaders(token)) throw new Error('工作空间已切换，请重新打包');
      };
      checkScope();
      const designed = platform === 'xiaohongshu' && data.xhsPages !== undefined;
      // The note's owner was supplied by the editor. Do not open their local
      // files if another tab changed accounts before the click.
      if (designed) assertCurrentSession(editorToken);
      const withText = platform === 'xiaohongshu' || platform === 'weibo';
      if (!withText && !data.photos?.length) return Toast.warning('当前内容没有可下载的图片');
      const download = withText ? delivery.downloadMediaDelivery : delivery.downloadImagePack;
      const onLargePack = async plan => {
        if (request.signal.aborted) return;
        checkScope();
        if (withText) {
          request.onProgress({ label: '待确认' });
          const approved = await new Promise(resolve => Modal.confirm({
            title: '照片较大，交给图库打包？',
            content: `将本次选择的 ${plan.articlePack.placements.length} 张照片编号和文案发送到校内图库，按当前顺序生成一次性下载包。不会发布到平台。`,
            signal: request.signal, okText: '交给图库打包', onOk: () => resolve(true), onCancel: () => resolve(false),
          }));
          if (!approved) return;
        }
        request.onProgress({ label: '准备下载' });
        const { startNativeZipDownload } = await import('./services/zipDownload');
        if (request.signal.aborted) return;
        checkScope();
        await startNativeZipDownload({
          ...plan, signal: request.signal, token, headers: workspaceHeaders(workspaceId),
        });
        if (!request.signal.aborted) Toast.success('已交给浏览器下载，可在下载列表查看进度');
      };
      const count = await download({ ...data, platform, workspaceId, signal: request.signal, onProgress: request.onProgress, onLargePack });
      if (count != null && !request.signal.aborted) Toast.success(designed ? `已打包文案和 ${count} 页笔记`
        : withText ? (count ? `已打包文案和 ${count} 张照片` : '已打包文案')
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
