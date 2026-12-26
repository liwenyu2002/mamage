import React from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, BookOpen, ZoomIn, X } from 'lucide-react';
import { activityRequest, isArticleAccessDenied } from './activityAssetsApi';
import useArticlePhotoLookup, { articlePhotoPath, imageMatches } from './useArticlePhotoLookup';
import { GlassPopoverPanel } from './components/liquid-glass/glass-popover';
import { request } from './services/request';
import { Button } from './ui';
import GlassSelect from './ui/GlassSelect';
import ArticleArchiveRetry, { archiveImageMessage } from './ArticleArchiveRetry';
import WriteFromArticle from './WriteFromArticle';
import { cycleDialogTab, useModalFocus } from './ui/dialogFocus';
import { isComposingKey } from './utils/keyboard';
import { publicArticleUrl } from './utils/activityIntelImport';
import { buildPhotoFocusUrl, readPhotoFocusIntent } from './utils/photoFocus';
import { navigate } from './utils/navigation';
import './AlbumArticleReader.css';

const validImage = block => block.type === 'image' && typeof block.key === 'string' && /^[a-f0-9]{64}$/.test(block.key);
const archivedImage = block => validImage(block) && block.imageStatus !== 'missing';
const ArticleLayout = React.lazy(() => import('./AlbumArticleLayout').catch(() => ({
  default: ({ children }) => children,
})));

// One authenticated request and object URL per key, even for repeated carousel frames.
function observeImages(path, body, images) {
  const controller = new AbortController();
  const { signal } = controller;
  const loads = new Map(), urls = [];
  let observer;
  function load(target) {
    observer?.unobserve(target);
    for (const { key, show } of images.get(target)) {
      if (!loads.has(key)) {
        loads.set(key, request(`/api/activity-assets${path}/images/${key}`, {
          signal, cache: 'no-store', readResponse: response => response.blob(),
        }).then(blob => {
          if (signal.aborted) return;
          const url = URL.createObjectURL(blob);
          urls.push(url);
          return url;
        }).catch(() => ''));
      }
      loads.get(key).then(url => { if (!signal.aborted) show(url); });
    }
  }
  if ('IntersectionObserver' in window) {
    observer = new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.isIntersecting) load(entry.target);
    }, { root: body, rootMargin: '200px 0px' });
  }
  for (const target of images.keys()) {
    if (observer) observer.observe(target);
    else load(target);
  }
  return () => {
    observer?.disconnect();
    controller.abort();
    for (const url of urls) URL.revokeObjectURL(url);
  };
}

function ArticleImage({ path, block, caption, match, onPreview }) {
  const frame = React.useRef(null);
  const [url, setUrl] = React.useState(null);
  const { key, width, height, alt } = block;
  React.useEffect(() => observeImages(path, frame.current.closest('.mamage-modal-body'),
    new Map([[frame.current, [{ key, show: setUrl }]]])), [path, key]);

  const ratio = Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
    ? `${width} / ${height}` : '16 / 9';
  const media = url
    ? <img src={url} alt={alt || ''} decoding="async" style={{ aspectRatio: `auto ${ratio}` }}
      onError={() => setUrl('')} />
    : <span className="album-reader__placeholder" style={url === null ? { aspectRatio: ratio } : undefined}>
      {url === null ? '正在加载配图…' : '配图暂时无法显示'}
    </span>;
  return <figure ref={frame}>
    {match && url ? <button type="button" className="album-reader__photo" aria-haspopup={match.photoId ? undefined : 'dialog'}
      aria-label={alt ? `${match.label}：${alt}` : match.label} onClick={event => onPreview(event.currentTarget, match)}>
      {media}
      <span className="album-reader__badge"><ZoomIn size={14} aria-hidden="true" />本册</span>
    </button> : media}
    {caption && <figcaption>{caption}</figcaption>}
  </figure>;
}

