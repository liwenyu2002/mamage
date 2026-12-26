import React from 'react';
import { Toast } from './ui';
import { getAll, getMediaKind, canDragStationPhotos } from './services/transferStore';
import { readableStationPhotos, STATION_PHOTO_BATCH_SIZE } from './services/newsStationPhotos';
import { captureStationDragScope, hasDragType, readStationPhotoDrag, STATION_PHOTO_DRAG_TYPE, watchStationDragScope } from './utils/photoDrag';
import { mergeNewsPhotos, NEWS_PHOTO_LIMIT } from './utils/newsPhotoSelection';

export default function useNewsStationDrop({ workspaceId, selectedPhotos, disabled, onAccept }) {
  const operation = React.useRef(null);
  const [checking, setChecking] = React.useState(false);
  const [over, setOver] = React.useState(false);

  React.useEffect(() => {
    if (!over) return;
    const clear = () => setOver(false);
    window.addEventListener('dragend', clear);
    return () => window.removeEventListener('dragend', clear);
  }, [over]);

  // A new selection, editor switch or open picker takes precedence over an outstanding drop.
  React.useLayoutEffect(() => {
    setChecking(false);
    setOver(false);
    return () => {
      operation.current?.abort();
      operation.current = null;
    };
  }, [workspaceId, selectedPhotos, disabled]);

  const accepts = event => !disabled && canDragStationPhotos() && hasDragType(event.dataTransfer, STATION_PHOTO_DRAG_TYPE);
  const onDrop = async event => {
    setOver(false);
    if (!accepts(event)) return;
    event.preventDefault();
    const scope = captureStationDragScope(workspaceId);
    const source = readStationPhotoDrag(event.dataTransfer, scope);
    if (!source) { Toast.info('请从当前小组的中转站重新拖入照片'); return; }
    if (operation.current) { Toast.info('正在核对上一批照片'); return; }
    if (selectedPhotos.length >= NEWS_PHOTO_LIMIT) { Toast.info(`最多添加 ${NEWS_PHOTO_LIMIT} 张照片`); return; }
    const existing = new Set(selectedPhotos.map(photo => String(photo.id)));
    const candidates = getAll().filter(photo => getMediaKind(photo) === 'image' && !existing.has(String(photo.id))
      && (source === 'all' || String(photo.id) === source));
    if (!candidates.length) { Toast.info('没有新的活动照片可添加'); return; }

    const controller = new AbortController();
    operation.current = controller;
    const stopWatching = watchStationDragScope(scope, controller);
    const isCurrent = () => operation.current === controller && !controller.signal.aborted && scope.isCurrent();
    setChecking(true);
    try {
      let next = selectedPhotos;
      for (let i = 0; i < candidates.length && next.length < NEWS_PHOTO_LIMIT; i += STATION_PHOTO_BATCH_SIZE) {
        const batch = candidates.slice(i, i + STATION_PHOTO_BATCH_SIZE);
        const readable = await readableStationPhotos(batch, { workspaceId, signal: controller.signal });
        if (!isCurrent()) return;
        next = mergeNewsPhotos(next, readable);
      }
      const added = next.length - selectedPhotos.length;
      if (!added) { Toast.info('当前小组没有可用的新照片'); return; }
      onAccept(next);
      Toast.success(`已添加 ${added} 张活动照片${next.length === NEWS_PHOTO_LIMIT ? '，已达上限' : ''}`);
    } catch {
      if (isCurrent()) Toast.warning('暂时无法核对中转站照片，请重试');
    } finally {
      stopWatching();
      if (operation.current === controller) { operation.current = null; setChecking(false); }
    }
  };

  return {
    checking,
    dropProps: {
      'data-photo-drag-over': over || undefined,
      onDragOver(event) {
        if (!accepts(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setOver(true);
      },
      onDragLeave(event) {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setOver(false);
      },
      onDrop,
    },
  };
}
