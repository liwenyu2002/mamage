import React from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, BookOpen, ZoomIn, X } from 'lucide-react';
import { activityRequest } from './activityAssetsApi';
import { GlassPopoverPanel } from './components/liquid-glass/glass-popover';
import { request } from './services/request';
import { Button } from './ui';
import { cycleDialogTab, useModalFocus } from './ui/dialogFocus';
import { isComposingKey } from './utils/keyboard';
import './AlbumArticleReader.css';

const validImage = block => block.type === 'image' && typeof block.key === 'string' && /^[a-f0-9]{64}$/.test(block.key);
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
  const [thumbFailed, setThumbFailed] = React.useState(false);
  const { key, width, height, alt } = block;
  React.useEffect(() => observeImages(path, frame.current.closest('.mamage-modal-body'),
    new Map([[frame.current, [{ key, show: setUrl }]]])), [path, key]);

  const src = url === '' && !thumbFailed ? match?.thumbSrc : url;
  const ratio = Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
    ? `${width} / ${height}` : '16 / 9';
  const media = src
    ? <img src={src} alt={alt || ''} decoding="async" style={{ aspectRatio: `auto ${ratio}` }}
      onError={() => url ? setUrl('') : setThumbFailed(true)} />
    : <span className="album-reader__placeholder" style={{ aspectRatio: ratio }}>
      {url === null ? '正在加载配图…' : '配图暂时无法显示'}
    </span>;
  return <figure ref={frame}>
    {match ? <button type="button" className="album-reader__photo" aria-haspopup="dialog"
      aria-label={alt ? `预览本册照片：${alt}` : '预览本册照片'} onClick={event => onPreview(event.currentTarget, match)}>
      {media}
      <span className="album-reader__badge"><ZoomIn size={14} aria-hidden="true" />本册{!url && src && ' · 缩略图'}</span>
    </button> : media}
    {caption && <figcaption>{caption}</figcaption>}
  </figure>;
}

function ArticleBlocks({ path, blocks, matchImage, onPreview }) {
  return blocks.map((block, i) => {
    const { type, text, key } = block;
    if (type === 'image') {
      const next = blocks[i + 1];
      const caption = next?.type === 'caption' && next.text;
      if (!validImage(block)) {
        return <p key={i} className="album-reader__note">{caption || '配图暂时无法显示'}</p>;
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

export default function AlbumArticleReader({ projectId, article, matchImage, previewing, onClose, onWrite }) {
  const titleId = React.useId();
  const dialog = React.useRef(null);
  const body = React.useRef(null);
  const previewButton = React.useRef(null);
  const [detail, setDetail] = React.useState(null);
  const [attempt, setAttempt] = React.useState(0);
  const path = `/albums/${projectId}/articles/${article.id}`;

  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    activityRequest(path, { signal }).then(data => {
      if (!signal.aborted) setDetail(data);
    }).catch(() => { if (!signal.aborted) setDetail({ failed: true }); });
    return () => controller.abort();
  }, [path, attempt]);

  // Keep the scroll container and its object URLs alive underneath the album viewer.
  useModalFocus(true, dialog, true);
  React.useLayoutEffect(() => {
    if (previewing) return;
    (previewButton.current?.isConnected ? previewButton.current : body.current).focus({ preventScroll: true });
    previewButton.current = null;
  }, [previewing, attempt]);
  function preview(button, match) {
    previewButton.current = button;
    match.preview();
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
      const blocks = <ArticleBlocks path={path} blocks={detail.blocks} matchImage={matchImage} onPreview={preview} />;
      const wechat = article.link?.startsWith('https://mp.weixin.qq.com/s') &&
        typeof detail.layout === 'string' && detail.layout.trim();
      return <>
        {wechat ? <React.Suspense fallback={<p role="status" className="album-reader__note">正在加载排版…</p>}>
          <ArticleLayout path={path} layout={detail.layout} blocks={detail.blocks} matchImage={matchImage}
            onPreview={preview} previewing={previewing} observeImages={observeImages} validImage={validImage}>
            {blocks}
          </ArticleLayout>
        </React.Suspense> : blocks}
        {detail.partial && <p role="status" className="album-reader__note">部分图文未收录{article.link && '，可打开原文查看'}。</p>}
      </>;
    }
    const summary = detail.summary || article.summary;
    return <>
      {summary && <><h3>摘要</h3><p>{summary}</p></>}
      {detail.failed ? <div role="alert" className="album-reader__note">正文暂时无法加载
        <Button size="small" onClick={() => { setDetail(null); setAttempt(n => n + 1); }}>重试</Button>
      </div> : <p role="status" className="album-reader__note">暂未收录正文{article.link && '，可打开原文阅读'}。</p>}
    </>;
  }

  return createPortal(<div className="mamage-modal-mask album-reader-mask" inert={previewing}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <GlassPopoverPanel className="mamage-modal album-reader" role="dialog" aria-modal="true"
      ref={dialog} tabIndex={-1} aria-labelledby={titleId} onKeyDown={handleKey}>
      <div className="mamage-modal-header">
        <span><BookOpen size={17} aria-hidden="true" />文章阅读</span>
        {onWrite && article.eventId && <Button theme="borderless" size="small" className="album-reader__write"
          onClick={() => onWrite(article)}>用于写稿</Button>}
        {article.link && <a href={article.link} target="_blank" rel="noopener noreferrer">
          打开原文<ArrowUpRight size={16} aria-hidden="true" />
        </a>}
        <button type="button" className="mamage-modal-close" aria-label="关闭" onClick={onClose}><X aria-hidden="true" /></button>
      </div>
      <div className="mamage-modal-body" ref={body} tabIndex={0} role="region" aria-label="文章正文">
        <article>
          <h2 id={titleId}>{article.title}</h2>
          {article.meta && <p className="album-reader__meta">{article.meta}</p>}
          {renderBody()}
        </article>
      </div>
    </GlassPopoverPanel>
  </div>, document.body);
}
