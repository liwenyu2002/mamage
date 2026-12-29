import React from 'react';
import { ZoomIn } from 'lucide-react';
import { sanitizeRawHtml } from './wechat/articleMarkup';

const tags = new Set(('section div p span br hr strong b i em u s small sub sup mark font a ' +
  'h1 h2 h3 h4 h5 h6 blockquote pre code ul ol li table thead tbody tr th td figure figcaption img ' +
  'svg g path rect circle ellipse line polyline polygon text tspan foreignObject animateTransform').split(' '));
const attrs = new Set(('style alt data-article-image data-article-bg width height colspan rowspan ' +
  'viewBox preserveAspectRatio x y x1 y1 x2 y2 d cx cy r rx ry points fill stroke stroke-width opacity transform ' +
  'type attributeName attributeType dur values from to by begin end keyTimes keySplines calcMode repeatCount restart').split(' '));

const cssFunction = /^(?:rgba?|hsla?|(?:linear|radial)-gradient|calc|min|max|clamp|matrix|translate|scale|rotate|skew)(?:[xyz]|3d)?$/i;

// The composer allows remote resources. Inspect inert markup before its parser and
// check the final DOM again, including CSS functions and SVG animation targets.
function checkMarkup(content) {
  for (const node of content.querySelectorAll('*')) {
    if (!tags.has(node.localName)) return false;
    for (const { name, value } of [...node.attributes]) {
      if (/^(on|src|href|xlink:href|background|is$)/i.test(name)) return false;
      if (!attrs.has(name)) node.removeAttribute(name);
      else if (name !== 'alt') {
        if (/\\|\/\*|@|:\/\//.test(value)) return false;
        for (const [, fn] of value.matchAll(/(?:^|[^\w-])([\w-]+)\s*(?=\()/g)) {
          if (!cssFunction.test(fn)) return false;
        }
      }
    }
    if (node.localName === 'animateTransform' && node.getAttribute('attributeName') !== 'transform') return false;
  }
  return true;
}

// Older archives sometimes kept only the white opening frame of an animated
// header. Inspect tiny, opaque, still WebP banners only. Never sample a live
// animation or hide text, captions, panels or ordinary illustrations.
async function collapseBlankHeader(section, img, url, blob) {
  if (blob?.type !== 'image/webp' || blob.size > 4096) return;
  try {
    if (await blob.slice(12, 16).text() !== 'VP8 ') return;
    await img.decode();
    const { naturalWidth: w, naturalHeight: h } = img;
    if (w < 320 || h < 60 || w < h || w * h > 1000000 || !img.isConnected || img.src !== url) return;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const data = new Uint32Array(ctx.getImageData(0, 0, w, h).data.buffer);
    for (let i = 0; i < data.length; i++) if (data[i] !== 0xffffffff) return;
    section.hidden = true;
  } catch { /* If decoding or canvas access fails, preserve the source layout. */ }
}

function prepareLayout(layout, blocks, validImage) {
  const template = document.createElement('template');
  template.innerHTML = layout;
  if (!checkMarkup(template.content)) return null;
  template.innerHTML = sanitizeRawHtml(template.innerHTML);
  const content = template.content;
  if (!checkMarkup(content)) return null;

  // Require each occurrence from the text in order. A carousel may paint a
  // previously consumed image again as a background or a looping frame.
  const ordered = blocks.filter(validImage);
  const seen = new Map();
  let index = 0;
  const images = new Map();
  for (const node of content.querySelectorAll('img, [data-article-image], [data-article-bg]')) {
    const img = node.localName === 'img';
    if (img ? node.hasAttribute('data-article-bg') : node.hasAttribute('data-article-image')) return null;
    const key = img ? node.dataset.articleImage : node.dataset.articleBg;
    const block = ordered[index]?.key === key ? ordered[index++] : seen.get(key);
    if (!block || (!img && !['section', 'svg'].includes(node.localName))) return null;
    seen.set(key, block);
    if (img) {
      node.alt ||= block.alt || '';
      node.decoding = 'async';
    }
    // Observe the whole animation so the next frame is ready before it slides in.
    const frame = node.closest('foreignObject');
    const target = frame ? frame.closest('svg') : node;
    if (frame && (!target || !('IntersectionObserver' in window))) return null;
    if (!images.has(target)) images.set(target, []);
    const section = node.parentElement;
    const header = img && key === blocks[0]?.key && !node.alt
      && node.style.width === '100%' && section === content.firstElementChild && section?.localName === 'section'
      && !section.textContent.trim() && section.childElementCount === 1 && !section.hasAttribute('data-article-bg');
    function show(url, blob, ready) {
      if (img) {
        if (url) {
          node.onload = ready;
          node.onerror = () => { node.alt ||= '配图暂时无法显示'; };
          node.src = url;
          if (header) collapseBlankHeader(section, node, url, blob);
        } else node.alt ||= '配图暂时无法显示';
      } else if (url) {
        node.style.backgroundImage = `url("${url}")`;
        ready();
      }
    }
    images.get(target).push({ key, frame, alt: block.alt || node.getAttribute('alt'), show });
  }
  // An incomplete layout must never hide the text or a known illustration.
  if (index !== ordered.length || !content.textContent.trim()) return null;

  // Slotted buttons stay in the dialog's tab order. Keep the SVG and its SMIL
  // tree untouched, including templates that disable pointer events on the SVG.
  const groups = [...images].map(([target, frames], index) => {
    let box = target;
    if (target.localName !== 'section') {
      box = document.createElement('span');
      box.style.display = target.localName === 'img' && target.style.width !== '100%' ? 'inline-block' : 'block';
      box.style.maxWidth = '100%';
      target.replaceWith(box);
      box.append(target);
    }
    box.style.position ||= 'relative';
    const slot = document.createElement('slot');
    slot.name = 'photo-' + index;
    box.append(slot);
    return { box, frames, slot: slot.name };
  });
  const root = document.createElement('div');
  const styles = document.createElement('style');
  styles.textContent = 'p,figure,blockquote{margin:0}img,svg{max-width:100%}img{vertical-align:middle}img:not([src]){min-height:1em;aspect-ratio:16/9}';
  root.append(styles, content);
  return { root, images, groups };
}

function PhotoOverlay({ group, matchImage, onPreview }) {
  const { box, frames, slot } = group;
  const [visibleFrame, setVisibleFrame] = React.useState(frames.at(-1));
  const active = frames.length === 1 ? frames[0] : visibleFrame;
  React.useEffect(() => {
    if (frames.length < 2) return;
    // Frames are painted in document order. The topmost frame covering the
    // middle of the viewport is the one the reader sees during a translation.
    const visible = new Set();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.intersectionRatio >= 0.5) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      setVisibleFrame(frames.findLast(item => visible.has(item.frame)));
    }, { root: box, threshold: 0.5 });
    for (const item of frames) observer.observe(item.frame);
    return () => observer.disconnect();
  }, [box, frames]);
  const match = active && matchImage(active);
  if (!match) return null;
  return <button slot={slot} type="button" className="album-reader__photo" aria-haspopup={match.photoId ? undefined : 'dialog'}
    aria-label={active.alt ? `${match.label}：${active.alt}` : match.label}
    onClick={event => onPreview(event.currentTarget, match)}>
    <span className="album-reader__badge"><ZoomIn size={14} aria-hidden="true" />本册</span>
  </button>;
}

