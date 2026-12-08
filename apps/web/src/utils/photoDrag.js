import { getMediaKind, getMediaThumbnail, getOriginalFilename, getPhotoRecordId } from './photoMedia';
import { extractFaceNames } from './photoPeople';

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
export function photoThumbnailDragProps(photo, { projectId, projectTitle } = {}) {
  const id = getPhotoRecordId(photo);
  const url = photo?.originalSrc || photo?.url || photo?.playbackUrl || photo?.thumbSrc || photo?.thumbUrl;
  if (!id || !url) return { draggable: false };

  return {
    draggable: true,
    onDragStart(event) {
      writeDraggedPhotos(event.dataTransfer, [{
        id, url, thumbSrc: getMediaThumbnail(photo) || photo.thumbSrc,
        originalFilename: getOriginalFilename(photo), title: photo.title,
        description: photo.description ?? photo.caption, tags: photo.tags ?? photo.tagList,
        mediaType: getMediaKind(photo), mimeType: photo.mimeType,
        projectId: photo.projectId || photo.project_id || projectId,
        projectTitle: photo.projectTitle || photo.projectName || projectTitle,
        eventDate: photo.eventDate, photographerId: photo.photographerId || photo.photographer_id,
        photographerName: photo.photographerName || photo.photographer_name, faceNames: extractFaceNames(photo),
      }]);
      window.dispatchEvent(new Event('mamage-photo-drag-start'));
    },
    onDragEnd() {
      window.dispatchEvent(new Event('mamage-photo-drag-end'));
    },
  };
}
