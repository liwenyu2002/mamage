import { getMediaKind, isImageUrl } from '../../../server/lib/editor_shared/mediaKind.mjs';

export function pickProjectPreviewSrc(item) {
  if (!item) return null;
  if (typeof item === 'string') return getMediaKind(item) === 'video' ? null : item;
  const thumbnail = item.thumbSrc || item.thumbUrl || item.fullThumbUrl || item.thumbnail || item.thumb || item.coverThumbUrl;
  const original = item.url || item.fileUrl || item.imageUrl || item.fullUrl;
  const video = getMediaKind(item) === 'video';
  return [thumbnail, item.coverUrl, original].find(src => typeof src === 'string' && src && getMediaKind(src) !== 'video'
    && (!video || src !== original || isImageUrl(src))) || null;
}

export function projectPreviewSourceKey(src) {
  if (!src) return '';
  // Ignore renewed access signatures, but keep query parameters on other image URLs.
  try {
    const url = new URL(src, 'http://preview.local');
    if (url.pathname.startsWith('/api/image/')) return url.pathname;
  } catch (error) { /* Compare malformed/legacy URLs without rewriting them. */ }
  return String(src);
}

export function findProjectPreviewPhotoId(src, items, resolveSource = value => value) {
  const key = projectPreviewSourceKey(src);
  if (!key) return null;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const id = item.id ?? item.photoId ?? item.photo_id;
    if (id == null || String(id).trim() === '') continue;
    const sources = [pickProjectPreviewSrc(item), item.url, item.originalSrc, item.fullThumbUrl];
    if (sources.some(value => value && projectPreviewSourceKey(resolveSource(value)) === key)) return String(id);
  }
  return null;
}

export function findProjectPreviewIndex(items, { photoId, src }, resolveSource = value => value) {
  const id = photoId == null ? '' : String(photoId).trim();
  if (id) return items.findIndex(item => String(item?.id ?? item?.photoId ?? item?.photo_id ?? '') === id);
  const key = projectPreviewSourceKey(src);
  if (!key) return -1;
  return items.findIndex(item => [pickProjectPreviewSrc(item), item?.url, item?.originalSrc]
    .some(value => value && projectPreviewSourceKey(resolveSource(value)) === key));
}

export function normalizeProjectCards(projectResult, resolveSource) {
  return projectResult.list.map((project) => {
    const id = project?.id ?? project?.projectId ?? project?._id;
    const title = project?.title ?? project?.projectName ?? project?.name ?? 'Untitled Project';
    const subtitle = project?.subtitle ?? project?.tagline ?? project?.category ?? '';
    const description = project?.description ?? project?.intro ?? '';
    const date = project?.date ?? project?.shootDate ?? project?.updatedAt ?? project?.createdAt ?? '';
    const startDate = project?.eventDate ?? project?.startDate ?? project?.date ?? project?.shootDate ?? null;
    const createdAt = project?.createdAt ?? project?.created_at ?? project?.updatedAt ?? null;
    const updatedAt = project?.updatedAt ?? project?.updated_at ?? project?.modifiedAt ?? project?.modified_at ?? null;
    const baseImages = Array.isArray(project?.previewImages) ? project.previewImages
      : Array.isArray(project?.images) ? project.images : [];
    const normalizedImages = baseImages.map(pickProjectPreviewSrc).filter(Boolean).map(resolveSource);
    const resolvedCover = [project?.coverThumbUrl, project?.coverUrl, project?.cover]
      .map(pickProjectPreviewSrc).map(resolveSource).find(Boolean) || normalizedImages[0] || null;
    const resolvedThumbnails = [...new Set(normalizedImages)].filter(src => src !== resolvedCover).slice(0, 6);
    const count = project?.photoCount ?? (Array.isArray(project?.photoIds) ? project.photoIds.length : undefined) ?? project?.count ?? normalizedImages.length;
    const shareLineage = Array.isArray(project?.meta?.shareLineage) ? project.meta.shareLineage : [];
    const lastShare = shareLineage[shareLineage.length - 1];
    const originLabel = [lastShare?.organizationName, lastShare?.unitName].filter(Boolean).join(' / ');

    return {
      id,
      title,
      subtitle,
      description,
      originLabel,
      date,
      startDate,
      createdAt,
      updatedAt,
      count,
      images: normalizedImages,
      cover: resolvedCover,
      coverSrc: resolvedCover,
      thumbnails: resolvedThumbnails,
      previewPhotos: baseImages,
      ...(projectResult.compact && {
        previewSeeded: Array.isArray(project?.previewImages), allowLegacyPreviewFallback: false,
        previewVersion: projectResult.version,
      }),
    };
  }).filter((project) => project.id != null);
}
