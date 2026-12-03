export const PHOTO_DRAG_TYPE = 'application/x-mamage-photo';
export const STATION_PHOTO_DRAG_TYPE = 'application/x-mamage-station-photos';

export function hasDragType(transfer, type) {
  return Array.from(transfer?.types || []).includes(type);
}

export function isExternalFileDrag(transfer) {
  return !hasDragType(transfer, PHOTO_DRAG_TYPE) && !hasDragType(transfer, STATION_PHOTO_DRAG_TYPE)
    && (hasDragType(transfer, 'Files') || Boolean(transfer?.files?.length));
}

export function readDraggedPhotos(transfer) {
  try {
    const raw = transfer.getData(PHOTO_DRAG_TYPE) || transfer.getData('application/json');
    const value = raw && JSON.parse(raw);
    return (Array.isArray(value) ? value : [value]).filter(item => item && typeof item === 'object');
  } catch {
    return [];
  }
}

export function writeDraggedPhotos(transfer, items) {
  const json = JSON.stringify(items.length === 1 ? items[0] : items);
  transfer.effectAllowed = 'copy';
  transfer.setData(PHOTO_DRAG_TYPE, json);
  transfer.setData('application/json', json);
  transfer.setData('text/plain', items.map(item => item.url).filter(Boolean).join('\n'));
}