function ArticleBlocks({ path, blocks, matchImage, onPreview, partialImages }) {
  return blocks.map((block, i) => {
    const { type, text, key } = block;
    if (type === 'image') {
      const next = blocks[i + 1];
      const caption = next?.type === 'caption' && next.text;
      if (block.imageStatus === 'missing') {
        if (!partialImages) return caption ? <p key={i} className="album-reader__image-note">{caption}</p> : null;
        const description = caption || block.alt;
        return <p key={i} className="album-reader__image-note">配图未存档{description && ` · ${description}`}</p>;
      }
      if (!validImage(block)) {
        return <p key={i} className="album-reader__image-note">{caption || '配图暂时无法显示'}</p>;
      }
      return <ArticleImage key={i} path={path} block={block} caption={caption}
        match={matchImage(key)} onPreview={onPreview} />;
    }
    if (typeof text !== 'string') return null;
    switch (type) {
      case 'heading': return <h3 key={i}>{text}</h3>;
      case 'quote': return <blockquote key={i}>{text}</blockquote>;
      case 'caption': return blocks[i - 1]?.type === 'image' ? null : <p key={i} className="album-reader__note">{text}</p>;
      case 'list': {
        if (blocks[i - 1]?.type === 'list') return null;
        const items = [];
        for (let j = i; blocks[j]?.type === 'list'; j++) items.push(...blocks[j].text.split(/\r?\n/));
        return <ul key={i}>{items.filter(Boolean).map((item, n) => <li key={n}>{item}</li>)}</ul>;
      }
      case 'paragraph': return <p key={i}>{text}</p>;
      default: return null;
    }
  });
}

// Images and the original article layout can finish mounting after the
// text. Keep the saved position until it fits or the reader takes over.
function useReaderPosition(body, visit, ready) {
  React.useLayoutEffect(() => {
    if (!visit || !ready) return;
    const element = body.current;
    const target = visit.position;
    let restoring = target > 0;
    const observer = new ResizeObserver(restore);
    function stop() {
      restoring = false;
      observer.disconnect();
    }
    function restore() {
      if (!restoring) return;
      element.scrollTop = target;
      if (Math.abs(element.scrollTop - target) < 1) stop();
    }
    function save() {
      if (!restoring) visit.position = element.scrollTop;
    }
    if (restoring) observer.observe(element.firstElementChild);
    restore();
    const timer = restoring ? setTimeout(stop, 5000) : null;
    const actions = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
    actions.forEach(event => element.addEventListener(event, stop, { passive: true }));
    element.addEventListener('scroll', save, { passive: true });
    return () => {
      stop();
      clearTimeout(timer);
      actions.forEach(event => element.removeEventListener(event, stop));
      element.removeEventListener('scroll', save);
    };
  }, [body, visit, ready]);
}

