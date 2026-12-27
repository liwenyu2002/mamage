import React from 'react';
import useAlbumThumbnailVisibility from './useAlbumThumbnailVisibility';
import { getMediaThumbnail, getPhotoId } from './utils/photoMedia';
import { parseRecordId } from './utils/recordId';
import { drawXhsCard } from './utils/xhsCardCanvas';
import { acquireXhsPreview } from './utils/xhsPreview';

function thumbnail(photos, id) {
  const photo = photos.find(item => getPhotoId(item) === id);
  const src = getMediaThumbnail(photo);
  // Draft normalization can put the full image URL in thumbUrl.
  return src && src !== photo.url && src !== photo.fullUrl && !/[?&]original=1(?:[&#]|$)/.test(src) ? src : null;
}

function CardCanvas({ page: { title, body, theme }, photoIds, images, index, total, thumb, alt, onError }) {
  const canvas = React.useRef(null);
  React.useLayoutEffect(() => {
    try {
      drawXhsCard(canvas.current.getContext('2d'), { title, body, theme, photoIds }, images, { index, total });
    } catch {
      onError();
    }
  }, [title, body, theme, photoIds, images, index, total, thumb, onError]);
  return <canvas ref={canvas} width={thumb ? 144 : 720} height={thumb ? 192 : 960}
    role="img" aria-label={alt} />;
}

function PageContent({ page, urls, sourceKey, userId, workspaceId, index, total, thumb, alt, onUnavailable }) {
  // The key changes with the source or account. Keep decoded images across text edits.
  const [source] = React.useState(() => urls ? { urls, photoIds: page.photoIds } : page);
  const [media, setMedia] = React.useState(null);
  const [failed, setFailed] = React.useState(false);
  const fail = React.useCallback(() => { setMedia(null); setFailed(true); }, []);
  const notify = React.useRef(onUnavailable);
  React.useLayoutEffect(() => { notify.current = onUnavailable; }, [onUnavailable]);

  React.useEffect(() => {
    if (failed) {
      notify.current?.();
      return;
    }
    if (source.urls?.length === 0) return;
    let active = true;
    let objectUrl, preview;
    const images = [];
    async function load() {
      if (source.urls) {
        if (source.urls.includes(null)) return fail();
        await Promise.all(source.urls.map(src => {
          const image = new Image();
          images.push(image);
          image.decoding = 'async';
          image.src = src;
          return image.decode();
        }));
        if (active) setMedia(images);
      } else {
        preview = acquireXhsPreview(sourceKey, source, { userId, workspaceId }, thumb);
        const blob = await preview.ready;
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setMedia({ src: objectUrl, invalidate: preview.invalidate });
      }
    }
    load().catch(() => { if (active) fail(); });
    return () => {
      active = false;
      preview?.release();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      for (const image of images) image.removeAttribute('src');
    };
  }, [source, sourceKey, userId, workspaceId, thumb, failed, fail]);

  if (failed) {
    const message = page.kind === 'local' ? '本机图片暂不可用' : '图卡预览失败';
    const retry = () => setFailed(false);
    // Thumbnails sit inside the page selection button.
    if (thumb) return <span className="xhs-page-error" title={message} onClick={retry}>重试</span>;
    return <span className="xhs-page-error" role="status">
      第 {index + 1} 页{message}
      <button type="button" onClick={retry}>重试</button>
    </span>;
  }
  if (page.kind === 'local') return media
    ? <img src={media.src} alt={alt} decoding="async" draggable={false}
      onError={() => { media.invalidate(); fail(); }} /> : null;
  if (source.urls.length && !media) return null;
  return <CardCanvas page={page} photoIds={source.photoIds} images={media || source.urls} index={index} total={total}
    thumb={thumb} alt={alt} onError={fail} />;
}

function Thumbnail({ children }) {
  const root = React.useRef(null);
  const { shouldLoad } = useAlbumThumbnailVisibility(root);
  return <span className="xhs-page-preview" ref={root}>{shouldLoad && children}</span>;
}

export default React.memo(function XhsPagePreview({
  page, photos = [], userId, workspaceId, index = 0, total = 1, thumb = false, alt, onUnavailable,
}) {
  if (page?.kind !== 'local' && page?.kind !== 'card') return null;
  const local = page.kind === 'local';
  // During logout or workspace resolution even a text-only card can belong to the previous account.
  const workspace = workspaceId === null ? 'legacy' : workspaceId;
  const hasScope = parseRecordId(userId) && (workspace === 'legacy' || parseRecordId(workspace));
  const urls = local ? null : hasScope ? page.photoIds.map(id => thumbnail(photos, id)) : [null];
  // Pagination can assign a fresh card ID even if the visible text didn't change.
  const key = JSON.stringify({ userId, workspace, kind: page.kind, id: local ? page.id : undefined,
    size: page.size, mime: page.mime, ids: page.photoIds, urls });
  const content = <PageContent key={key} sourceKey={key} page={page} urls={urls} userId={userId} workspaceId={workspace}
    index={index} total={total} thumb={thumb} alt={alt ?? (local ? page.name : page.title || '图卡')}
    onUnavailable={onUnavailable} />;
  return thumb ? <Thumbnail>{content}</Thumbnail> : <span className="xhs-page-preview">{content}</span>;
});
