import deferredDialog from './ui/deferredDialog';

export const AlbumArticleReader = deferredDialog(
  () => import(/* webpackChunkName: "album-article-reader" */ './AlbumArticleReader'), '文章阅读');
export const ActivityLookup = deferredDialog(
  () => import(/* webpackChunkName: "activity-lookup" */ './ActivityLookup'), '取用活动资料');
