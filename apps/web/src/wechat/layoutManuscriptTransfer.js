import { articleImages, changeArticleBlock } from '../utils/newsArticle';
import { indexArticlePhotoReferences } from '../utils/newsPhotoSelection';
import { getMediaKind, getPhotoId, parsePhotoId } from '../utils/photoMedia';
import { layoutToMarkdown } from '../utils/wechatWorkflow';
import { isPlaceholderImage } from './imagePlaceholders';
import { BUILTIN_BLOCKS_BY_ID } from './themes';

function prepareLayout({ doc, sourceDocument }) {
  const unavailable = message => ({ markdownText: '', photos: [], message });
  if (doc.some(block => block?.kind === 'raw' || block?.galleryTemplate ||
    (block?.blockId && !isBuiltinBlock(block.blockId)) || /<(?:img|svg|video|table)\b/i.test(block?.html || ''))) {
    return unavailable('排版含复杂内容，无法完整转稿。可从排版稿复制所需内容。');
  }
  const sourcePhotos = Array.isArray(sourceDocument?.photos) ? sourceDocument.photos : [];
  const idFor = indexArticlePhotoReferences(sourcePhotos);
  const metadata = new Map(sourcePhotos.map(photo => [getPhotoId(photo), photo]));
  const photos = [];
  const byBlock = new Map();
  for (const [index, block] of doc.entries()) {
    if (block?.type !== 'imageCard') continue;
    const url = String(block.src || '').trim();
    const id = getPhotoId(block) || idFor(url);
    if (block.imgStyle?.aspect) return unavailable(`第 ${index + 1} 块的裁切效果无法随稿带走，请先换成已裁切的图库照片。`);
    if (isPlaceholderImage(url) || !id || !/^(?:https?:\/\/|\/[^/])[^\s]+$/i.test(url) || getMediaKind(url) === 'video') {
      return unavailable(`第 ${index + 1} 块的图片无法随稿带走，请换成可用的图库照片。`);
    }
    const photo = { ...metadata.get(id), id, url, src: url,
      thumbUrl: url, caption: String(block.caption ?? ''),
      ...(typeof block.altText === 'string' ? { altText: block.altText } : {}) };
    byBlock.set(block, photo);
    photos.push(photo);
  }

  // The headline is a separate field. Keep a matching heading on the actual canvas as a section.
  const blocks = doc.map(block => block?.headingLevel === 1 && block.type !== 'imageCard' ? { ...block, headingLevel: 2 } : block);
  const markdownText = layoutToMarkdown(blocks, block => {
    const photo = byBlock.get(block);
    return changeArticleBlock({ ...block, type: 'image', href: `PHOTO:${photo.id}` }, photo.caption).raw;
  });
  if (!markdownText) return unavailable('排版稿还没有可转出的正文或配图。');
  const images = articleImages(markdownText);
  if (images.length !== photos.length || images.some((image, index) => image.href !== `PHOTO:${photos[index].id}`)) {
    return unavailable('排版含无法完整带走的图片，请检查图块后再转稿。');
  }
  // The destination selects one source URL per ID. Different renditions must never be silently merged.
  const urls = new Map();
  for (const { id, url } of photos) {
    if (urls.has(id) && urls.get(id) !== url) return unavailable('同一图库照片用了不同版本，请统一后再转稿。');
    urls.set(id, url);
  }
  return { markdownText, photos, repeatedPhotos: urls.size !== photos.length };
}

function isBuiltinBlock(id) {
  return Object.hasOwn(BUILTIN_BLOCKS_BY_ID, id);
}

// TransferManuscript reads these fields when a destination is chosen. Keep conversion out of typing.
export function layoutManuscriptSource(layout) {
  let prepared;
  const read = () => prepared ??= prepareLayout(layout);
  return {
    title: layout.title,
    get markdownText() { return read().markdownText; },
    get photos() { return read().photos; },
    read,
  };
}

const coverMarker = 'mamage-photo';

export function layoutCoverUrl(url, photoId) {
  if (!photoId) return url;
  const [address, fragment] = url.split('#', 2);
  const hash = new URLSearchParams(fragment);
  hash.set(coverMarker, String(photoId));
  return `${address}#${hash}`;
}

export function layoutCoverChoices(layout) {
  const known = [
    ...(Array.isArray(layout.sourceDocument?.photos) ? layout.sourceDocument.photos : []),
    ...layout.doc.filter(block => block?.type === 'imageCard')
      .map(block => ({ id: getPhotoId(block), url: block.src })),
  ];
  const idFor = indexArticlePhotoReferences(known);
  return [
    { key: 'coverBig', label: '大图封面' },
    { key: 'coverSmall', label: '小图封面' },
  ].flatMap(({ key, label }) => {
    const url = String(layout.meta?.[key] || '').trim();
    if (!url) return [];
    const safe = /^(?:https?:\/\/|\/[^/])[^\s]+$/i.test(url) && !isPlaceholderImage(url);
    const id = safe ? parsePhotoId(new URLSearchParams(url.split('#', 2)[1]).get(coverMarker)) || idFor(url) : null;
    return [{ key, label, url, id }];
  });
}

export function matchesLayoutCover(choice, photo, origin) {
  if (!choice.id || getPhotoId(photo) !== choice.id) return false;
  const path = value => {
    try {
      const url = new URL(value, origin);
      return url.origin === origin ? url.pathname : null;
    } catch { return null; }
  };
  const original = path(choice.url);
  const fresh = path(photo.url);
  return Boolean(original && fresh && (original === fresh || (photo.thumbUrl && path(photo.thumbUrl) === original)));
}

export function includeLayoutCover(article, photo) {
  const id = getPhotoId(photo);
  const existing = article.photos.find(item => getPhotoId(item) === id);
  const url = layoutCoverUrl(photo.url, id);
  const cover = { ...existing, ...photo, url, src: url, fullUrl: url, thumbUrl: url };
  const image = changeArticleBlock({ type: 'image', href: url }, '').raw;
  return {
    ...article,
    // The social editor derives the initial order from Markdown references.
    markdown: [image, article.markdown].filter(Boolean).join('\n\n'),
    photos: [cover, ...article.photos.filter(item => getPhotoId(item) !== id)],
  };
}
