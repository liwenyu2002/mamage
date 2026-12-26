import { useMediaArchive } from '../useMediaArchive';

export function useNewsImageDownload(workspaceId) {
  const [task, start] = useMediaArchive(workspaceId, 'wechat_article');
  function download(source, baseName, photoIdFor) {
    return start(async () => {
      if (typeof source !== 'string') return { baseName, photos: source };
      const { listRawPhotos } = await import('./docModel');
      const placements = listRawPhotos(source);
      const photos = photoIdFor
        ? placements.map(photo => ({ ...photo, photoId: photoIdFor(photo.url) })) : placements;
      return { baseName, photos };
    });
  }
  return [task, download];
}
