import deferredDialog from './ui/deferredDialog';

export const NewsPhotoPicker = deferredDialog(
  () => import(/* webpackChunkName: "news-photo-picker" */ './NewsPhotoPicker'), '选择活动照片');
export const NewsResultComparison = deferredDialog(
  () => import(/* webpackChunkName: "news-result-comparison" */ './NewsResultComparison'), '对照生成稿');
