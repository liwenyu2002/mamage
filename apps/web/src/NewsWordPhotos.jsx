import React from 'react';
import { Check, ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from './ui';
import { request as apiRequest, resolveAssetUrl } from './services/request';
import { assertCurrentSession, getToken, tabWorkspaceHeaders } from './services/sessionToken';
import { readableStationPhotos } from './services/newsStationPhotos';
import { hasAsciiControl } from './utils/asciiControl';
import { normalizeNewsPhoto } from './utils/newsPhotoSelection';
import { parseRecordId } from './utils/recordId';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import NewsPhotoPicker from './NewsPhotoPicker';
import { draftWordPhotoCandidates, suggestWordPhotoMatches } from './utils/wordPhotoMatches';
import './NewsWordPhotos.css';

// Embed only a transient reference to the current local Word image. Never put its bytes in draft state.
function LocalImage({ blob, number, rotation = 0 }) {
  const ref = React.useRef(null);
  React.useEffect(() => {
    const src = URL.createObjectURL(blob);
    ref.current.src = src;
    return () => URL.revokeObjectURL(src);
  }, [blob]);
  const rotated = rotation % 180 !== 0;
  const shape = rotation % 90 ? 'diagonal' : rotated ? 'quarter' : 'straight';
  return <div className="news-word-original" data-rotation-shape={shape}>
    <img ref={ref} alt={`文档图 ${number}`} decoding="async" style={{ transform: `rotate(${rotation}deg)` }} />
  </div>;
}

function confirmedAddress(value) {
  if (typeof value !== 'string' || hasAsciiControl(value) || value.includes('\\')) return '';
  const path = value.trim();
  if (!/^(https?:\/\/|\/[^/])/i.test(path)) return '';
  try {
    const url = new URL(path, window.location.origin);
    if (url.username || url.password) return '';
    return path.startsWith('/') ? url.pathname + url.search + url.hash : url.href;
  } catch { return ''; }
}

async function readWordPhoto(photo, workspaceId, signal) {
  const id = parseRecordId(photo.id);
  if (!id) return null;
  const token = getToken();
  const binding = tabWorkspaceHeaders(token);
  const headers = workspaceHeaders(workspaceId);
  if (binding && binding['x-mamage-unit-id'] !== headers['x-mamage-unit-id']) return null;
  const oldUrl = confirmedAddress(photo.url);
  const source = oldUrl && new URL(oldUrl, window.location.origin);
  if (source && source.pathname.startsWith('/api/image/') && source.searchParams.has('ma')) {
    const [current] = await readableStationPhotos([photo], { workspaceId, signal });
    if (confirmedAddress(current?.url)) return current;
  }

  // The station only issues managed upload URLs. Read the scoped photo record
  // for legacy local paths and external gallery originals.
  const current = await apiRequest(`/api/photos/${id}`, {
    signal, headers, cache: 'no-store', timeoutMs: 10000,
  });
  assertCurrentSession(token);
  if (binding !== tabWorkspaceHeaders(token) || parseRecordId(current?.id) !== id) return null;
  const normalized = normalizeNewsPhoto(current);
  if (!normalized) return null;
  const { url, thumbUrl, projectId, projectTitle, description, photographerName } = normalized;
  return { id, url, thumbUrl, projectId, projectTitle, description, photographerName };
}

export default function NewsWordPhotos({ images, workspaceId, selectedPhotos, matches, onChange }) {
  const [choosing, setChoosing] = React.useState(false);
  const [pool, setPool] = React.useState(null);
  const [index, setIndex] = React.useState(0);
  const [suggestions, setSuggestions] = React.useState(null);
  const [browsing, setBrowsing] = React.useState(null);
  const [checking, setChecking] = React.useState(false);
  const [checkError, setCheckError] = React.useState('');
  const checkingRequest = React.useRef(null);
  const draftCandidates = React.useMemo(() => draftWordPhotoCandidates(selectedPhotos), [selectedPhotos]);
  const image = images[index];
  const matched = matches.get(image.number);
  const suggested = suggestions?.get(image.number);
  const caption = image.altText || image.nearbyText;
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

  React.useEffect(() => () => {
    checkingRequest.current?.abort();
  }, [images, workspaceId]);

  const compare = photos => {
    setChoosing(false);
    if (!photos.length) return;
    setSuggestions(null);
    setBrowsing(null);
    setCheckError('');
    setPool([...photos]);
  };

  const assign = async photo => {
    if (checkingRequest.current) return;
    setCheckError('');
    const next = new Map(matches);
    if (!photo || matched?.id === photo.id) {
      next.delete(image.number);
      onChange(next);
      return;
    }
    const request = new AbortController();
    checkingRequest.current = request;
    setChecking(true);
    try {
      const { signal } = request;
      const current = await readWordPhoto(photo, workspaceId, signal);
      if (signal.aborted) return;
      const url = confirmedAddress(current?.url);
      if (!url) {
        setCheckError('这张图库照片已不可用，请更换照片或略过。');
        return;
      }
      const thumbUrl = confirmedAddress(current.thumbUrl) || url;
      next.set(image.number, { ...current, url, fullUrl: url, thumbUrl, thumbSrc: thumbUrl });
      onChange(next);
      const firstPending = images.findIndex((other, i) => i > index && !next.has(other.number));
      if (firstPending >= 0) setIndex(firstPending);
    } catch (error) {
      if (!request.signal.aborted) setCheckError([401, 403, 404].includes(error?.status)
        ? '这张图库照片已不可用，请更换照片或略过。' : '未能核对图库照片，请重试或略过。');
    } finally {
      if (checkingRequest.current === request) {
        checkingRequest.current = null;
        setChecking(false);
      }
    }
  };

  return <section className="news-word-photos" aria-label="匹配文档配图">
    <div className="news-word-heading">
      <strong>文档配图 · 已确认 {matches.size}/{images.length}</strong>
      <div className="news-word-pool-actions">
        {draftCandidates.length > 0 && <Button size="small" disabled={checking} onClick={() => compare(draftCandidates)}>
          用本稿 {draftCandidates.length} 张照片比对
        </Button>}
        <Button size="small" disabled={checking} onClick={() => setChoosing(true)}>{pool ? '更换候选照片' : '匹配图库照片'}</Button>
      </div>
    </div>
    {!pool && <p>从相册或中转站选照片比对。确认后放回原文位置，文档图片不上传。</p>}
    {pool && <>
      <div className="news-word-compare">
        <LocalImage key={image.number} blob={image.blob} number={image.number} rotation={image.rotation} />
        {matched ? <img src={resolveAssetUrl(matched.thumbUrl || matched.url)} alt={`图 ${image.number} 已确认的图库照片`} />
          : <p>{caption || `请选择与文档图 ${image.number} 对应的照片`}</p>}
      </div>
      <div className="news-word-heading">
        <Button size="small" icon={<ChevronLeft size={16} />} aria-label="上一张文档图"
          disabled={checking || !index} onClick={() => { setCheckError(''); setIndex(index - 1); }} />
        <span aria-live="polite">图 {image.number}{matched ? ' · 已确认' : ' · 未选'}</span>
        {matched && <Button theme="borderless" size="small" disabled={checking} onClick={() => assign(null)}>取消匹配</Button>}
        <Button size="small" icon={<ChevronRight size={16} />} aria-label="下一张文档图"
          disabled={checking || index >= images.length - 1} onClick={() => { setCheckError(''); setIndex(index + 1); }} />
      </div>
      <p role="status">{checking ? '正在核对图库照片权限…' : !suggestions ? '正在本机比对，可直接点选照片。'
        : matched ? '已确认，可点选其他照片更换。'
        : suggested ? '已标出相似照片，请核对后点选。' : '请点选对应照片，也可略过。'}</p>
      {checkError && <p role="alert">{checkError}</p>}
      <div className="news-word-candidates" key={image.number}
        onFocusCapture={pin} onPointerDownCapture={pin} onPointerMove={pin} onScroll={pin}>
        {candidates.map(photo => <button key={photo.id} type="button" aria-label={`匹配图库照片 ${photo.id}`}
          aria-disabled={checking || undefined} aria-pressed={matched?.id === photo.id} onClick={() => assign(photo)}>
          <img src={resolveAssetUrl(photo.thumbUrl || photo.url)} loading="lazy" decoding="async" alt="" />
          {matched?.id === photo.id ? <span><Check size={14} /></span> : suggested?.id === photo.id ? <span>相似</span> : null}
        </button>)}
      </div>
    </>}
    {choosing && <NewsPhotoPicker workspaceId={workspaceId} photos={pool || []} materialPhotos={selectedPhotos}
      onConfirm={compare} onClose={() => setChoosing(false)} />}
  </section>;
}
