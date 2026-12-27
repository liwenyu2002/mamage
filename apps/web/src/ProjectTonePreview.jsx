import React from 'react';
import { getToken, tabWorkspaceHeaders } from './services/sessionToken';
import { request } from './services/request';
import { IconChevronLeft, IconChevronRight } from './ui/icons';
import useDeferredComponent from './ui/useDeferredComponent';
import { drawPhotoGeometry, canvasFromPixels } from './utils/photoGeometry';
import {
  isDefaultPhotoAdjustments,
  normalizePhotoAdjustments,
  renderPhotoAdjustmentsToCanvas,
  loadTonePixels,
  getToneAdjustmentKey,
} from './utils/photoAdjustments';


const RENDERED_TONE_THUMB_CACHE_LIMIT = 120;
const RENDERED_VIEWER_CACHE_LIMIT = 8;
const RENDERED_VIEWER_MAX_BLOB_BYTES = 2 * 1024 * 1024;
const INTERACTIVE_PREVIEW_SIZE = 1280;
const renderedToneThumbBlobCache = new Map();
const renderedViewerBlobCache = new Map();
const loadCropFrame = () => import(/* webpackChunkName: "viewer-crop" */ './ViewerCropFrame');

function rememberRenderedToneThumb(key, promise) {
  if (!key) return promise;
  if (renderedToneThumbBlobCache.size >= RENDERED_TONE_THUMB_CACHE_LIMIT) {
    const firstKey = renderedToneThumbBlobCache.keys().next().value;
    if (firstKey) renderedToneThumbBlobCache.delete(firstKey);
  }
  renderedToneThumbBlobCache.set(key, promise);
  return promise;
}

function renderedToneCacheKey(photoId, adjustments, { variant, maxSize, format, quality, revision }) {
  const token = getToken();
  const unitId = tabWorkspaceHeaders(token)?.['x-mamage-unit-id'];
  return unitId === undefined ? '' : JSON.stringify([
    token, unitId, String(photoId), variant, maxSize, format, quality, revision ?? '', getToneAdjustmentKey(adjustments),
  ]);
}

export function clearRenderedTonePhoto(photoId) {
  const token = getToken();
  const unitId = tabWorkspaceHeaders(token)?.['x-mamage-unit-id'];
  for (const cache of [renderedToneThumbBlobCache, renderedViewerBlobCache]) {
    for (const key of cache.keys()) {
      const [cachedToken, cachedUnit, cachedId] = JSON.parse(key);
      if (cachedToken === token && cachedUnit === unitId && (photoId === undefined || cachedId === String(photoId))) {
        cache.delete(key);
      }
    }
  }
}

export async function requestRenderedToneBlob(photoId, adjustments, options = {}) {
  if (!photoId) return null;
  const variant = options.variant || 'original';
  const maxSize = options.maxSize || 4096;
  const format = options.format || 'jpeg';
  const quality = options.quality || 96;
  const cacheKey = options.cache ? renderedToneCacheKey(photoId, adjustments, {
    variant, maxSize, format, quality, revision: options.revision,
  }) : '';
  if (cacheKey && renderedToneThumbBlobCache.has(cacheKey)) {
    return renderedToneThumbBlobCache.get(cacheKey);
  }

  const loadPromise = request(`/api/photos/${encodeURIComponent(String(photoId))}/rendered`, {
    method: 'POST',
    signal: cacheKey ? undefined : options.signal,
    data: { adjustments, variant, maxSize, format, quality, fullResolution: variant === 'original' },
    readResponse: (response) => {
      if (normalizePhotoAdjustments(adjustments).version === 3 && response.headers.get('X-MaMage-Tone-Engine') !== 'mamage-tone-v3-srgb') {
        throw new Error('当前服务器尚不支持新版调色，未下载不一致的结果');
      }
      return response.blob();
    },
  }).catch((error) => {
    if (cacheKey && renderedToneThumbBlobCache.get(cacheKey) === loadPromise) renderedToneThumbBlobCache.delete(cacheKey);
    throw error;
  });

  return cacheKey ? rememberRenderedToneThumb(cacheKey, loadPromise) : loadPromise;
}

