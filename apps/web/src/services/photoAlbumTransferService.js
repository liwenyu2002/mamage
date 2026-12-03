import { ALBUM_TRANSFER_LIMIT } from '../../../server/lib/editor_shared/albumTransferBatch.mjs';
import { workspaceHeaders } from '../utils/workspaceHeaders.mjs';
import { request } from './request';
import { getMediaKind, getPhotoId } from '../utils/photoMedia';

export function prepareAlbumPhotoSelection(items) {
  const labels = new Map();
  let ignoredCount = 0;
  for (const item of items) {
    const photoId = getPhotoId(item);
    if (photoId && getMediaKind(item) === 'image') labels.set(photoId, item.title || item.originalFilename || item.name || '');
    else ignoredCount += 1;
  }
  return { photoIds: [...labels.keys()], photoLabels: Object.fromEntries(labels), ignoredCount };
}

export const listAlbumPhotoTransferTargets = ({ photoIds, unitId, signal }) =>
  request('/api/photos/album-transfer-targets', {
    data: { photoIds: photoIds.join(','), sourceAvailability: 1 }, headers: workspaceHeaders(unitId), signal, retryGateway: true
  });

export const submitAlbumPhotoTransfer = ({ photoIds, unitId, mode, targetProjectId, clientRequestId }) =>
  request('/api/photos/album-transfer', {
    method: 'POST', data: { photoIds, targetProjectId, mode, clientRequestId }, headers: workspaceHeaders(unitId)
  });

const transferErrors = {
  INVALID_PHOTO_IDS: '选中的照片无法识别，请重新选择。',
  PHOTO_NOT_FOUND: '有照片已不存在或无权访问，请重新选择。',
  PHOTO_DELETE_FORBIDDEN: '你不能移走这些照片，可以改为复制。',
  ALBUM_TRANSFER_FORBIDDEN: '你没有当前部门的上传权限。',
  ALBUM_TRANSFER_MOVE_FORBIDDEN: '只可移动当前部门内有权限移除的照片。',
  ALBUM_TRANSFER_TARGET_UNAVAILABLE: '目标相册已删除、归档或没有编辑权限，请重新选择。',
  ALBUM_TRANSFER_SAME_ALBUM: '目标相册不能与原相册相同。',
  ALBUM_TRANSFER_REQUEST_CONFLICT: '本次操作的内容已改变，请关闭后重新选择照片。',
  ALBUM_TRANSFER_LIMIT: `每次最多操作 ${ALBUM_TRANSFER_LIMIT} 张照片，请分批处理。`,
  ALBUM_TRANSFER_PHOTOS_ONLY: '此操作只支持照片，不支持视频。',
  ALBUM_TRANSFER_PHOTO_SHARED: '有照片已单独分享，撤销这些分享后才可跨部门移动，也可以改为复制。',
  COPY_IN_PROGRESS: '有照片正在处理其他复制任务，请稍后重试。',
  ALBUM_TRANSFER_SOURCE_CHANGED: '有照片刚刚被编辑、移动或删除，请刷新后重选。',
  ALBUM_TRANSFER_SOURCE_UNAVAILABLE: '有照片不在当前图片存储中，无法复制。',
  ALBUM_TRANSFER_STORAGE_ERROR: '图片存储暂时不可用，本次没有改变相册。请稍后重试。'
};

export function albumPhotoTransferError(error) {
  return transferErrors[error?.message] || (error?.status === 401 ? '登录已过期，请重新登录。'
    : error?.status === 403 ? '没有操作权限。' : '操作未能完成，请检查相册后重试。');
}