function ArticleReader({ visit, projectId, article, albums, onAlbumChange, matchImage, locateMatchedPhotos = false,
  previewing, onClose, onWrite, onRefreshMatches }) {
  const titleId = React.useId();
  const dialog = React.useRef(null);
  const body = React.useRef(null);
  const previewButton = React.useRef(null);
  const previewRequest = React.useRef(null);
  const currentMatch = React.useRef(matchImage);
  React.useLayoutEffect(() => { currentMatch.current = matchImage; }, [matchImage]);
  const [unavailableMatches, setUnavailableMatches] = React.useState(new Set());
  const [previewError, setPreviewError] = React.useState(false);
  const [detail, setDetail] = React.useState(null);
  useReaderPosition(body, visit, Boolean(detail && !detail.failed));
  const [archiveResult, setArchiveResult] = React.useState(null);
  const [attempt, setAttempt] = React.useState(0);
  const path = `/albums/${projectId}/articles/${article.id}`;
  const matchPath = articlePhotoPath(projectId, article.id);
  const title = article.title?.trim() || '文章阅读';
  const original = publicArticleUrl(typeof article.link === 'string' ? article.link.trim() : '');
  const canOpenOriginal = original && !detail?.accessDenied;
  const counts = detail?.images;
  const imageCounts = Number.isSafeInteger(counts?.saved) && counts.saved >= 0 &&
    Number.isSafeInteger(counts?.missing) && counts.missing >= 0 ? counts : null;
  const partialImages = imageCounts?.saved > 0 && imageCounts.missing > 0;
  const hasMissingImages = imageCounts?.missing > 0 || detail?.blocks?.some(block => block.imageStatus === 'missing');

  React.useEffect(() => () => previewRequest.current?.abort(), []);

  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    activityRequest(path, { signal }).then(data => {
      if (!signal.aborted) setDetail(data);
    }).catch(error => {
      if (signal.aborted) return;
      const accessDenied = isArticleAccessDenied(error);
      setDetail({ failed: true, accessDenied });
    });
    return () => controller.abort();
  }, [path, attempt]);

  const located = useArticlePhotoLookup({
    active: Boolean(locateMatchedPhotos && detail?.blocks?.some(archivedImage)),
    projectId, articleId: article.id, detail,
  });

  const refreshMatches = matchImage ? onRefreshMatches : located.recheck;
  function recheck() {
    setPreviewError(false);
    setUnavailableMatches(new Set());
    refreshMatches();
  }

  function matchArticleImage(key) {
    if (unavailableMatches.has(key)) return null;
    if (matchImage) {
      const local = matchImage(key);
      return local?.photoId ? { key, photoId: local.photoId, local: true, label: '预览本册照片' } : null;
    }
    const photoId = located.images?.[key];
    const target = buildPhotoFocusUrl(projectId, photoId);
    return readPhotoFocusIntent(target) ? { key, photoId, label: '在本册定位照片' } : null;
  }

  // Keep the scroll container and its object URLs alive underneath the album viewer.
  useModalFocus(true, dialog, true);
  React.useLayoutEffect(() => {
    if (previewing) return;
    (previewButton.current?.isConnected ? previewButton.current : body.current).focus({ preventScroll: true });
    previewButton.current = null;
  }, [previewing, attempt]);
  async function preview(button, match) {
    if (previewRequest.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    previewRequest.current = controller;
    setPreviewError(false);
    try {
      const data = await activityRequest(matchPath, { signal });
      if (signal.aborted) return;
      const photoId = imageMatches(data, article.id)?.[match.key];
      const href = buildPhotoFocusUrl(projectId, photoId);
      if (!readPhotoFocusIntent(href) || String(photoId) !== String(match.photoId)) throw Error('MATCH_CHANGED');
      if (!match.local) {
        if (navigate(href)) onClose();
      } else {
        // The list can be refreshed or reordered while authorization is in flight.
        const current = currentMatch.current?.(match.key);
        if (String(current?.photoId) !== String(photoId)) throw Error('MATCH_CHANGED');
        previewButton.current = button;
        current.preview();
      }
    } catch (error) {
      if (!signal.aborted) {
        setUnavailableMatches(previous => new Set(previous).add(match.key));
        const denied = isArticleAccessDenied(error);
        setPreviewError(denied ? 'denied' : error.message === 'MATCH_CHANGED' ? 'changed' : 'failed');
        body.current?.focus({ preventScroll: true });
      }
    } finally {
      if (previewRequest.current === controller) previewRequest.current = null;
    }
  }
  function handleKey(event) {
    if (previewing || event.defaultPrevented || isComposingKey(event)) return;
    if (event.key === 'Tab') cycleDialogTab(event, dialog.current);
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  }

  function renderBody() {
    if (!detail) return <p role="status" className="album-reader__note">正在加载正文…</p>;
    if (detail.blocks?.length) {
      const blocks = <ArticleBlocks path={path} blocks={detail.blocks} matchImage={matchArticleImage}
        onPreview={preview} partialImages={partialImages} />;
      const wechat = !hasMissingImages && original.startsWith('https://mp.weixin.qq.com/s') &&
        typeof detail.layout === 'string' && detail.layout.trim();
      return <>
        {wechat ? <React.Suspense fallback={<p role="status" className="album-reader__note">正在加载排版…</p>}>
          <ArticleLayout path={path} layout={detail.layout} blocks={detail.blocks} matchImage={matchArticleImage}
            onPreview={preview} previewing={previewing} observeImages={observeImages} validImage={validImage}>
            {blocks}
          </ArticleLayout>
        </React.Suspense> : blocks}
        {detail.partial && !hasMissingImages && <p role="status" className="album-reader__note">部分图文未收录。</p>}
      </>;
    }
    const summary = !detail.accessDenied && (detail.summary || article.summary);
    return <>
      {summary && <><h3>摘要</h3><p>{summary}</p></>}
      {detail.failed ? <div role="alert" className="album-reader__note">正文暂时无法加载
        <Button size="small" onClick={() => {
          if (!detail.accessDenied) setDetail(null);
          setAttempt(n => n + 1);
        }}>重试</Button>
      </div> : <p role="status" className="album-reader__note">暂未收录正文。</p>}
    </>;
  }

  return createPortal(<div className="mamage-modal-mask album-reader-mask" inert={previewing}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <GlassPopoverPanel className="mamage-modal album-reader" role="dialog" aria-modal="true"
      ref={dialog} tabIndex={-1} aria-labelledby={titleId} onKeyDown={handleKey}>
      <div className="mamage-modal-header">
        <span><BookOpen size={17} aria-hidden="true" />文章阅读</span>
        <WriteFromArticle article={{ ...article, projectId }} onWrite={detail?.accessDenied ? undefined : onWrite} />
        {canOpenOriginal && <a className="album-reader__original" href={original} target="_blank" rel="noopener noreferrer">
          打开原文<ArrowUpRight size={14} aria-hidden="true" />
        </a>}
        <button type="button" className="mamage-modal-close" aria-label="关闭" onClick={onClose}><X aria-hidden="true" /></button>
      </div>
      <div className="mamage-modal-body" ref={body} tabIndex={0} role="region" aria-label="文章正文">
        <article>
          <h2 id={titleId}>{title}</h2>
          {article.meta && <p className="album-reader__meta">{article.meta}</p>}
          {albums.length > 1 && <GlassSelect className="album-reader__scope" aria-label="配图相册"
            value={projectId} onChange={onAlbumChange} wrapLabels options={albums} />}
          {!previewError && (located.lookup || located.label) && <div className="album-reader__matches" role="status">
            {albums.length === 1 && <span className="album-reader__single-scope">{albums[0].label}</span>}
            {located.label && <span>{located.label}</span>}
            {located.lookup && <Button size="small" onClick={located.lookup}>查找本册照片</Button>}
          </div>}
          {imageCounts?.missing > 0 && <p role="status" className="album-reader__archive-note">
            {partialImages
              ? `仅部分配图已存档（${imageCounts.saved}/${imageCounts.saved + imageCounts.missing} 张）`
              : `配图未存档（${imageCounts.missing} 张）`}
          </p>}
          {detail?.archiveRetry && imageCounts?.missing > 0 && <div className="album-reader__image-note">
            {archiveResult?.reason && <span role="status">{archiveImageMessage(archiveResult)}</span>}
            <ArticleArchiveRetry eventId={detail.archiveRetry.eventId} assetId={article.id}
              images={archiveResult || { retryable: true }} onResult={images => {
                setArchiveResult(images);
                if (images?.saved > imageCounts.saved) setAttempt(n => n + 1);
              }} />
          </div>}
          {previewError && <div role="status" className="album-reader__matches">
            {refreshMatches && previewError !== 'denied' ? <>
              <span>{previewError === 'changed' ? '配图已变化，请重新查找。' : '暂时无法核对配图。'}</span>
              <Button size="small" onClick={recheck}>重新查找</Button>
            </> : <span>本册照片已不可用，请刷新相册后再试。</span>}
          </div>}
          {renderBody()}
        </article>
      </div>
    </GlassPopoverPanel>
  </div>, document.body);
}

export default function AlbumArticleReader(props) {
  const [choice, setChoice] = React.useState(null);
  const albums = props.locateMatchedPhotos ? (props.albums || []).map(album => ({
    value: album.projectId,
    label: [album.title, album.sectionName].filter(Boolean).join(' · ') || '未命名相册',
  })) : [];
  const projectId = choice?.article === props.article && albums.some(a => a.value === choice.value)
    ? choice.value : props.projectId;
  // Swapping albums starts with a fresh permission check. The previous
  // image URLs and any pending navigation are disposed with the reader.
  return <ArticleReader key={`${projectId}:${props.article.id}`} {...props} projectId={projectId} albums={albums}
    onAlbumChange={value => {
      if (props.visit) {
        props.visit.projectId = value;
        props.visit.position = 0;
      }
      setChoice({ article: props.article, value });
    }} />;
}
