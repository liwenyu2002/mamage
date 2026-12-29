import deferredDialog from './ui/deferredDialog';

export const AlbumPhotoTransferDialog = deferredDialog(
  () => import(/* webpackChunkName: "album-transfer" */ './AlbumPhotoTransferDialog'), '转存照片');
export const FindMeModal = deferredDialog(
  () => import(/* webpackChunkName: "album-find-me" */ './FindMeModal'), '拍照找我');
