export const VIDEO_EXTENSION_PATTERN = '[.](mp4|m4v|mov|webm|ogv|ogg|mkv|avi|mts|m2ts|3gp)$';
const videoPath = new RegExp(VIDEO_EXTENSION_PATTERN, 'i');

export const IMAGE_EXTENSION_PATTERN = '[.](jpe?g|png|webp|gif|avif|heic|heif|bmp|tiff?|svg|ico|jxl|apng)$';
const imagePath = new RegExp(IMAGE_EXTENSION_PATTERN, 'i');

export function isImageUrl(url) {
  const raw = typeof url === 'string' ? url.trim() : '';
  return /^data:image\//i.test(raw) || imagePath.test(raw.split(/[?#]/, 1)[0]);
}

export function getMediaKind(item) {
  if (!item) return 'image';
  if (typeof item === 'object') {
    if ([item.playbackUrl, item.playback_url, item.playbackSrc].some(value => typeof value === 'string' && value.trim() && !isImageUrl(value))) return 'video';
    const hints = [item.mediaType, item.media_type, item.kind, item.fileType, item.type,
      item.mimeType, item.mime_type, item.contentType, item.content_type];
    if (hints.some(hint => /^video(?:$|[/-])/i.test(String(hint || '').trim()))) return 'video';
  }
  const url = typeof item === 'string' ? item : item.url || item.originalSrc || item.originalUrl
    || item.fullUrl || item.cosUrl || item.src || item.fileUrl || item.publicDownloadUrl
    || item.playbackUrl || item.playback_url || item.playbackSrc || item.thumbUrl || item.thumbSrc || '';
  return videoPath.test(String(url).trim().split(/[?#]/, 1)[0]) ? 'video' : 'image';
}
