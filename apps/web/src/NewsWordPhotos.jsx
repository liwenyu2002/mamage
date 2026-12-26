import React from 'react';
import { Check, ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from './ui';
import { resolveAssetUrl } from './services/request';
import NewsPhotoPicker from './NewsPhotoPicker';
import { draftWordPhotoCandidates, suggestWordPhotoMatches } from './utils/wordPhotoMatches';
import './NewsWordPhotos.css';

// Embed only a transient reference to the current local Word image. Never put its bytes in draft state.
function LocalImage({ blob, number }) {
  const ref = React.useRef(null);
  React.useEffect(() => {
    const src = URL.createObjectURL(blob);
    ref.current.src = src;
    return () => URL.revokeObjectURL(src);
  }, [blob]);
  return <img ref={ref} alt={`文档图 ${number}`} decoding="async" />;
}

export default function NewsWordPhotos({ images, workspaceId, selectedPhotos, matches, onChange }) {
  const [choosing, setChoosing] = React.useState(false);
  const [pool, setPool] = React.useState(null);
  const [index, setIndex] = React.useState(0);
  const [suggestions, setSuggestions] = React.useState(null);
  const [browsing, setBrowsing] = React.useState(null);
  const draftCandidates = React.useMemo(() => draftWordPhotoCandidates(selectedPhotos), [selectedPhotos]);
  const image = images[index];
  const matched = matches.get(image.number);
  const suggested = suggestions?.get(image.number);
  const caption = image.nearbyText || image.altText;
  // Keep the photo under the pointer/finger or keyboard focus when a slow
  // comparison completes. Other document images may still sort by similarity.
  const pin = () => { if (!suggestions) setBrowsing(image.number); };
  const sortSuggestion = suggested && browsing !== image.number;
  const candidates = sortSuggestion ? [suggested, ...pool.filter(photo => photo.id !== suggested.id)] : pool;

  React.useEffect(() => {
    if (!pool?.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    suggestWordPhotoMatches(images, pool, { signal })
      .then(recommendations => { if (!signal.aborted) setSuggestions(recommendations); })
      .catch(() => { if (!signal.aborted) setSuggestions(new Map()); });
    return () => controller.abort();
  }, [images, pool]);

  const compare = photos => {
    setChoosing(false);
    if (!photos.length) return;
    setSuggestions(null);
    setBrowsing(null);
    setPool([...photos]);
  };

  const assign = photo => {
    const next = new Map(matches);
    if (!photo || matched?.id === photo.id) next.delete(image.number);
    else next.set(image.number, photo);
    onChange(next);
    if (next.has(image.number)) {
      const firstPending = images.findIndex((other, i) => i > index && !next.has(other.number));
      if (firstPending >= 0) setIndex(firstPending);
    }
  };

  return <section className="news-word-photos" aria-label="匹配文档配图">
    <div className="news-word-heading">
      <strong>文档配图 · 已确认 {matches.size}/{images.length}</strong>
      <div className="news-word-pool-actions">
        {draftCandidates.length > 0 && <Button size="small" onClick={() => compare(draftCandidates)}>
          用本稿 {draftCandidates.length} 张照片比对
        </Button>}
        <Button size="small" onClick={() => setChoosing(true)}>{pool ? '更换候选照片' : '匹配图库照片'}</Button>
      </div>
    </div>
    {!pool && <p>从相册或中转站选照片比对。确认后放回原文位置，文档图片不上传。</p>}
    {pool && <>
      <div className="news-word-compare">
        <LocalImage key={image.number} blob={image.blob} number={image.number} />
        {matched ? <img src={resolveAssetUrl(matched.thumbUrl || matched.url)} alt={`图 ${image.number} 已确认的图库照片`} />
          : <p>{caption || `请选择与文档图 ${image.number} 对应的照片`}</p>}
      </div>
      <div className="news-word-heading">
        <Button size="small" icon={<ChevronLeft size={16} />} aria-label="上一张文档图"
          disabled={!index} onClick={() => setIndex(index - 1)} />
        <span aria-live="polite">图 {image.number}{matched ? ' · 已确认' : ' · 未选'}</span>
        {matched && <Button theme="borderless" size="small" onClick={() => assign(null)}>取消匹配</Button>}
        <Button size="small" icon={<ChevronRight size={16} />} aria-label="下一张文档图"
          disabled={index >= images.length - 1} onClick={() => setIndex(index + 1)} />
      </div>
      <p role="status">{!suggestions ? '正在本机比对，可直接点选照片。'
        : matched ? '已确认，可点选其他照片更换。'
        : suggested ? '已标出相似照片，请核对后点选。' : '请点选对应照片，也可略过。'}</p>
      <div className="news-word-candidates" key={image.number}
        onFocusCapture={pin} onPointerDownCapture={pin} onPointerMove={pin} onScroll={pin}>
        {candidates.map(photo => <button key={photo.id} type="button" aria-label={`匹配图库照片 ${photo.id}`}
          aria-pressed={matched?.id === photo.id} onClick={() => assign(photo)}>
          <img src={resolveAssetUrl(photo.thumbUrl || photo.url)} loading="lazy" decoding="async" alt="" />
          {matched?.id === photo.id ? <span><Check size={14} /></span> : suggested?.id === photo.id ? <span>相似</span> : null}
        </button>)}
      </div>
    </>}
    {choosing && <NewsPhotoPicker workspaceId={workspaceId} photos={pool || []} materialPhotos={selectedPhotos}
      onConfirm={compare} onClose={() => setChoosing(false)} />}
  </section>;
}
