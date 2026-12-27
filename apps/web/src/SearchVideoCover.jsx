import React from 'react';
import { Clapperboard } from 'lucide-react';
import useAlbumThumbnailVisibility from './useAlbumThumbnailVisibility';
import { getMediaKind, isImageUrl } from './utils/photoMedia';
import './SearchVideoCover.css';

const PREFIX_BYTES = 512 * 1024;
const MAX_CONCURRENT = 2;
const pending = new Set();
let active = 0;

// Limit both transfer and decoding across all visible search results.
function enqueue(run) {
  const controller = new AbortController();
  async function start() {
    pending.delete(start);
    active++;
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      await run(controller.signal);
    } finally {
      clearTimeout(timeout);
      active--;
      pending.values().next().value?.();
    }
  }
  // Skip cards that merely pass through the viewport during a fast scroll.
  const delay = setTimeout(() => {
    if (active < MAX_CONCURRENT) start();
    else pending.add(start);
  }, 120);
  return () => {
    clearTimeout(delay);
    pending.delete(start);
    controller.abort();
  };
}

// A remote <video preload="metadata"> can still buffer an entire movie. Only
// give the decoder a bounded local prefix of the authorized faststart file.
async function readPrefix(response) {
  const size = Number(response.headers.get('Content-Length'));
  if (!response.ok || size > PREFIX_BYTES || (response.status !== 206 && !size)) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > PREFIX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new Blob(chunks, { type: response.headers.get('Content-Type') || '' });
}

async function drawFrame(canvas, blob, signal) {
  const video = document.createElement('video');
  const src = URL.createObjectURL(blob);
  try {
    await new Promise((resolve, reject) => {
      signal.addEventListener('abort', reject, { once: true });
      video.playsInline = true;
      video.preload = 'auto';
      video.onloadeddata = resolve;
      video.onerror = reject;
      video.src = src;
    });
    if (signal.aborted) return;
    if (!video.videoWidth || !video.videoHeight) throw new Error('Missing video frame');
    const scale = Math.min(1, 400 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(src);
  }
}

async function loadFrame(canvas, sources, signal) {
  for (const src of sources) {
    if (signal.aborted) return;
    try {
      const response = await fetch(src, {
        headers: { Range: `bytes=0-${PREFIX_BYTES - 1}` }, signal,
        mode: 'same-origin', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      });
      const prefix = await readPrefix(response);
      if (response.status === 401 || response.status === 403 || signal.aborted) return;
      if (!prefix) continue;
      await drawFrame(canvas, prefix, signal);
      return;
    } catch {
      // An unavailable or unsupported proxy may still have a usable original.
    }
  }
}

function FirstFrame({ sources }) {
  const canvas = React.useRef(null);
  const finished = React.useRef(false);
  const { nearViewport } = useAlbumThumbnailVisibility(canvas, { trackExit: true, inViewportOnly: true });
  React.useEffect(() => {
    if (!nearViewport || finished.current || typeof IntersectionObserver === 'undefined') return;
    const target = canvas.current;
    const load = async signal => {
      await loadFrame(target, sources, signal);
      if (!signal.aborted) finished.current = true;
    };
    let cancel;
    const update = () => {
      cancel?.();
      if (!document.hidden && !finished.current) cancel = enqueue(load);
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      cancel?.();
    };
  }, [nearViewport, sources]);
  return <canvas ref={canvas} />;
}

export default function SearchVideoCover({ photo }) {
  const [failed, setFailed] = React.useState([]);
  // Search normalization can drop a duplicate thumbUrl when url itself is a poster.
  const files = React.useMemo(() => [...new Set([photo.playbackUrl, photo.url])]
    .filter(src => typeof src === 'string' && src && !isImageUrl(src)), [photo.playbackUrl, photo.url]);
  const poster = [photo.thumbUrl, photo.thumbSrc, photo.posterUrl, photo.coverUrl, photo.url, photo.playbackUrl]
    .find(src => typeof src === 'string' && src && !files.includes(src) && getMediaKind(src) !== 'video' && !failed.includes(src));
  return <span className="search-video-cover" aria-hidden="true">
    <Clapperboard strokeWidth={1.6} />
    {poster ? <img key={poster} src={poster} alt="" loading="lazy" decoding="async" draggable={false} referrerPolicy="no-referrer"
      onError={() => setFailed(previous => [...previous, poster])} />
      : files.length > 0 && <FirstFrame key={JSON.stringify(files)} sources={files} />}
  </span>;
}
