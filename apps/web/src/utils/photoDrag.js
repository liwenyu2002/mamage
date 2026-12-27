import { getMediaKind, getMediaThumbnail, getOriginalFilename, getPhotoRecordId } from './photoMedia';
import { extractFaceNames } from './photoPeople';
import { getStationScopeKey, subscribe as subscribeStation } from '../services/transferStore';
import { getToken, subscribeSessionChange, tabWorkspaceHeaders } from '../services/sessionToken';

export const PHOTO_DRAG_TYPE = 'application/x-mamage-photo';
export const STATION_PHOTO_DRAG_TYPE = 'application/x-mamage-station-photos';
export const PHOTO_DRAG_SCOPE_TYPE = 'application/x-mamage-photo-scope-v1';

export function captureStationDragScope(workspaceId) {
  const bucket = getStationScopeKey();
  if (!bucket) return null;
  const token = getToken();
  const binding = tabWorkspaceHeaders(token);
  const tabUnit = binding?.['x-mamage-unit-id'];
  // The account-wide fixture API has no unit in its bucket. Include the
  // live tab binding even in that case, so two groups never share a drag scope.
  const accountWide = /^photo-transfer-selection:\d+$/.test(bucket);
  if (!token && !accountWide) return null;
  const bucketUnit = accountWide ? undefined : bucket.split(':').at(-1);
  const unit = tabUnit ?? bucketUnit;
  if ((tabUnit && bucketUnit && tabUnit !== bucketUnit) ||
      (unit && workspaceId !== undefined && unit !== String(workspaceId ?? 'legacy'))) return null;

  return {
    key: JSON.stringify([bucket, unit ?? null]),
    acceptsLegacy: accountWide && (!unit || unit === 'legacy') && workspaceId == null,
    isCurrent: () => getStationScopeKey() === bucket && getToken() === token && tabWorkspaceHeaders(token) === binding,
  };
}

export function writeStationPhotoDrag(transfer, source) {
  transfer.effectAllowed = 'copy';
  transfer.setData(STATION_PHOTO_DRAG_TYPE, String(source));
  transfer.setData(PHOTO_DRAG_SCOPE_TYPE, captureStationDragScope()?.key ?? '');
}

export function watchStationDragScope(scope, controller) {
  const check = () => { if (!scope.isCurrent()) controller.abort(); };
  const stopStation = subscribeStation(check);
  const stopSession = subscribeSessionChange(check);
  return () => { stopStation(); stopSession(); };
}

export function readStationPhotoDrag(transfer, scope = captureStationDragScope()) {
  if (!scope?.isCurrent() || !hasDragType(transfer, STATION_PHOTO_DRAG_TYPE)) return null;
  if (hasDragType(transfer, PHOTO_DRAG_SCOPE_TYPE)) {
    if (transfer.getData(PHOTO_DRAG_SCOPE_TYPE) !== scope.key) return null;
  } else if (!scope.acceptsLegacy) return null;
  const source = transfer.getData(STATION_PHOTO_DRAG_TYPE);
  return source === 'all' || (/^[1-9]\d*$/.test(source) && Number.isSafeInteger(Number(source))) ? source : null;
}

export function hasDragType(transfer, type) {
  return Array.from(transfer?.types || []).includes(type);
}

export function isExternalFileDrag(transfer) {
  return !hasDragType(transfer, PHOTO_DRAG_TYPE) && !hasDragType(transfer, STATION_PHOTO_DRAG_TYPE)
    && (hasDragType(transfer, 'Files') || Boolean(transfer?.files?.length));
}

export function readDraggedPhotos(transfer) {
  try {
    if (hasDragType(transfer, STATION_PHOTO_DRAG_TYPE) && !readStationPhotoDrag(transfer)) return [];
    if (hasDragType(transfer, PHOTO_DRAG_SCOPE_TYPE) &&
        transfer.getData(PHOTO_DRAG_SCOPE_TYPE) !== captureStationDragScope()?.key) return [];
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
  const scope = captureStationDragScope();
  if (scope || getStationScopeKey()) transfer.setData(PHOTO_DRAG_SCOPE_TYPE, scope?.key ?? '');
  transfer.setData('application/json', json);
  transfer.setData('text/plain', items.map(item => item.url).filter(Boolean).join('\n'));
}
const thumbnailTransferUrl = photo => photo?.originalSrc || photo?.url || photo?.playbackUrl || photo?.thumbSrc || photo?.thumbUrl;
export const hasTransferableThumbnail = photo => Boolean(getPhotoRecordId(photo) && thumbnailTransferUrl(photo));

export function photoThumbnailTransferItem(photo, { projectId, projectTitle } = {}) {
  const id = getPhotoRecordId(photo);
  const url = thumbnailTransferUrl(photo);
  if (!id || !url) return null;
  return {
    id, url, thumbSrc: getMediaThumbnail(photo) || photo.thumbSrc,
    originalFilename: getOriginalFilename(photo), title: photo.title,
    description: photo.description ?? photo.caption, tags: photo.tags ?? photo.tagList,
    mediaType: getMediaKind(photo), mimeType: photo.mimeType,
    projectId: photo.projectId || photo.project_id || projectId,
    projectTitle: photo.projectTitle || photo.projectName || projectTitle,
    eventDate: photo.eventDate, photographerId: photo.photographerId || photo.photographer_id,
    photographerName: photo.photographerName || photo.photographer_name, faceNames: extractFaceNames(photo),
  };
}

export function photoThumbnailDragProps(photo, album) {
  if (!hasTransferableThumbnail(photo)) return { draggable: false };
  return {
    draggable: true,
    onDragStart(event) {
      writeDraggedPhotos(event.dataTransfer, [photoThumbnailTransferItem(photo, album)]);
      window.dispatchEvent(new Event('mamage-photo-drag-start'));
    },
    onDragEnd() {
      window.dispatchEvent(new Event('mamage-photo-drag-end'));
    },
  };
}
