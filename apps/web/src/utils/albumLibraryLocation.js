export function albumLibraryLocation(location, { folderId, view, shareId, sharedPath } = {}) {
  const url = new URL(location);
  for (const param of ['projectId', 'folder', 'view', 'q', 'sharedFolder', 'sharedPath',
    'photoId', 'focusPhotoId', 'previewId', 'upload', 'unitId']) url.searchParams.delete(param);
  if (shareId) {
    url.searchParams.set('sharedFolder', shareId);
  } else {
    if (folderId && folderId !== 'all') url.searchParams.set('folder', folderId);
    if (view && view !== 'all') url.searchParams.set('view', view);
  }
  if (sharedPath) url.searchParams.set('sharedPath', sharedPath);
  return url.pathname + url.search + url.hash;
}

export function sharedFolderLocation(location, shareId, folderId, rootId) {
  return albumLibraryLocation(location, { shareId, sharedPath: folderId === rootId ? null : folderId });
}