export function requestWorkingToneSource(photoId, { maxSize = INTERACTIVE_PREVIEW_SIZE, signal } = {}) {
  const path = `/api/photos/${encodeURIComponent(String(photoId))}/pixel-source`;
  return request(path, {
    data: { variant: 'working', maxSize },
    signal,
    readResponse: async (response) => {
      if (response.headers.get('X-MaMage-Tone-Engine') !== 'mamage-tone-v3-srgb') {
        throw new Error('当前服务器尚不支持新版调色');
      }
      return {
        blob: await response.blob(),
        width: Number(response.headers.get('X-MaMage-Source-Width')),
        height: Number(response.headers.get('X-MaMage-Source-Height')),
      };
    },
  }).catch(error => {
    if (!error.status) throw error;
    const message = error.status === 401 || error.status === 403 ? '无权读取照片像素' : '无法读取照片像素';
    throw Object.assign(new Error(message, { cause: error }), { status: error.status });
  });
}

async function decodeWorkingToneSource({ blob, width, height }, { maxSize, signal }) {
  if (signal?.aborted) throw signal.reason;
  const url = URL.createObjectURL(blob);
  try {
    const source = await loadTonePixels(url, { maxSize, signal });
    return { ...source, naturalWidth: width || source.naturalWidth, naturalHeight: height || source.naturalHeight };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function requestWorkingTonePixels(photoId, options) {
  return decodeWorkingToneSource(await requestWorkingToneSource(photoId, options), options);
}

function ExactViewerTone({ photoId, adjustments, revision, maxSize, pixelVariant, alt, className, style, onLoad }) {
  const [frame, setFrame] = React.useState(null);
  const [error, setError] = React.useState('');
  const [attempt, retry] = React.useReducer(value => value + 1, 0);
  const adjustmentsRef = React.useRef(adjustments);
  adjustmentsRef.current = adjustments;
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let best = 0;
    let objectUrl;
    let denied = false;
    const decoding = new Set();
    const viewOptions = { variant: pixelVariant, maxSize,
      format: pixelVariant === 'thumb' ? 'webp' : 'jpeg', quality: pixelVariant === 'thumb' ? 92 : 96, revision };
    const thumbOptions = { variant: 'thumb', maxSize: 720, format: 'webp', quality: 92, revision };
    const savedAdjustments = adjustmentsRef.current;
    const thumb = renderedToneThumbBlobCache.get(renderedToneCacheKey(photoId, savedAdjustments, thumbOptions));
    const paint = async (blob, rank) => {
      if (!blob || signal.aborted || denied || rank <= best) return;
      const url = URL.createObjectURL(blob);
      decoding.add(url);
      try {
        const image = new Image();
        image.src = url;
        await image.decode();
        if (signal.aborted || denied || rank <= best) return;
        best = rank;
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = url;
        setFrame(url);
      } finally {
        decoding.delete(url);
        if (url !== objectUrl) URL.revokeObjectURL(url);
      }
    };
    setFrame(null);
    setError('');
    thumb?.then(blob => paint(blob, 1)).catch(() => {});
    const viewKey = pixelVariant === 'thumb' ? renderedToneCacheKey(photoId, savedAdjustments, viewOptions) : '';
    const cached = renderedViewerBlobCache.get(viewKey);
    const full = cached ? Promise.resolve(cached) : requestRenderedToneBlob(photoId, savedAdjustments, { ...viewOptions, signal });
    full.then(async blob => {
      await paint(blob, 2);
      if (!cached && viewKey && !signal.aborted && blob.size <= RENDERED_VIEWER_MAX_BLOB_BYTES) {
        if (renderedViewerBlobCache.size >= RENDERED_VIEWER_CACHE_LIMIT) {
          renderedViewerBlobCache.delete(renderedViewerBlobCache.keys().next().value);
        }
        renderedViewerBlobCache.set(viewKey, blob);
      }
    }).catch(cause => {
        if (signal.aborted) return;
        if ([401, 403, 404].includes(cause.status)) {
          denied = true;
          clearRenderedTonePhoto(photoId);
          if (objectUrl) URL.revokeObjectURL(objectUrl);
          objectUrl = undefined;
          setFrame(null);
        }
        setError(denied ? '无法访问调色照片' : '无法加载调色预览');
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      for (const url of decoding) URL.revokeObjectURL(url);
    };
  }, [photoId, revision, maxSize, pixelVariant, attempt]);

  return <>
    {frame && <img src={frame} alt={alt} className={`${className || ''} viewer-adjusted-render`} style={style} onLoad={onLoad} />}
    {error ? <div className="tone-source-loading" role="status">{error}{' '}
      <button type="button" className="tone-retry-preview" onClick={retry}>重试预览</button>
    </div> : !frame && <div className="tone-source-loading" role="status">正在加载调色照片…</div>}
  </>;
}

function bindCropTouch(surface) {
  // ReactCrop handles pointer events. Cancel the compatibility click at its
  // source so a short drag cannot interfere with the next toolbar tap.
  const preventTap = event => {
    if (event.cancelable && event.target.closest('.ReactCrop__crop-selection')) event.preventDefault();
  };
  surface.addEventListener('touchstart', preventTap, { passive: false });
  return () => surface.removeEventListener('touchstart', preventTap);
}

function CropSurface({ enabled, children, ...props }) {
  const { Component: CropFrame, failed, retry } = useDeferredComponent(loadCropFrame, enabled);
  if (enabled && CropFrame) return <CropFrame {...props}>{children}</CropFrame>;
  return <div className="tone-crop">
    {children}
    {enabled && (failed
      ? <button type="button" className="tone-retry-preview" onClick={retry}>重试加载裁切工具</button>
      : <div className="tone-source-loading" role="status">正在加载裁切工具…</div>)}
  </div>;
}

export default function ViewerToneImage({
  src,
  photoId,
  adjustments,
  exact,
  exactViewer = false,
  revision,
  workingToneSource,
  maxSize = 1600,
  pixelVariant = 'thumb',
  hiddenImageInteractive = false,
  interactive = false,
  comparison = 'adjusted',
  cropMode = false,
  cropAspect,
  editingDisabled = false,
  onCropChange,
  onCropStart,
  onCropEnd,
  onSourceSize,
  faces,
  onAnalysis,
  onToneError,
  onPaintCanvas,
  alt,
  className,
  style,
  onLoad,
  ...imgProps
}) {
  const canvasRef = React.useRef(null);
  const originalCanvasRef = React.useRef(null);
  const normalized = React.useMemo(() => normalizePhotoAdjustments(adjustments), [adjustments]);
  const meteringFaces = React.useMemo(() => (faces || []).map(({ left, top, width, height, unit, imageWidth, imageHeight, score }) =>
    ({ left, top, width, height, unit, imageWidth, imageHeight, score })), [faces]);
  const meteringKey = JSON.stringify(meteringFaces);
  const meteringRef = React.useRef({ faces: meteringFaces, key: meteringKey });
  meteringRef.current = { faces: meteringFaces, key: meteringKey };
  const adjustmentKey = React.useMemo(() => getToneAdjustmentKey(normalized), [normalized]);
  const geometryKey = JSON.stringify([normalized.rotation, normalized.crop]);
  const shouldRenderCanvas = Boolean(src && (interactive || (exact && !normalized.baked && !isDefaultPhotoAdjustments(normalized))));
  const showExactViewer = exactViewer && Boolean(photoId && shouldRenderCanvas) && !interactive;
  const [canvasReady, setCanvasReady] = React.useState(false);
  const [previewFailed, setPreviewFailed] = React.useState(false);
  const [previewAttempt, retryPreview] = React.useReducer(attempt => attempt + 1, 0);
  const retryWorkingSource = React.useRef(false);
  const [renderedSrc, setRenderedSrc] = React.useState('');
  const normalizedRef = React.useRef(normalized);
  const paintRef = React.useRef(onPaintCanvas);
  paintRef.current = onPaintCanvas;
  const onLoadRef = React.useRef(onLoad);
  const localRef = React.useRef(null);
  const frameRef = React.useRef(null);
  const [splitPosition, setSplitPosition] = React.useState(50);
  const comparisonRef = React.useRef({ mode: comparison, split: splitPosition });
  comparisonRef.current = { mode: comparison, split: splitPosition, cropMode };
  const callbacksRef = React.useRef({ onAnalysis, onToneError, onSourceSize });
  callbacksRef.current = { onAnalysis, onToneError, onSourceSize };
  normalizedRef.current = normalized;

  const paintComparison = React.useCallback(() => {
    const canvas = canvasRef.current, frame = frameRef.current;
    if (!canvas || !frame) return;
    const { mode, split, cropMode: cropping } = comparisonRef.current;
    drawPhotoGeometry(mode === 'original' ? frame.original : frame.adjusted, canvas,
      mode === 'original' ? {} : normalizedRef.current, cropping);
    if (mode !== 'original') paintRef.current?.(canvas, { width: frame.original.width, height: frame.original.height,
      adjustments: normalizedRef.current, uncropped: cropping });
    if (mode === 'split' && split > 0 && !cropping) {
      const before = document.createElement('canvas');
      drawPhotoGeometry(frame.original, before, normalizedRef.current);
      const width = Math.round(canvas.width * split / 100);
      if (width) canvas.getContext('2d').drawImage(before, 0, 0, width, canvas.height, 0, 0, width, canvas.height);
      before.width = before.height = 0;
    }
    if (mode === 'side' && originalCanvasRef.current) drawPhotoGeometry(frame.original, originalCanvasRef.current, {});
    canvas.dataset.toneView = mode;
    canvas.dataset.toneSplit = String(split);
    canvas.dataset.toneKey = getToneAdjustmentKey({ ...frame.adjustments,
      rotation: normalizedRef.current.rotation, crop: normalizedRef.current.crop });
  }, []);

  const attachCanvas = React.useCallback(node => {
    canvasRef.current = node;
    // Swapping the crop wrapper replaces the canvas, but the worker's current frame is still valid.
    if (node) paintComparison();
  }, [paintComparison]);

  React.useLayoutEffect(() => { if (interactive) paintComparison(); }, [interactive, comparison, cropMode, geometryKey, splitPosition, paintComparison, onPaintCanvas]);

  const localSource = photoId ? null : src;
  React.useEffect(() => {
    if (!interactive || (!photoId && !localSource)) return undefined;
    let disposed = false;
    let worker;
    let original;
    frameRef.current = null;
    setSplitPosition(50);
    setCanvasReady(false);
    setRenderedSrc('');
    setPreviewFailed(false);
    const controller = new AbortController();
    const fail = message => {
      if (disposed) return;
      setPreviewFailed(true);
      callbacksRef.current.onToneError?.(message || '无法加载调色预览');
    };
    const options = { maxSize: INTERACTIVE_PREVIEW_SIZE, signal: controller.signal };
    const usePrepared = workingToneSource && !retryWorkingSource.current;
    retryWorkingSource.current = false;
    const sourcePromise = usePrepared ? workingToneSource.then(source => decodeWorkingToneSource(source, options))
      : photoId ? requestWorkingTonePixels(photoId, options) : loadTonePixels(localSource, options);
    sourcePromise
      .then(source => {
        if (disposed) return;
        original = canvasFromPixels(source.data, source.width, source.height);
        callbacksRef.current.onSourceSize?.({ width: source.naturalWidth, height: source.naturalHeight });
        worker = new Worker(new URL('./utils/photoTone.worker.js', import.meta.url), { type: 'module' });
        let busy = false, lastKey = '', lastMeteringKey = '', sequence = 0, requested;
        const colorKey = () => getToneAdjustmentKey({ ...normalizedRef.current, rotation: 0, crop: null });
        const pump = () => {
          const key = colorKey();
          if (disposed || busy || (key === lastKey && lastMeteringKey === meteringRef.current.key)) return;
          lastKey = key; lastMeteringKey = meteringRef.current.key; busy = true;
          requested = normalizedRef.current;
          worker.postMessage({ type: 'render', id: ++sequence, adjustments: requested,
            faces: meteringRef.current.faces, meteringKey: lastMeteringKey });
        };
        worker.onmessage = ({ data: result }) => {
          busy = false;
          if (disposed) return;
          if (result.error) { fail(result.error); return; }
          const canvas = canvasRef.current;
          if (!canvas) return;
          const previous = frameRef.current;
          if (previous) previous.adjusted.width = previous.adjusted.height = 0;
          frameRef.current = { original, adjusted: canvasFromPixels(result.pixels, source.width, source.height), adjustments: requested };
          paintComparison();
          canvas.dataset.toneDuration = String(result.duration);
          setPreviewFailed(false);
          setCanvasReady(true);
          if (lastKey === colorKey() && lastMeteringKey === meteringRef.current.key) {
            callbacksRef.current.onAnalysis?.(result.analysis);
          }
          if (!previous) onLoadRef.current?.({ target: { naturalWidth: source.naturalWidth, naturalHeight: source.naturalHeight } });
          pump();
        };
        worker.onerror = () => fail('本机调色预览失败，可重新读取原图');
        worker.postMessage({ type: 'source', source }, [source.data.buffer]);
        localRef.current = pump;
        pump();
      }).catch(error => fail(error.message));
    return () => {
      disposed = true; controller.abort(); localRef.current = null;
      if (original) original.width = original.height = 0;
      if (frameRef.current?.adjusted) frameRef.current.adjusted.width = frameRef.current.adjusted.height = 0;
      frameRef.current = null; worker?.terminate();
    };
  }, [interactive, photoId, localSource, previewAttempt, paintComparison, workingToneSource]);

  React.useEffect(() => { localRef.current?.(); }, [adjustmentKey, meteringKey]);

  React.useEffect(() => {
    normalizedRef.current = normalized;
  }, [adjustmentKey, normalized]);

  React.useEffect(() => {
    onLoadRef.current = onLoad;
  }, [onLoad]);

  React.useEffect(() => {
    if (interactive || showExactViewer) return undefined;
    if (!shouldRenderCanvas) {
      setCanvasReady(false);
      setRenderedSrc('');
      return undefined;
    }
    let cancelled = false;
    let objectUrl = '';
    const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    setCanvasReady(false);
    setRenderedSrc('');
    const timer = window.setTimeout(async () => {
      try {
        if (photoId) {
          const blob = await requestRenderedToneBlob(photoId, normalizedRef.current, {
            variant: pixelVariant,
            maxSize,
            format: pixelVariant === 'thumb' ? 'webp' : 'jpeg',
            quality: pixelVariant === 'thumb' ? 92 : 96,
            cache: pixelVariant === 'thumb',
            revision,
            signal: abortController ? abortController.signal : undefined,
          });
          if (cancelled) return;
          objectUrl = URL.createObjectURL(blob);
          setRenderedSrc(objectUrl);
          setCanvasReady(true);
          return;
        }
        const renderSrc = src;
        const result = await renderPhotoAdjustmentsToCanvas(canvasRef.current, renderSrc, normalizedRef.current, { maxSize });
        if (cancelled) return;
        setCanvasReady(true);
        if (typeof onLoadRef.current === 'function') {
          onLoadRef.current({ target: { naturalWidth: result.naturalWidth, naturalHeight: result.naturalHeight } });
        }
      } catch (err) {
        if (!cancelled) setCanvasReady(false);
      }
    }, 80);

    return () => {
      cancelled = true;
      if (abortController) abortController.abort();
      window.clearTimeout(timer);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [adjustmentKey, interactive, maxSize, photoId, pixelVariant, revision, shouldRenderCanvas, showExactViewer, src]);

  const fallbackStyle = interactive ? { display: 'none' } : shouldRenderCanvas && canvasReady
    ? { ...(style || {}), position: 'absolute', inset: 0, opacity: 0, pointerEvents: hiddenImageInteractive ? undefined : 'none' }
    : style;
  const canvasStyle = { ...(style || {}) };
  delete canvasStyle.filter;
  delete canvasStyle.opacity;
  canvasStyle.display = canvasReady ? 'block' : 'none';

  const moveDivider = event => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (rect?.width) setSplitPosition(Math.max(0, Math.min(100, (event.clientX - rect.left) / rect.width * 100)));
  };
  const endDividerDrag = event => {
    event.stopPropagation();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const canvasElement = <canvas ref={attachCanvas} className={`${className || ''} viewer-adjusted-canvas`} style={canvasStyle} aria-hidden="true" />;
  if (showExactViewer) return <ExactViewerTone key={JSON.stringify([photoId, adjustmentKey, revision, pixelVariant])}
    photoId={photoId} adjustments={normalized} revision={revision} maxSize={maxSize} pixelVariant={pixelVariant}
    alt={alt} className={className} style={style} onLoad={onLoad} />;
  return (
    <>
      {shouldRenderCanvas && renderedSrc ? (
        <img
          src={renderedSrc}
          alt=""
          draggable={imgProps.draggable}
          className={`${className || ''} viewer-adjusted-render`}
          style={canvasStyle}
          aria-hidden="true"
          onLoad={onLoad}
        />
      ) : null}
      {shouldRenderCanvas && !renderedSrc && (interactive ? (
        <div className={`tone-photo-stage${comparison === 'side' && !cropMode ? ' is-side-by-side' : ''}`}>
          {comparison === 'side' && !cropMode && <figure className="tone-before-image"><canvas ref={originalCanvasRef} className={className} /><figcaption>原图</figcaption></figure>}
          <div className="tone-after-image" ref={cropMode && canvasReady && !editingDisabled ? bindCropTouch : null}>
            <CropSurface enabled={cropMode} disabled={editingDisabled || !canvasReady} crop={normalized.crop}
              aspect={cropAspect} onChange={onCropChange} onDragStart={onCropStart} onDragEnd={onCropEnd}>
              {canvasElement}
            </CropSurface>
            {comparison === 'side' && !cropMode && <span className="tone-after-caption">调整后</span>}
          </div>
        </div>
      ) : canvasElement)}
      {interactive && previewFailed
        ? <button type="button" className="tone-retry-preview" onClick={() => { retryWorkingSource.current = true; retryPreview(); }}>重试预览</button>
        : interactive && !canvasReady && <div className="tone-source-loading" role="status">正在加载调色预览…</div>}
      <img
        src={src}
        alt={alt}
        className={className}
        style={fallbackStyle}
        onLoad={shouldRenderCanvas && canvasReady ? undefined : onLoad}
        {...imgProps}
      />
      {interactive && canvasReady && comparison === 'split' && !cropMode && (
        <div className="tone-comparison-overlay">
          <span className="tone-comparison-label tone-comparison-label--before">原图</span>
          <span className="tone-comparison-label tone-comparison-label--after">调整后</span>
          <div className="tone-comparison-divider" style={{ left: `${splitPosition}%` }}>
            <button type="button" role="slider" className="tone-comparison-handle"
              aria-label="前后对比分界线" title="拖动对比分界线" aria-orientation="horizontal"
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(splitPosition)}
              aria-valuetext={`原图 ${Math.round(splitPosition)}%`}
              onPointerDown={event => {
                if (event.button !== 0 || !event.isPrimary) return;
                event.preventDefault(); event.stopPropagation();
                event.currentTarget.focus({ preventScroll: true });
                event.currentTarget.setPointerCapture(event.pointerId);
                moveDivider(event);
              }}
              onPointerMove={event => {
                event.stopPropagation();
                if (event.currentTarget.hasPointerCapture(event.pointerId)) moveDivider(event);
              }}
              onPointerUp={endDividerDrag} onPointerCancel={endDividerDrag}
              onClick={event => event.stopPropagation()}
              onKeyDown={event => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault(); event.stopPropagation();
                setSplitPosition(value => event.key === 'Home' ? 0 : event.key === 'End' ? 100 :
                  Math.max(0, Math.min(100, value + (event.key === 'ArrowLeft' ? -5 : 5))));
              }}>
              <IconChevronLeft /><IconChevronRight />
            </button>
          </div>
        </div>
      )}
    </>
  );
}

