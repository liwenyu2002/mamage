export const VIDEO_EXTENSION_PATTERN = '[.](mp4|m4v|mov|webm|ogv|ogg|mkv|avi|mts|m2ts|3gp)$';
const videoPath = new RegExp(VIDEO_EXTENSION_PATTERN, 'i');

export const IMAGE_EXTENSION_PATTERN = '[.](jpe?g|png|webp|gif|avif|heic|heif|bmp|tiff?|svg|ico|jxl|apng)$';
const imagePath = new RegExp(IMAGE_EXTENSION_PATTERN, 'i');

export function mediaPath(value) {
  return String(value || '').trim().split(/[?#]/, 1)[0];
}

export function isImageUrl(url) {
  const raw = typeof url === 'string' ? url.trim() : '';
  return /^data:image\//i.test(raw) || imagePath.test(mediaPath(raw));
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
  return videoPath.test(mediaPath(url)) ? 'video' : 'image';
}

// Gallery rows can store a poster in the original column alongside the playable file.
export function videoFileSource(original, playback) {
  const url = String(original || '').trim();
  if (url && !isImageUrl(url)) return { url, variant: 'original' };
  const proxy = String(playback || '').trim();
  return proxy && !isImageUrl(proxy) ? { url: proxy, variant: 'playback' } : null;
}

export function mediaFileExtension(url, fallback = '') {
  try {
    const path = new URL(url, 'http://media.local').pathname;
    return path.match(/\.[a-z0-9]{2,8}$/i)?.[0].toLowerCase() || fallback;
  } catch { return fallback; }
}

// Leave room for the ID, playback qualifier and extension on byte-limited filesystems.
export function albumDownloadBase(item, index, project) {
  const title = item?.title || item?.name;
  const video = getMediaKind(item) === 'video';
  const parts = video ? [project?.name || project?.title, item?.timelineSectionName, title] : [title];
  const clean = parts.filter(Boolean).map(value =>
    String(value).trim().replace(imagePath, '').replace(videoPath, '').replace(/[\p{Cc}\\/:*?"<>|]/gu, '_'));
  const name = [...new Set(clean)].filter(Boolean).join('_').replace(/^[. ]+|[. ]+$/g, '');
  const { read } = new globalThis.TextEncoder().encodeInto(name, new Uint8Array(180));
  const stem = name.slice(0, read).replace(/[. ]+$/, '');
  if (video) return `${stem || 'MaMage_video'}_${item?.id || index + 1}`;
  return stem || `photo-${item?.id || index + 1}`;
}

export function mediaDownloadName(base, file, fallback = '') {
  return base + (file.variant === 'playback' ? '_播放版' : '') + mediaFileExtension(file.url, fallback);
}

export function countMediaItems(items = []) {
  let videos = 0;
  for (const item of items) if (getMediaKind(item) === 'video') videos++;
  return { videos, photos: items.length - videos };
}
