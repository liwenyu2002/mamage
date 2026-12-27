import React from 'react';
import deferredDialog from './ui/deferredDialog';

export const NewsPhotoMaterials = React.createContext(undefined);

const DeferredNewsPhotoPicker = deferredDialog(
  () => import(/* webpackChunkName: "news-photo-picker" */ './NewsPhotoPicker'), '选择活动照片');
export function NewsPhotoPicker({ materialPhotos, ...props }) {
  const materials = React.useContext(NewsPhotoMaterials);
  return <DeferredNewsPhotoPicker {...props} materialPhotos={materialPhotos ?? materials} />;
}
export const NewsResultComparison = deferredDialog(
  () => import(/* webpackChunkName: "news-result-comparison" */ './NewsResultComparison'), '对照生成稿');