export default function AlbumArticleLayout({
  layout, blocks, validImage, observeImages, matchImage, onPreview, previewing, children,
}) {
  const host = React.useRef(null);
  const [loaded, setLoaded] = React.useState(null);
  const article = React.useMemo(() => {
    try { return prepareLayout(layout, blocks, validImage); } catch { return null; }
  }, [layout, blocks, validImage]);
  React.useLayoutEffect(() => {
    if (!article) return;
    const el = host.current;
    const shadow = el.shadowRoot || el.attachShadow({ mode: 'open' });
    shadow.replaceChildren(article.root);
    let disposed = false;
    const images = new Map([...article.images].map(([target, frames]) => [target, frames.map(frame => ({
      ...frame,
      show(url, blob) {
        frame.show(url, blob, () => {
          if (disposed) return;
          setLoaded(previous => {
            const frames = previous?.article === article ? previous.frames : new Set();
            if (frames.has(frame)) return previous;
            return { article, frames: new Set(frames).add(frame) };
          });
        });
      },
    }))]));
    const stop = observeImages(el.closest('.mamage-modal-body'), images);
    return () => {
      disposed = true;
      stop();
    };
  }, [article, observeImages]);
  React.useLayoutEffect(() => {
    if (!previewing || !article) return;
    const playing = [...article.root.querySelectorAll('svg')].filter(svg => !svg.ownerSVGElement && !svg.animationsPaused());
    for (const svg of playing) svg.pauseAnimations();
    return () => { for (const svg of playing) svg.unpauseAnimations(); };
  }, [article, previewing]);
  if (!article) return children;
  return <div ref={host} className="album-reader__layout">
    {article.groups.map(group => <PhotoOverlay key={group.slot} group={group}
      matchImage={frame => loaded?.article === article && loaded.frames.has(frame) ? matchImage(frame.key) : null}
      onPreview={onPreview} />)}
  </div>;
}
