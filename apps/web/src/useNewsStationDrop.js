import React from 'react';
import { Toast } from './ui';
import { getAll, getMediaKind, canDragStationPhotos } from './services/transferStore';
import { readableStationPhotos, STATION_PHOTO_BATCH_SIZE } from './services/newsStationPhotos';
import { captureStationDragScope, hasDragType, readStationPhotoDrag, STATION_PHOTO_DRAG_TYPE, watchStationDragScope } from './utils/photoDrag';
import { mergeNewsPhotos, NEWS_PHOTO_LIMIT } from './utils/newsPhotoSelection';

export default function useNewsStationDrop({ workspaceId, selectedPhotos, disabled, maxPhotos = NEWS_PHOTO_LIMIT, onAccept, onFiles }) {
  const limit = Math.max(0, Math.min(NEWS_PHOTO_LIMIT, Math.trunc(maxPhotos) || 0));
  const operation = React.useRef(null);
  const [checking, setChecking] = React.useState(false);
  const [over, setOver] = React.useState(false);

  React.useEffect(() => {
    if (!over) return;
    const clear = () => setOver(false);
    window.addEventListener('dragend', clear);
    return () => window.removeEventListener('dragend', clear);
  }, [over]);

  // Editing social copy rebuilds the photo array and the callback that owns the draft.
  const latest = React.useRef({ selectedPhotos, onAccept });
  React.useLayoutEffect(() => {
    latest.current = { selectedPhotos, onAccept };
  }, [selectedPhotos, onAccept]);

  // Keep the drop across text edits and URL renewals, but not a new order or editor.
  const photoOrder = selectedPhotos.map(photo => photo.id).join(',');
  React.useLayoutEffect(() => {
    setChecking(false);
    setOver(false);
    return () => {
      operation.current?.abort();
      operation.current = null;
    };
  }, [workspaceId, photoOrder, disabled, limit]);

  const accepts = event => !disabled && canDragStationPhotos() && hasDragType(event.dataTransfer, STATION_PHOTO_DRAG_TYPE);
  const isFileDrop = event => onFiles && hasDragType(event.dataTransfer, 'Files') &&
    !hasDragType(event.dataTransfer, STATION_PHOTO_DRAG_TYPE);
  const onDrop = async event => {
    setOver(false);
    if (isFileDrop(event)) {
      event.preventDefault();
      if (!disabled && !operation.current) return onFiles([...event.dataTransfer.files]);
      return;
    }
    if (!accepts(event)) return;
    event.preventDefault();
    const scope = captureStationDragScope(workspaceId);
    const source = readStationPhotoDrag(event.dataTransfer, scope);
    if (!source) { Toast.info('请从当前小组的中转站重新拖入照片'); return; }
    if (operation.current) { Toast.info('正在核对上一批照片'); return; }
    const remaining = limit - selectedPhotos.length;
    if (remaining <= 0) { Toast.info(limit ? `最多添加 ${limit} 张照片` : '已达上限，无法再添加照片'); return; }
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
      const additions = [];
      for (let i = 0; i < candidates.length && additions.length < remaining; i += STATION_PHOTO_BATCH_SIZE) {
        const batch = candidates.slice(i, i + STATION_PHOTO_BATCH_SIZE);
        const readable = await readableStationPhotos(batch, {
          workspaceId, signal: controller.signal, requireScopedProjection: true,
        });
        if (!isCurrent()) return;
        additions.push(...readable.slice(0, remaining - additions.length));
      }
      const current = latest.current;
      const next = mergeNewsPhotos(current.selectedPhotos, additions);
      const added = next.length - current.selectedPhotos.length;
      if (!added) { Toast.info('当前小组没有可用的新照片'); return; }
      if (current.onAccept(next) === false) return;
      Toast.success(`已添加 ${added} 张活动照片${next.length === limit ? '，已达上限' : ''}`);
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
        if (isFileDrop(event)) {
          event.preventDefault();
          const ready = !disabled && !operation.current;
          event.dataTransfer.dropEffect = ready ? 'copy' : 'none';
          setOver(ready);
          return;
        }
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
