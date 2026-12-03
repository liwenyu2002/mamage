import { useCallback, useRef, useState } from 'react';
import useAlbumSortLayout from './useAlbumSortLayout';

const ORDER_DRAG_TYPE = 'application/x-mamage-album-order';
const ARROW_STEPS = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };

export default function useAlbumOrderDrag() {
  const { startLayout, finishLayout, previewLayout, slotAt } = useAlbumSortLayout();
  const [source, setSource] = useState(null);
  const [target, setTarget] = useState(null);
  const sourceRef = useRef(null);
  const targetRef = useRef(null);

  const finish = useCallback(() => {
    finishLayout();
    sourceRef.current = null;
    targetRef.current = null;
    setSource(null);
    setTarget(null);
  }, [finishLayout]);

  function preview(next) {
    const previous = targetRef.current;
    if (previous?.id === next?.id && previous?.position === next?.position) return;
    previewLayout(sourceRef.current?.id, next);
    targetRef.current = next;
    setTarget(next);
  }

  function handleProps(list, id, albumDrag, onEnd, moveOne) {
    return {
      ...albumDrag,
      draggable: true,
      title: '拖拽调整顺序',
      'aria-keyshortcuts': 'Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown',
      onDragStart(event) {
        if (albumDrag) albumDrag.onDragStart(event);
        else event.stopPropagation();
        const next = { list, id };
        event.dataTransfer.setData(ORDER_DRAG_TYPE, JSON.stringify(next));
        if (!albumDrag) event.dataTransfer.setData('text/plain', id);
        event.dataTransfer.effectAllowed = albumDrag ? 'copyMove' : 'move';
        startLayout(event, list);
        sourceRef.current = next;
        setSource(next);
      },
      onDragEnd: onEnd,
      onKeyDown(event) {
        const step = ARROW_STEPS[event.key];
        if (!event.altKey || !step) return;
        event.preventDefault();
        event.stopPropagation();
        moveOne(list, id, step);
      }
    };
  }

  function rowProps(list, id, folderDrop) {
    // A pin's inner button identifies the folder. Collection cards own their folder attributes.
    const { onDragEnter, onDragOver, onDragLeave, onDrop } = folderDrop || {};
    return {
      ...(list === 'collections' ? folderDrop : { onDragEnter, onDragOver, onDragLeave, onDrop }),
      'data-sort-list': list,
      'data-sort-id': id,
      'data-sort-active': source?.list === list,
      'data-sort-dragging': source?.list === list && source.id === id,
      'data-sort-position': target?.list === list && target.id === id ? target.position : undefined
    };
  }

  function listProps(list, { folderDrop, clearFolder, onEnd, reorder }) {
    function hitAt(event) {
      const current = sourceRef.current;
      if (current?.list !== list || !Array.from(event.dataTransfer.types).includes(ORDER_DRAG_TYPE)) return null;
      // Measure against the original slots while cards animate into the preview order.
      const hit = slotAt(event, list);
      if (!hit) return null;
      const { id } = hit.slot;
      const { fraction } = hit;
      if (fraction > 0.22 && fraction < 0.78) {
        const groupId = list === 'collections' ? id : id.startsWith('group:') ? id.slice(6) : null;
        const folder = groupId && folderDrop(event, groupId);
        if (folder) return { folder };
      }
      return { list, id, position: current.id === id ? 'self' : fraction < 0.5 ? 'before' : 'after' };
    }

    function hover(event) {
      const hit = hitAt(event);
      if (!hit) return;
      if (hit.folder) return hit.folder.onDragOver(event);
      event.preventDefault();
      event.stopPropagation();
      clearFolder();
      event.dataTransfer.dropEffect = 'move';
      preview(hit.position === 'self' ? null : hit);
    }

    return {
      onDragEnterCapture: hover,
      onDragOverCapture: hover,
      onDragLeave(event) {
        if (sourceRef.current?.list !== list || (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX >= bounds.left && event.clientX <= bounds.right && event.clientY >= bounds.top && event.clientY <= bounds.bottom) return;
        preview(null);
        clearFolder();
      },
      onDropCapture(event) {
        const hit = hitAt(event);
        if (!hit) return;
        if (hit.folder) return hit.folder.onDrop(event);
        event.preventDefault();
        event.stopPropagation();
        const current = sourceRef.current;
        const matches = event.dataTransfer.getData(ORDER_DRAG_TYPE) === JSON.stringify(current);
        onEnd();
        if (matches && hit.position !== 'self') reorder(list, current.id, hit.id, hit.position);
      }
    };
  }

  return { source, finish, clearTarget: () => preview(null), handleProps, rowProps, listProps };
}
