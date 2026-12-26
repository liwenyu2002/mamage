import React from 'react';
import { archivedImage } from './useArticleImages';
import { ChevronDown, ChevronLeft, ChevronRight, Images, ImageOff } from 'lucide-react';

const PAGE = 6;

// Use article order. The same photo can back several crops or slides.
export function matchedArticlePhotos(blocks, imageMatch) {
  const photos = [];
  const seen = new Set();
  for (const block of blocks || []) {
    if (!archivedImage(block)) continue;
    const match = imageMatch(block.key);
    if (!match || seen.has(String(match.photoId))) continue;
    seen.add(String(match.photoId));
    photos.push({ match, alt: block.alt });
  }
  return photos;
}

function Thumbnail({ observeImages, match, alt, position, preview }) {
  const ref = React.useRef(null);
  const [url, setUrl] = React.useState(null);
  React.useEffect(() => observeImages(ref.current.closest('.mamage-modal-body'),
    new Map([[ref.current, [{ key: match.key, show: url => setUrl(url) }]]])), [observeImages, match.key]);
  const action = match.local ? '预览' : '在本册定位';
  return <button ref={ref} type="button" disabled={url === ''} aria-haspopup={match.local ? 'dialog' : undefined}
    aria-label={`${action}第 ${position} 张配图${alt ? '：' + alt : ''}`}
    onClick={event => preview(event.currentTarget, match)}>
    {url ? <img src={url} alt="" decoding="async" onError={() => setUrl('')} />
      : url === '' ? <ImageOff size={16} aria-hidden="true" /> : null}
  </button>;
}

export default function ArticlePhotoIndex({ photos, label, observeImages, preview, visit }) {
  const id = React.useId();
  const [open, setOpen] = React.useState(visit?.photosOpen || false);
  const [offset, setOffset] = React.useState(visit?.photoOffset || 0);
  React.useLayoutEffect(() => {
    if (!visit) return;
    visit.photosOpen = open;
    visit.photoOffset = offset;
  }, [visit, open, offset]);
  const start = offset < photos.length ? offset : 0;
  const end = Math.min(start + PAGE, photos.length);
  return <>
    <button className="article-photos__toggle" type="button" aria-expanded={open} aria-controls={id}
      onClick={() => setOpen(value => !value)}>
      <Images size={15} aria-hidden="true" />{label || `本册匹配 ${photos.length} 张`}<ChevronDown size={15} aria-hidden="true" />
    </button>
    {open && <section className="article-photos" id={id} aria-label="文章中的本册配图">
      <div className="article-photos__list">
        {photos.slice(start, end).map(({ match, alt }, i) => <Thumbnail key={match.key}
          {...{ observeImages, match, alt, preview }} position={i + start + 1} />)}
      </div>
      {photos.length > PAGE && <div className="article-photos__pages">
        <button type="button" aria-label="上一页配图" disabled={!start} onClick={() => setOffset(start - PAGE)}>
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <span role="status">{start + 1 === end ? end : `${start + 1}–${end}`} / {photos.length}</span>
        <button type="button" aria-label="下一页配图" disabled={end === photos.length} onClick={() => setOffset(end)}>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>}
    </section>}
  </>;
}
