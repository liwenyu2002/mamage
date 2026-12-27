import { hasOpenModal, isComposingKey } from '../utils/keyboard';
// 公众号排版器 v3 画布编辑组件。契约：
// /private/tmp/claude-501/-Users-liwenyu/f413e1a5-8f0f-436d-b775-8c9faffa99f1/scratchpad/canvas-editor-contracts.md
// 约束：本文件对 doc 的所有结构性修改一律通过 onChange(nextDoc[, opts]) 交给调用方，自身不持有 doc 状态、
// 不做撤销/重做（历史栈是调用方 createHistory 的职责，这里只在 opts.transient 上如实标注"是否为打字中间态"）；
// 不改动 WechatComposer.jsx / themes.js / builtinBlocks*.js / wechatExport.js，样式渲染只经 applyBlock。
import React from 'react';
import DOMPurify from '../utils/articlePurifier';
import PreviewBody from '../ui/PreviewBody';
import { Modal } from '../ui';
import useMaxWidth from '../useMaxWidth';
import { applyBlock, escapeHtml, BUILTIN_BLOCKS_BY_ID, DEFAULT_BLOCK_IDS, paragraphTypography, WECHAT_THEMES, sectionParts } from './themes.js';
import {
  makeUid, sanitizeParaHtml, sanitizeRawHtml, rawBlockPreview,
  splitRawHtml, applyRawImgStyle, describeRawPhoto, isRawPhotoEl, listRawPhotos, splitPastedToParagraphs,
  spacingToStyleObject, setElBoxStyle, readElBoxFromEl, applyElBoxToEl } from
'./docModel.js';
import NumInput from './NumInput.jsx';
import { beginDrag, registerDropZone } from './pointerDrag.js';
import { applyThemeMasksToEl, derivePalette } from './themeColor.js';
import { imageRuns, setImageRunColumns, splitGallery, mergeGallery } from './imageGroups';
import { GALLERY_STYLES_BY_ID, galleryLayoutTree, galleryNodeStyle } from './galleryStyles';
import { observedGalleryHtml } from './observedGallery';
import { replacementError, styleDropBlock } from './styleReplacement';
import { MAX_WECHAT_GROUP_PHOTOS } from '../utils/newsImageGroups';
import './canvas.css';

// 画布主渲染路径的客户端兜底清洗：样式块的 htmlTemplate 可能来自"我的库"或收藏快照，
// 后端手写正则清洗存在 <svg/onload=> 一类分隔符绕过，这里对 applyBlock 产出统一过一遍 DOMPurify，
// 与 renderBlockPreview/ImportPreviewModal/docToHtml 的口径一致（style/referrerpolicy 放行，禁可执行标签）。
function blockPreview(html) {
  return DOMPurify.sanitize(String(html || ''), {
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input'],
    ADD_ATTR: ['style', 'referrerpolicy'],
    RETURN_DOM_FRAGMENT: true,
  });
}

function GallerySlots({ node, weight, children }) {
  return <section style={galleryNodeStyle(node, weight)}>{node.children ?
    node.children.map((child, i) => <GallerySlots key={i} node={child} weight={node.direction === 'row' && !node.css?.justifyContent ? node.weights?.[i] || 1 : null}>{children}</GallerySlots>) :
    node.text != null ? node.text : children[node.index]}</section>;
}

// 占位 token 用于"先占位渲染整块模板，再把 content/caption 槽位换成可编辑 span"的两段式渲染——
// applyBlock 是纯字符串替换，不认识 contentEditable，槽位包装必须由本文件在渲染后手工处理。
// 用 \u0000 是因为它绝不会出现在正常文案里，且在 split/join 阶段就已被替换掉，不会真正进入 innerHTML。
const SLOT_TOKEN = '\u0000CVE_SLOT\u0000';

// 根据鼠标 Y 坐标与已渲染块的外包矩形，找最近的插入间隙：鼠标落在某块垂直中线之上则插入该块前，
// 否则继续比较下一块；全部块都在鼠标上方（含空画布）则插入末尾/顶部。
// top 是指示线相对画布外边框（getBoundingClientRect().top）的像素偏移，供指示线定位用。
function computeDropTarget(clientY, blockEls, canvasTop, clientX) {
  const startIndex = (element) => Number(element.dataset.cveDropStart);
  const endIndex = (element) => Number(element.dataset.cveDropEnd);
  if (blockEls.length === 0) {
    return { index: 0, top: 16 };
  }
  for (let i = 0; i < blockEls.length; i += 1) {
    const rect = blockEls[i].getBoundingClientRect();
    if (blockEls[i].classList.contains('cve-block') && blockEls[i].parentElement.classList.contains('cve-image-group')) {
      let end = i + 1;
      while (end < blockEls.length && blockEls[end].parentElement === blockEls[i].parentElement &&
      Math.abs(blockEls[end].getBoundingClientRect().top - rect.top) < 2) end++;
      const row = blockEls.slice(i, end).map((el) => el.getBoundingClientRect());
      if (clientY >= rect.top && clientY <= Math.max(...row.map((cell) => cell.bottom))) {
        const before = row.findIndex((cell) => clientX < cell.left + cell.width / 2);
        return { index: before < 0 ? endIndex(blockEls[end - 1]) : startIndex(blockEls[i + before]), top: rect.top - canvasTop - 6 };
      }
    }
    const mid = rect.top + rect.height / 2;
    if (clientY < mid) {
      return { index: startIndex(blockEls[i]), top: rect.top - canvasTop - 6 };
    }
  }
  const lastRect = blockEls[blockEls.length - 1].getBoundingClientRect();
  return { index: endIndex(blockEls[blockEls.length - 1]), top: lastRect.bottom - canvasTop + 6 };
}

function visibleDropElements(canvas) {
  return [...canvas.querySelectorAll('[data-cve-drop-start]')].filter((element) => {
    const bounds = element.getBoundingClientRect();
    return bounds.width > 0 && bounds.height > 0;
  });
}

// 换色面板固定 8 色：5 个内置主题色（保持与 WECHAT_THEMES 同源，主题色改了这里自动跟着变）+
// 3 个额外点缀色，凑够契约要求的"8 色小面板"。
const EXTRA_ACCENTS = ['#6c3fc5', '#0f766e', '#c2185b'];
const ACCENT_SWATCHES = WECHAT_THEMES.map((t) => t.accent).concat(EXTRA_ACCENTS).slice(0, 8);

const SLOT_PLACEHOLDER_BY_TYPE = {
  h2: '点击输入标题',
  h3: '点击输入标题',
  body: '点击输入正文',
  quote: '点击输入引用文字',
  signoff: '点击输入落款文字'
};
const CAPTION_PLACEHOLDER = '点击添加图注（可选）';
const PARA_PLACEHOLDER = '点击输入正文…';

// 空图片卡兜底占位图：内联 SVG，避免 <img src=""> 在部分浏览器下触发对当前页面地址的多余请求
const EMPTY_IMAGE_PLACEHOLDER = 'data:image/svg+xml;utf8,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#f2f2f2"/><text x="320" y="188" font-size="20" fill="#999" text-anchor="middle">点击选择图片</text></svg>'
);

// 复制块=深拷贝换新 uid：JSON 往返而非浅 spread，防止将来 DocBlock 出现嵌套字段时被两个块共享引用。
function cloneBlockWithNewUid(block) {
  const cloned = JSON.parse(JSON.stringify(block));
  cloned.uid = makeUid();
  return cloned;
}

// ---------------------------------------------------------------------------
// 文字样式命令（秀米式）：全部作用于当前 selection，前提是选区落在指定宿主（本块的
// contenteditable）内——落在别处一律不执行，防止误改其它块/页面输入框。
// execCommand 虽已 deprecated，但公众号排版场景（秀米/135 同款实现）全浏览器仍可用，
// 且是唯一无需自研 Range 引擎的选区级富文本方案。
// ---------------------------------------------------------------------------

function selectionInsideHost(hostEl) {
  const sel = window.getSelection && window.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  const node = sel.anchorNode;
  return !!(node && hostEl && hostEl.contains(node));
}

// 字号可量化选择的具体 px 档（参考秀米字号档，覆盖正文到大字标题）
const TEXT_FONT_SIZES = [12, 13, 14, 15, 16, 17, 18, 20, 22, 24, 28, 32, 36, 48, 64];

// execCommand('fontSize') 只接受 1-7 档：先打成第 7 档，再把产物（styleWithCSS 下是
// span font-size:xxx-large，Safari 可能仍输出 font[size=7]）统一替换为目标 px 的 span。
function applySelectionFontSize(hostEl, px) {
  document.execCommand('styleWithCSS', false, true);
  document.execCommand('fontSize', false, '7');
  hostEl.querySelectorAll('span').forEach((s) => {
    if (s.style && s.style.fontSize === 'xxx-large') s.style.fontSize = `${px}px`;
  });
  hostEl.querySelectorAll('font[size="7"]').forEach((f) => {
    const span = document.createElement('span');
    span.style.fontSize = `${px}px`;
    while (f.firstChild) span.appendChild(f.firstChild);
    f.replaceWith(span);
  });
}

function execTextCommand(hostEl, cmd, value) {
  if (!hostEl || !selectionInsideHost(hostEl)) return false;
  document.execCommand('styleWithCSS', false, true);
  if (cmd === 'fontSize') {
    applySelectionFontSize(hostEl, value);
  } else if (cmd === 'foreColor') {
    document.execCommand('foreColor', false, value);
  } else if (cmd === 'hiliteColor') {
    // 文字底色/高亮：Chrome/Safari 用 hiliteColor（styleWithCSS 下产 span background-color），
    // 个别浏览器（Firefox）只认 backColor，兜底一次
    if (!document.execCommand('hiliteColor', false, value)) document.execCommand('backColor', false, value);
  } else {
    // bold / italic / underline / strikeThrough / superscript / subscript /
    // removeFormat / justifyLeft / justifyCenter / justifyRight / justifyFull
    document.execCommand(cmd, false, null);
  }
  return true;
}

// 块类型 → 布局模式/编辑辅助里显示的中文角标
function blockTypeLabel(block) {
  if (!block) return '块';
  if (block.kind === 'para') return '段落';
  if (block.kind === 'raw') return '容器';
  if (block.kind === 'styled') {
    if ([1, 2, 3].includes(block.headingLevel)) return ['', '一级标题', '二级标题', '三级标题'][block.headingLevel];
    return { h2: '标题', h3: '小标题', quote: '引用', imageCard: '图片', divider: '分隔线', signoff: '落款' }[block.type] || '样式块';
  }
  return '块';
}

// 布局模式元素寻址：从 host(raw-host) 到 target 的 element children 索引路径；resolve 反向定位。
// 与 docModel.setElBoxStyle 用同一口径（element children），两端(live DOM / DOMParser)解析同一 html 树形一致。
function computeLiveElPath(host, target) {
  if (!host || !target || target === host || !host.contains(target)) return null;
  const path = [];
  let node = target;
  while (node && node !== host) {
    const parent = node.parentElement;
    if (!parent) return null;
    const idx = Array.prototype.indexOf.call(parent.children, node);
    if (idx < 0) return null;
    path.unshift(idx);
    node = parent;
  }
  return node === host && path.length ? path : null;
}
function resolveLiveElPath(host, path) {
  let node = host;
  for (let i = 0; i < (path || []).length; i += 1) {
    if (!node || !node.children || !node.children[path[i]]) return null;
    node = node.children[path[i]];
  }
  return node === host ? null : node;
}

// 公众号导入 HTML 里既有占满一行的 section/div，也有图片、徽标等窄元素。
// 前者的“对齐”应作用于内部内容，后者才是移动元素盒子本身；这里用真实渲染尺寸分流，
// 再把判定结果随 patch 一起写入 DOMParser 副本，保证即时预览和持久化使用同一套语义。
function withElementAlignmentMode(el, patch) {
  const next = { ...(patch || {}) };
  if (!el || !el.parentElement) return next;
  const tag = String(el.tagName || '').toLowerCase();
  const isReplacedElement = ['img', 'image', 'svg', 'canvas', 'video'].includes(tag);
  const parent = el.parentElement;
  const rect = el.getBoundingClientRect();
  const parentRect = parent.getBoundingClientRect();
  const parentStyle = window.getComputedStyle ? window.getComputedStyle(parent) : null;
  const padX = parentStyle ?
  (parseFloat(parentStyle.paddingLeft) || 0) + (parseFloat(parentStyle.paddingRight) || 0) :
  0;
  const innerWidth = Math.max(0, parentRect.width - padX);
  const fillsParent = innerWidth > 0 && rect.width >= innerWidth * 0.92;
  const isContainer = !isReplacedElement && (el.children.length > 0 || fillsParent);
  if (Object.prototype.hasOwnProperty.call(next, 'alignH')) next.alignHMode = isContainer ? 'content' : 'box';
  if (Object.prototype.hasOwnProperty.call(next, 'alignV')) next.alignVMode = isContainer ? 'content' : 'parent';
  return next;
}

function resolveStyleBlock(blocksById, block) {
  const map = blocksById || {};
  return map[block.blockId] || BUILTIN_BLOCKS_BY_ID[DEFAULT_BLOCK_IDS[block.type]] || null;
}

// ---------------------------------------------------------------------------
// 分隔线：无内容、无编辑，只走 applyBlock 渲染 + accent
// ---------------------------------------------------------------------------
function DividerView({ styleBlock, accent }) {
  const html = React.useMemo(() => applyBlock(styleBlock, { accent }), [styleBlock, accent]);
  return <PreviewBody className="cve-divider-host" render={blockPreview} value={html} />;
}

// ---------------------------------------------------------------------------
// h2/h3/quote/signoff 共用：整块模板渲染 + content 槽位原地编辑
// ---------------------------------------------------------------------------
// Slot editors stay uncontrolled while typing. Keep the document current for
// autosave and keyboard shortcuts, but record just one undo step on blur.
function slotInput(write) {
  const input = event => {
    if (!event.nativeEvent.isComposing) write(event.target, { transient: true });
  };
  return { onInput: input, onCompositionEnd: input, onBlur: event => write(event.target) };
}

function StyledSlotView({ block, styleBlock, accent, onEdit, bodyStyle, part }) {
  const hostRef = React.useRef(null);

  // 模板骨架只在样式/颜色变化（换样式、换色）时才需要重算；文字内容单独在下面的 effect 里回填，
  // 二者分离是为了避免"打字过程中因为 doc.content 变化触发整段 innerHTML 重写、导致光标跳动"。
  const templateHtml = React.useMemo(
    () => applyBlock(styleBlock, { content: SLOT_TOKEN, accent, part }),
    [styleBlock, accent, part]
  );

  React.useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const active = document.activeElement;
    // 浏览器持有选区，输入时不要用草稿中的文字替换当前节点。
    if (
    active &&
    host.contains(active) &&
    active.getAttribute &&
    active.getAttribute('data-cve-slot') === 'content')
    {
      return;
    }
    const placeholder = escapeHtml(SLOT_PLACEHOLDER_BY_TYPE[block.type] || '点击输入文字');
    const body = block.html == null ? escapeHtml(block.content || '').replace(/&lt;br&gt;/g, '<br>') : sanitizeParaHtml(block.html);
    const slotHtml = `<span data-cve-slot="content" data-cve-placeholder="${placeholder}">${body}</span>`;
    // 先在原始模板上 split/join 塞入可编辑 span（token 含 ，purify 会剥掉故必须在清洗前替换），
    // 再对拼装结果整体过 DOMPurify——恶意模板标签被剥，data-cve-slot span 与 img 存活
    host.replaceChildren(blockPreview(templateHtml.split(SLOT_TOKEN).join(slotHtml)));
    const slot = host.querySelector('[data-cve-slot="content"]');
    if (slot) {
      slot.contentEditable = 'true';
      if (block.kind === 'para') {
        slot.style.display = 'block';
        if (!styleBlock.inheritBody) ['fontSize', 'lineHeight', 'color', 'letterSpacing', 'textAlign', 'textIndent']
          .forEach((key) => { slot.style[key] = bodyStyle?.[key] || ''; });
      }
    }
  }, [templateHtml, block.content, block.html, block.kind, block.type, bodyStyle, styleBlock.inheritBody]);

  const events = slotInput((target, options) => {
    if (target.getAttribute('data-cve-slot') !== 'content') return;
    if (block.kind === 'para') onEdit({ html: sanitizeParaHtml(target.innerHTML) }, options);
    else onEdit({ content: target.innerText, ...(block.html != null ? { html: sanitizeParaHtml(target.innerHTML) } : {}) }, options);
  });
  return <div ref={hostRef} className="cve-styled-host" {...events} />;
}

// ---------------------------------------------------------------------------
// 图片卡：图片点击换图，图注原地编辑（与 StyledSlotView 同一套槽位替换手法）
// ---------------------------------------------------------------------------
function hasBlockImageContainers(image) {
  for (let parent = image.parentElement; parent; parent = parent.parentElement) {
    if (!parent.matches('section, div, p, figure') || (parent.style.display && parent.style.display !== 'block') ||
      ['fit-content', 'max-content', 'min-content'].includes(parent.style.width)) return false;
  }
  return true;
}

function ImageCardView({ block, styleBlock, accent, onImageClick, onEdit }) {
  const hostRef = React.useRef(null);
  const captionOnFocus = React.useRef(null);
  const refreshOnBlur = React.useRef(false);
  const [refreshVersion, refresh] = React.useReducer(version => version + 1, 0);
  const src = block.src && String(block.src).trim() ? block.src : EMPTY_IMAGE_PLACEHOLDER;

  const templateHtml = React.useMemo(
    () => applyBlock(styleBlock, { src: escapeHtml(src), altText: block.altText, caption: SLOT_TOKEN, accent }),
    [styleBlock, accent, src, block.altText]
  );

  React.useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const active = document.activeElement;
    if (
    active &&
    host.contains(active) &&
    active.getAttribute &&
    active.getAttribute('data-cve-slot') === 'caption')
    {
      refreshOnBlur.current = true;
      return;
    }
    refreshOnBlur.current = false;
    const placeholder = escapeHtml(CAPTION_PLACEHOLDER);
    const slotHtml = `<span data-cve-slot="caption" data-cve-placeholder="${placeholder}">${escapeHtml(block.caption || '')}</span>`;
    const fragment = blockPreview(templateHtml.split(SLOT_TOKEN).join(slotHtml));
    const slot = fragment.querySelector('[data-cve-slot="caption"]');
    if (slot) slot.contentEditable = 'true';
    const img = fragment.querySelector('img');
    // 内置模板规定图片一律不带 class（存活规则禁止 class=），这里赋值不存在覆盖冲突的风险
    if (img) {
      img.className = 'cve-image-click-target';
      // 画布内的 imgStyle 预览：宽度/圆角直接内联，裁切用 aspect-ratio+object-fit（现代浏览器）；
      // 导出走 docToHtmlRaw 的 padding-bottom 容器方案，两者视觉一致
      const st = block.imgStyle || {};
      const narrowed = st.widthPct && st.widthPct < 100;
      img.style.width = narrowed ? `${st.widthPct}%` : '';
      img.style.display = narrowed ? 'block' : '';
      img.style.marginLeft = narrowed ? 'auto' : '';
      img.style.marginRight = narrowed ? 'auto' : '';
      img.style.borderRadius = st.radius ? `${st.radius}px` : '';
      img.style.aspectRatio = st.aspect ? st.aspect.replace(':', ' / ') : '';
      img.style.objectFit = st.aspect ? 'cover' : '';
      img.decoding = 'async';
      // An explicit width and aspect ratio reserve the crop's space before the image loads.
      if (narrowed && img.style.aspectRatio && hasBlockImageContainers(img)) img.loading = 'lazy';
    }
    host.replaceChildren(fragment);
  }, [templateHtml, block.caption, block.imgStyle, refreshVersion]);

  const handleClick = (e) => {
    if (e.target && e.target.tagName === 'IMG') onImageClick();
  };
  const handleFocus = (event) => {
    if (event.target.matches('[data-cve-slot="caption"]')) captionOnFocus.current = event.target.innerText;
  };
  const events = slotInput((target, options) => {
    if (!target.matches('[data-cve-slot="caption"]')) return;
    const caption = target.innerText;
    if (options || caption !== captionOnFocus.current || refreshOnBlur.current) onEdit({ caption }, options);
    if (!options && refreshOnBlur.current) refresh();
  });

  return <div ref={hostRef} className="cve-imagecard-host" onClick={handleClick} onFocus={handleFocus} {...events} />;
}

// ---------------------------------------------------------------------------
// 普通段落：整段 contentEditable，非受控 DOM（同上，避免打字中间态触发 innerHTML 重写）
// ---------------------------------------------------------------------------
function ParaView({ block, bodyStyle, onTransient, onCommit, onPasteParagraphs }) {
  const ref = React.useRef(null);

  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (document.activeElement === el) return; // 编辑中：外部 doc.html 的回写不覆盖正在输入的 DOM
    el.innerHTML = block.html || '';
  }, [block.html]);

  const handleInput = (e) => onTransient(e.currentTarget.innerHTML);
  const handleBlur = (e) => onCommit(e.currentTarget.innerHTML);
  // 粘贴：从 Word/富文本编辑器复制的多段文字要还原成多段（一段一块），而不是塞进一个块合并成一段。
  // 拿剪贴板 text/html（Word 带 <p> 分段）切段；≥2 段交给父组件拆成多个 para 块；单段仍降级为纯文本
  // 插入光标处（沿用既有口径，不带入 Word 的杂色/字号）。
  const handlePaste = (e) => {
    e.preventDefault();
    const clipboard = e.clipboardData || window.clipboardData;
    const html = clipboard ? clipboard.getData('text/html') : '';
    const text = clipboard ? clipboard.getData('text/plain') : '';
    const paras = splitPastedToParagraphs(html, text);
    if (paras.length > 1 && onPasteParagraphs) {
      onPasteParagraphs(block.uid, paras);
      return;
    }
    if (document.execCommand) {
      document.execCommand('insertText', false, text);
    } else {
      e.currentTarget.appendChild(document.createTextNode(text));
    }
  };

  return (
    <p
      ref={ref}
      className="cve-para"
      contentEditable
      suppressContentEditableWarning
      data-cve-placeholder={PARA_PLACEHOLDER}
      style={bodyStyle}
      onInput={handleInput}
      onBlur={handleBlur}
      onPaste={handlePaste} />);


}

// ---------------------------------------------------------------------------
// 整文导入的原样内容块：保留原文全部内联样式的富 HTML，整块 contentEditable 改字，
// 结构（换样式/换色/槽位）操作不适用；失焦提交时过 sanitizeRawHtml 白名单清洗
// ---------------------------------------------------------------------------
function RawView({ block, activeImgIndex, themePalette, hostStyle, editable = true, onTransient, onCommit, onSelectImg }) {
  const ref = React.useRef(null);
  const liveHtml = React.useRef(null);
  const appliedPalette = React.useRef(null);

  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const html = block.html || '';
    // The editor already displays its own input. An external refresh may replace or remove that content.
    const syncHtml = html !== liveHtml.current;
    if (syncHtml && el.innerHTML !== html) el.innerHTML = html;
    liveHtml.current = html;
    if (syncHtml || appliedPalette.current !== themePalette) {
      applyThemeMasksToEl(el, themePalette);
      appliedPalette.current = themePalette;
    }
  }, [block.html, themePalette]);

  // 选中照片的高亮标记直接打在 DOM 属性上（innerHTML 非 React 管理，无法走 className）。
  // 「照片」= <img>/svg <image>/带 background-image 的元素，文档序统一编号（与 docModel.listRawPhotos 同口径）。
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const photos = Array.from(el.querySelectorAll('*')).filter(isRawPhotoEl);
    photos.forEach((p, i) => {
      if (i === activeImgIndex) p.setAttribute('data-cve-img-active', '1');else
      p.removeAttribute('data-cve-img-active');
    });
  }, [activeImgIndex, block.html]);

  const handleInput = (event) => {
    liveHtml.current = event.currentTarget.innerHTML;
    onTransient(liveHtml.current);
  };
  const handleBlur = (e) => onCommit(e.currentTarget.innerHTML);
  // svg <text>/<tspan> 的文字用 contentEditable 改不动（svg 文本非 HTML 可编辑文本），双击就地改：
  // 取当前文字→轻量 prompt→写回 textContent→提交。普通 HTML 文字仍是整块 contentEditable 直接打字。
  const handleDoubleClick = (e) => {
    const t = e.target;
    if (!t || !t.tagName) return;
    const tag = (t.tagName.baseVal || t.tagName || '').toLowerCase();
    const textEl = tag === 'tspan' || tag === 'text' ? t : t.closest && t.closest('text');
    if (!textEl) return;
    e.preventDefault();
    const cur = textEl.textContent || '';
     
    const next = window.prompt('修改文字', cur);
    if (next != null && next !== cur) {
      textEl.textContent = next;
      onCommit(ref.current.innerHTML);
    }
  };
  // 点照片=选中该图（工具条切图片样式区，支持换图/编辑），不进入文字编辑语义。
  const selectPhoto = (node) => {
    const photos = Array.from(ref.current.querySelectorAll('*')).filter(isRawPhotoEl);
    const idx = photos.indexOf(node);
    onSelectImg(idx >= 0 ? idx : null);
  };
  const handleClick = (e) => {
    // 1) 直接命中：从点击目标向上找最近的照片元素
    let node = e.target;
    while (node && node !== ref.current && !isRawPhotoEl(node)) node = node.parentElement;
    if (node && node !== ref.current && isRawPhotoEl(node)) {selectPhoto(node);return;}
    // 2) 几何兜底：轮播/彩色层等图层是 pointer-events:none，点击会穿透、接不到照片元素。
    //    改在点击坐标上人工命中测试——取 rect 包含该点的照片里「可见 + 文档序最靠后(绘制最上层)」的那张。
    const photos = Array.from(ref.current.querySelectorAll('*')).filter(isRawPhotoEl);
    const x = e.clientX,y = e.clientY;
    const hits = photos.filter((p) => {
      const r = p.getBoundingClientRect();
      return r.width >= 1 && r.height >= 1 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    });
    const visible = hits.filter((p) => {
      const s = window.getComputedStyle(p);
      return parseFloat(s.opacity) > 0.01 && s.visibility !== 'hidden' && s.display !== 'none';
    });
    const pool = visible.length ? visible : hits;
    if (pool.length) {selectPhoto(pool[pool.length - 1]);return;}
    onSelectImg(null);
  };

  return (
    <div
      ref={ref}
      className="cve-raw-host"
      contentEditable={editable}
      suppressContentEditableWarning
      style={hostStyle}
      onInput={handleInput}
      onBlur={handleBlur}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick} />);


}

// ---------------------------------------------------------------------------
// 浮动块工具条（两行）：第一行结构操作（上移/下移/复制/删除/换样式/换色/拆分/后插段落），
// 第二行按块类型上下文出现——para/raw=文字样式（B/I/U/字号/字色/对齐/清除，作用于选区），
// imageCard 或 raw 内选中图片=图片样式（宽度/圆角/裁切/换图）。
// 第二行按钮一律在 pointerdown 阶段 preventDefault+stopPropagation：不夺走 contenteditable
// 焦点（否则选区塌掉 execCommand 落空），也不触发块级选中/拖拽。
// ---------------------------------------------------------------------------

const IMG_WIDTH_CHOICES = [50, 75, 100];
const IMG_RADIUS_CHOICES = [{ label: '直角', v: 0 }, { label: '圆角', v: 8 }, { label: '大圆', v: 16 }];
const IMG_ASPECT_CHOICES = [{ label: '原图', v: null }, { label: '1:1', v: '1:1' }, { label: '4:3', v: '4:3' }, { label: '16:9', v: '16:9' }];
const TEXT_COLOR_CHOICES = ['#111111', '#666666', '#c0392b', '#1f4e8c', '#2f9e44', '#e8590c', '#7048e8', '#0c8599'];
// 文字底色/高亮档；transparent = 清除底色
const TEXT_HL_CHOICES = ['#fff3b0', '#ffd6e0', '#d6f5d6', '#d6e4ff', '#ffe0c7', '#e8e8e8', 'transparent'];

function toolbarRowGuard(e) {
  e.preventDefault();
  e.stopPropagation();
}

// Splitting recreates the image elements. If the preceding photos haven't
// regained their intrinsic size, scrolling now would land several photos off.
async function focusSplitPhoto(canvas, uid, group) {
  const card = canvas?.querySelector('.cve-block--selected');
  if (card?.dataset.cveUid !== uid) return;
  const actions = card.querySelector('.cve-photo-actions');
  if (!actions) return;
  actions.focus({ preventScroll: true });
  const pending = [];
  for (let item = card; item && group.has(item.dataset.cveUid); item = item.previousElementSibling) {
    const img = item.querySelector('.cve-image-click-target');
    if (img?.decode && !img.complete && img.loading !== 'lazy') pending.push(img.decode());
  }
  if (pending.length) {
    // Never let a slow asset pull the editor back after the user has moved on.
    let timer;
    await Promise.race([Promise.allSettled(pending), new Promise(resolve => {timer = setTimeout(resolve, 200);})]);
    clearTimeout(timer);
  }
  if (document.activeElement === actions) actions.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
}

function revealExpandedPhoto(card) {
  const { top, bottom, height } = card.getBoundingClientRect();
  const viewTop = window.visualViewport?.offsetTop || 0;
  const available = window.visualViewport?.height || window.innerHeight;
  if (top <= viewTop || bottom <= viewTop + available - 12) return;
  card.scrollIntoView({ block: height + 32 > available ? 'start' : 'nearest', inline: 'nearest' });
}

function BlockToolbar({
  block, index, total, styleBlock, flip, anchorTop, onToolbarLayout, getHostEl, activeRawImgIndex, activeRawImgKind,
  onMoveUp, onMoveDown, onDuplicate, onDelete, onChangeStyle, onChangeAccent, onInsertParaAfter,
  onSplitRaw, onImgStyle, onDescription, onRawImgStyle, onImgReplace, onImgEdit, onManageImages, onSpacing, onImageColumns,
  onSplitGallery
}) {
  const [description, setDescription] = React.useState(null);
  const [swatchOpen, setSwatchOpen] = React.useState(false);
  const [textSwatchOpen, setTextSwatchOpen] = React.useState(false);
  const [hlSwatchOpen, setHlSwatchOpen] = React.useState(false); // 文字底色面板
  const [sizeMenuOpen, setSizeMenuOpen] = React.useState(false); // 字号选择面板
  const [spacingMenuOpen, setSpacingMenuOpen] = React.useState(false); // 行距/边距面板
  const canChangeStyle = block.kind === 'styled' || block.kind === 'para';
  const canChangeAccent = block.kind === 'styled' && styleBlock && styleBlock.accentEditable === true;
  const isTextBlock = block.kind === 'para' || block.kind === 'raw';
  const isImageCard = block.kind === 'styled' && block.type === 'imageCard';
  const narrow = useMaxWidth(768);
  const inlinePhoto = narrow && isImageCard && !block.galleryId && !(block.galleryColumns > 1);
  const [photoOptions, setPhotoOptions] = React.useState(false);
  const expanded = !inlinePhoto || photoOptions;
  const imgStyle = block.imgStyle || {};
  const rawPhotos = React.useMemo(() => block.kind === 'raw' ? listRawPhotos(block.html || '') : [], [block.kind, block.html]);
  const selectedPhoto = rawPhotos[activeRawImgIndex];
  const showRawImg = Boolean(selectedPhoto);
  const htmlImgIndex = showRawImg ? rawPhotos.slice(0, activeRawImgIndex).filter(photo => photo.kind === 'img').length : null;
  const editDescription = <button type="button" className="cve-toolbar-btn" onClick={() => setDescription({
    index: showRawImg ? activeRawImgIndex : null, photo: selectedPhoto,
    text: (showRawImg ? selectedPhoto.altText : block.altText) || '',
  })}>替代文本</button>;
  // anchorTop 非 null=跟随光标/选区/图片的浮动模式（top 由内联样式给,transform 决定锚点上/下方）；
  // null=默认钉块顶
  const anchored = anchorTop != null;
  const toolbarRef = React.useRef(null);
  const [groupAnchor, setGroupAnchor] = React.useState(null);
  React.useLayoutEffect(() => {
    if (inlinePhoto && photoOptions) revealExpandedPhoto(toolbarRef.current.parentElement);
  }, [inlinePhoto, photoOptions]);
  React.useLayoutEffect(() => {
    if (inlinePhoto) return undefined;
    const toolbar = toolbarRef.current;
    const group = toolbar.closest('.cve-image-group');
    const update = () => {
      // Splitting a group can keep the selected UID but move the block and
      // wrap the toolbar onto more lines, without a selectionchange event.
      onToolbarLayout();
      if (!group) {setGroupAnchor(null);return;}
      const bounds = group.getBoundingClientRect(),cell = toolbar.parentElement.getBoundingClientRect();
      const left = bounds.left + bounds.width / 2 - cell.left;
      setGroupAnchor(prev => prev?.left === left && prev.maxWidth === bounds.width ? prev : { left, maxWidth: bounds.width });
    };
    update();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(update);
    observer.observe(toolbar);
    if (group) observer.observe(group);
    return () => observer.disconnect();
  }, [block.galleryColumns, index, inlinePhoto, onToolbarLayout]);

  const runText = (cmd, value) => {
    execTextCommand(getHostEl(), cmd, value);
  };

  // 块级间距微调（行距 + 四向边距，边距可负，数值可手动输入）。存 block.spacing，画布与导出同源。
  const spacing = block.spacing || {};
  const resetSpacing = () => onSpacing(null);
  const MARGIN_FIELDS = [
  ['marginTop', '上边距'], ['marginBottom', '下边距'],
  ['marginLeft', '左边距'], ['marginRight', '右边距']];

  const moveActions = <>
    <button type="button" className="cve-toolbar-btn" disabled={index === 0} onClick={onMoveUp} title="上移" aria-label="上移">↑</button>
    <button type="button" className="cve-toolbar-btn" disabled={index === total - 1} onClick={onMoveDown} title="下移" aria-label="下移">↓</button>
  </>;
  const photoActions = isImageCard && <>
    <button type="button" className="cve-toolbar-btn" onClick={() => onImgEdit(null)} title="裁切/旋转/滤镜">编辑</button>
    <button type="button" className="cve-toolbar-btn" onClick={() => onImgReplace(null)} title="从中转站/相册换图">换图</button>
  </>;

  return (
    <div
      className={inlinePhoto ? 'cve-toolbar cve-toolbar--inline' :
        `cve-toolbar${anchored ? ' cve-toolbar--anchored' : ''} ${flip ? 'cve-toolbar--below' : 'cve-toolbar--above'}`}
      ref={toolbarRef}
      style={inlinePhoto ? undefined : { ...(anchored ? { top: `${anchorTop}px` } : {}), ...groupAnchor }}
      onClick={(e) => e.stopPropagation()}>
      
          {description !== null && <Modal visible title="图片替代文本" width={440}
            onCancel={() => setDescription(null)} okText="保存" onOk={() => {
              const photo = rawPhotos[description.index];
              if (description.index == null || (photo?.url === description.photo.url && photo?.kind === description.photo.kind)) {
                onDescription(description.text.trim(), description.index);
              }
              setDescription(null);
            }}>
            <label className="cve-description-field">供屏幕阅读器朗读的画面说明
              <textarea rows={3} value={description.text} onChange={event => setDescription({...description, text:event.target.value})} autoFocus />
            </label>
          </Modal>}
      {inlinePhoto && <div className="cve-toolbar-row cve-photo-actions" role="group" aria-label="图片操作" tabIndex={-1}>
        {moveActions}
        {photoActions}
        <button type="button" className="cve-toolbar-btn" aria-expanded={photoOptions}
          onClick={() => setPhotoOptions(value => !value)}>{photoOptions ? '收起' : '更多'}</button>
      </div>}
      {expanded && <div className="cve-toolbar-row">
        {!inlinePhoto && moveActions}
        <button type="button" className="cve-toolbar-btn" onClick={onDuplicate}>{inlinePhoto ? '复制此图' : '复制'}</button>
        <button type="button" className="cve-toolbar-btn" onClick={onDelete} title="删除" aria-label="删除">删除</button>
        {canChangeStyle &&
        <button type="button" className="cve-toolbar-btn" onClick={onChangeStyle} title="替换样式" aria-label="替换样式">替换样式</button>
        }
        {block.kind === 'raw' &&
        <button type="button" className="cve-toolbar-btn" onClick={onSplitRaw} title="把容器拆成独立元素" aria-label="拆分容器">拆分</button>
        }
        {block.kind === 'raw' && rawPhotos.length > 0 &&
        <button type="button" className="cve-toolbar-btn" onClick={onManageImages} title="按 SVG 列出块内所有图，逐张替换/编辑（叠层图点不准时用）" aria-label="图片列表">🖼 图片{rawPhotos.length}</button>
        }
        {canChangeAccent &&
        <div className="cve-toolbar-swatch-wrap">
            <button
            type="button"
            className="cve-toolbar-btn cve-toolbar-dot-btn"
            onClick={() => setSwatchOpen((v) => !v)}
            title="换色"
            aria-label="换色">
            
              <span className="cve-dot-preview" style={{ backgroundColor: block.accent || '#1a1a1a' }} />
            </button>
            {swatchOpen &&
          <div className="cve-swatch-panel">
                {ACCENT_SWATCHES.map((hex) =>
            <button
              key={hex}
              type="button"
              className="cve-swatch"
              style={{ backgroundColor: hex }}
              aria-label={hex}
              onClick={() => {onChangeAccent(hex);setSwatchOpen(false);}} />

            )}
              </div>
          }
          </div>
        }
        <button type="button" className="cve-toolbar-btn" onClick={onInsertParaAfter} title="后插段落" aria-label="后插段落">+段</button>
      </div>}

      {isTextBlock && !showRawImg &&
      <div className="cve-toolbar-row cve-toolbar-row--ctx" onPointerDown={toolbarRowGuard}>
          {/* 字号：量化选择具体 px（参考秀米字号栏） */}
          <div className="cve-toolbar-menu-wrap">
            <button type="button" className={`cve-toolbar-btn cve-toolbar-btn--menu${sizeMenuOpen ? ' is-on' : ''}`} onClick={() => {setSizeMenuOpen((v) => !v);setTextSwatchOpen(false);setHlSwatchOpen(false);}} title="字号">字号 ⌄</button>
            {sizeMenuOpen &&
          <div className="cve-size-menu">
                {TEXT_FONT_SIZES.map((px) =>
            <button key={px} type="button" className="cve-size-item" onPointerDown={toolbarRowGuard} onClick={() => {runText('fontSize', px);setSizeMenuOpen(false);}}>{px}</button>
            )}
              </div>
          }
          </div>
          <span className="cve-toolbar-sep" />
          <button type="button" className="cve-toolbar-btn" onClick={() => runText('bold')} title="加粗"><b>B</b></button>
          <button type="button" className="cve-toolbar-btn" onClick={() => runText('italic')} title="斜体"><i>I</i></button>
          <button type="button" className="cve-toolbar-btn" onClick={() => runText('underline')} title="下划线"><u>U</u></button>
          <button type="button" className="cve-toolbar-btn" onClick={() => runText('strikeThrough')} title="删除线"><s>S</s></button>
          <span className="cve-toolbar-sep" />
          {/* 文字颜色 */}
          <div className="cve-toolbar-swatch-wrap">
            <button type="button" className="cve-toolbar-btn cve-toolbar-dot-btn" onClick={() => {setTextSwatchOpen((v) => !v);setHlSwatchOpen(false);setSizeMenuOpen(false);}} title="文字颜色" aria-label="文字颜色">
              <span className="cve-dot-preview cve-dot-preview--text">A</span>
            </button>
            {textSwatchOpen &&
          <div className="cve-swatch-panel">
                {TEXT_COLOR_CHOICES.map((hex) =>
            <button key={hex} type="button" className="cve-swatch" style={{ backgroundColor: hex }} aria-label={hex} onPointerDown={toolbarRowGuard} onClick={() => {runText('foreColor', hex);setTextSwatchOpen(false);}} />
            )}
              </div>
          }
          </div>
          {/* 文字底色/高亮 */}
          <div className="cve-toolbar-swatch-wrap">
            <button type="button" className="cve-toolbar-btn cve-toolbar-dot-btn" onClick={() => {setHlSwatchOpen((v) => !v);setTextSwatchOpen(false);setSizeMenuOpen(false);}} title="文字底色" aria-label="文字底色">
              <span className="cve-dot-preview cve-dot-preview--hl">▨</span>
            </button>
            {hlSwatchOpen &&
          <div className="cve-swatch-panel">
                {TEXT_HL_CHOICES.map((hex) =>
            <button key={hex} type="button" className={`cve-swatch${hex === 'transparent' ? ' cve-swatch--none' : ''}`} style={hex === 'transparent' ? undefined : { backgroundColor: hex }} aria-label={hex === 'transparent' ? '清除底色' : hex} title={hex === 'transparent' ? '清除底色' : hex} onPointerDown={toolbarRowGuard} onClick={() => {runText('hiliteColor', hex);setHlSwatchOpen(false);}} />
            )}
              </div>
          }
          </div>
          <span className="cve-toolbar-sep" />
          <button type="button" className="cve-toolbar-btn" onClick={() => runText('superscript')} title="上标">x²</button>
          <button type="button" className="cve-toolbar-btn" onClick={() => runText('subscript')} title="下标">x₂</button>
          <span className="cve-toolbar-sep" />
          <button type="button" className="cve-toolbar-btn" onClick={() => runText('justifyLeft')} title="左对齐">左</button>
          <button type="button" className="cve-toolbar-btn" onClick={() => runText('justifyCenter')} title="居中">中</button>
          <button type="button" className="cve-toolbar-btn" onClick={() => runText('justifyRight')} title="右对齐">右</button>
          <button type="button" className="cve-toolbar-btn" onClick={() => runText('justifyFull')} title="两端对齐">两端</button>
          <span className="cve-toolbar-sep" />
          {/* 行距 / 四向边距微调（边距支持负值，用于收紧块间距/贴合叠放） */}
          <div className="cve-toolbar-menu-wrap">
            <button type="button" className={`cve-toolbar-btn cve-toolbar-btn--menu${spacingMenuOpen ? ' is-on' : ''}`} onClick={() => {setSpacingMenuOpen((v) => !v);setSizeMenuOpen(false);setTextSwatchOpen(false);setHlSwatchOpen(false);}} title="行距 / 边距（支持负值）">间距 ⌄</button>
            {spacingMenuOpen &&
          <div className="cve-spacing-menu" onPointerDown={toolbarRowGuard}>
                <div className="cve-spacing-row">
                  <span className="cve-spacing-label">行距</span>
                  <NumInput value={spacing.lineHeight != null ? Number(spacing.lineHeight) : null} onChange={(v) => onSpacing({ ...spacing, lineHeight: v })} min={1} max={3} step={0.1} placeholder="默认" guard={toolbarRowGuard} />
                </div>
                {MARGIN_FIELDS.map(([key, label]) =>
            <div className="cve-spacing-row" key={key}>
                    <span className="cve-spacing-label">{label}</span>
                    <NumInput value={spacing[key] != null ? Number(spacing[key]) : null} onChange={(v) => onSpacing({ ...spacing, [key]: v })} min={-200} max={400} step={2} suffix="px" placeholder="0" guard={toolbarRowGuard} />
                  </div>
            )}
                <button type="button" className="cve-spacing-reset" onPointerDown={toolbarRowGuard} onClick={resetSpacing}>清除间距</button>
              </div>
          }
          </div>
          <span className="cve-toolbar-sep" />
          <button type="button" className="cve-toolbar-btn" onClick={() => runText('removeFormat')} title="清除格式">清除</button>
        </div>
      }

      {isImageCard && expanded &&
      <div className="cve-toolbar-row cve-toolbar-row--ctx" onPointerDown={event => event.stopPropagation()}>
          <span className="cve-toolbar-label">组图</span>
          <div role="group" aria-label="组图列数">
            {[1, 2, 3].map((columns) => <button key={columns} type="button" className={`cve-toolbar-btn${(block.galleryColumns || 1) === columns ? ' is-on' : ''}`}
          aria-pressed={(block.galleryColumns || 1) === columns} onClick={() => onImageColumns(columns)}>{columns === 1 ? '单列' : columns === 2 ? '双列' : '三列'}</button>)}
          </div>
          {block.galleryId ? <button type="button" className="cve-toolbar-btn" onClick={() => onSplitGallery(narrow)}
        title="把这一组拆成相互独立的单图">拆分组图</button> : null}
        </div>
      }
      {isImageCard && expanded &&
      <div className="cve-toolbar-row cve-toolbar-row--ctx" onPointerDown={event => event.stopPropagation()}>
          <span className="cve-toolbar-label">宽</span>
          {IMG_WIDTH_CHOICES.map((w) =>
        <button key={w} type="button" className={`cve-toolbar-btn${(imgStyle.widthPct || 100) === w ? ' is-on' : ''}`} onClick={() => onImgStyle({ ...imgStyle, widthPct: w })}>{w}%</button>
        )}
          <span className="cve-toolbar-sep" />
          {IMG_RADIUS_CHOICES.map((r) =>
        <button key={r.v} type="button" className={`cve-toolbar-btn${(imgStyle.radius || 0) === r.v ? ' is-on' : ''}`} onClick={() => onImgStyle({ ...imgStyle, radius: r.v })}>{r.label}</button>
        )}
          <span className="cve-toolbar-sep" />
          {IMG_ASPECT_CHOICES.map((a) =>
        <button key={String(a.v)} type="button" className={`cve-toolbar-btn${(imgStyle.aspect || null) === a.v ? ' is-on' : ''}`} onClick={() => onImgStyle({ ...imgStyle, aspect: a.v })}>{a.label}</button>
        )}
          <span className="cve-toolbar-sep" />
          {editDescription}

          {!inlinePhoto && photoActions}
        </div>
      }

      {showRawImg &&
      <div className="cve-toolbar-row cve-toolbar-row--ctx" onPointerDown={event => event.stopPropagation()}>
          <span className="cve-toolbar-label">{activeRawImgKind === 'bg' ? '背景图' : activeRawImgKind === 'image' ? '矢量图' : '图片'}</span>
          {/* 宽度/圆角只对 <img> 生效（改标签内联 style）；svg <image>/背景图只给换图+编辑 */}
          {activeRawImgKind === 'img' && IMG_WIDTH_CHOICES.map((w) =>
        <button key={w} type="button" className="cve-toolbar-btn" onClick={() => onRawImgStyle(htmlImgIndex, { widthPct: w })}>{w}%</button>
        )}
          {activeRawImgKind === 'img' && <span className="cve-toolbar-sep" />}
          {activeRawImgKind === 'img' && IMG_RADIUS_CHOICES.map((r) =>
        <button key={r.v} type="button" className="cve-toolbar-btn" onClick={() => onRawImgStyle(htmlImgIndex, { radius: r.v })}>{r.label}</button>
        )}
          {activeRawImgKind === 'img' && <span className="cve-toolbar-sep" />}
          <button type="button" className="cve-toolbar-btn" onClick={() => onImgEdit(activeRawImgIndex)} title="裁切/旋转/滤镜">编辑</button>
          {activeRawImgKind !== 'bg' && editDescription}
          <button type="button" className="cve-toolbar-btn" onClick={() => onImgReplace(activeRawImgIndex)} title="替换这张图（从中转站/相册）">换图</button>
        </div>
      }
    </div>);

}

// ---------------------------------------------------------------------------
// 单个块的外层包裹：选中态/hover 态边框、浮动工具条定位、按 kind/type 派发到具体渲染
// ---------------------------------------------------------------------------
function BlockWrapper({
  block, index, total, selected, multi, showBadge, layoutMode, styleBlock, accent, bodyStyle,
  activeRawImgIndex, activeRawImgKind, themePalette, part, toolbarAnchor, onToolbarLayout, actionsRef,
}) {
  const { uid } = block;
  const onSelect = () => actionsRef.current.onSelect(uid);
  const onMoveUp = () => actionsRef.current.moveBlock(uid, -1);
  const onMoveDown = () => actionsRef.current.moveBlock(uid, 1);
  const onDuplicate = () => actionsRef.current.duplicateBlock(uid);
  const onDelete = () => actionsRef.current.deleteBlock(uid);
  const onChangeStyle = () => actionsRef.current.onRequestStylePicker(block.type, uid);
  const onChangeAccent = hex => actionsRef.current.changeAccent(uid, hex);
  const onInsertParaAfter = () => actionsRef.current.insertParaAfter(uid);
  const onImageClick = () => actionsRef.current.onRequestImagePick(uid);
  const onSlotEdit = (patch, options) => actionsRef.current.updateBlock(uid, patch, options);
  const onTransient = html => actionsRef.current.updateBlock(uid, { html }, { transient: true });
  const onParaCommit = html => actionsRef.current.updateBlock(uid, { html: sanitizeParaHtml(html) });
  const onRawCommit = html => actionsRef.current.updateBlock(uid, { html: sanitizeRawHtml(html) });
  const onPasteParagraphs = (targetUid, paragraphs) => actionsRef.current.pasteAsParagraphs(targetUid, paragraphs);
  const onSelectRawImg = imgIndex => actionsRef.current.selectRawImg(uid, imgIndex);
  const onSplitRaw = () => actionsRef.current.splitRaw(uid);
  const onImgStyle = imgStyle => actionsRef.current.setImgStyle(uid, imgStyle);
  const onDescription = (altText, rawIndex) => actionsRef.current.updateBlock(uid, rawIndex == null
    ? { altText } : { html: describeRawPhoto(block.html, rawIndex, altText) });
  const onImageColumns = columns => actionsRef.current.setImageColumns(block, columns);
  const onSplitGallery = narrow => actionsRef.current.splitImageGallery(uid, narrow);
  const onRawImgStyle = (imgIndex, styleObj) => actionsRef.current.setRawImgStyle(uid, imgIndex, styleObj);
  const onImgReplace = imgIndex => actionsRef.current.onRequestImagePick(uid, imgIndex ?? undefined);
  const onImgEdit = imgIndex => actionsRef.current.onRequestImageEdit(uid, imgIndex ?? undefined);
  const onManageImages = () => actionsRef.current.onManageImages(uid);
  const onSpacing = spacing => actionsRef.current.setSpacing(uid, spacing);
  const flip = toolbarAnchor?.flip ?? (index === 0);
  const bodyRef = React.useRef(null); // 文字样式命令的选区作用域校验用（execCommand 宿主）
  const spacingStyle = React.useMemo(() => spacingToStyleObject(block.spacing), [block.spacing]); // 块级行距/边距

  // 把手按下即交给指针拖拽引擎；preventDefault 挡住"按下把手被当成点进相邻可编辑区"的文字光标，
  // 把手本身没有点击语义，吞掉 click 无副作用。
  const handleHandlePointerDown = (e) => {
    e.preventDefault();
    beginDrag(e, { kind: 'canvas-block', data: { uid: block.uid }, ghostLabel: '移动到目标位置…' });
  };

  function renderBody() {
    if (block.kind === 'para') {
      if (block.blockId && styleBlock) return <StyledSlotView block={block} styleBlock={styleBlock} accent={accent} bodyStyle={bodyStyle} onEdit={onSlotEdit} />;
      return <ParaView block={block} bodyStyle={{ ...bodyStyle, ...spacingStyle }} onTransient={onTransient} onCommit={onParaCommit} onPasteParagraphs={onPasteParagraphs} />;
    }
    if (block.kind === 'raw') {
      return (
        <RawView
          block={block}
          activeImgIndex={activeRawImgIndex}
          themePalette={themePalette}
          hostStyle={spacingStyle}
          editable={!layoutMode}
          onTransient={onTransient}
          onCommit={onRawCommit}
          onSelectImg={onSelectRawImg} />);


    }
    if (!styleBlock) {
      return <div className="cve-block-error">样式块缺失（id：{block.blockId || '未设置'}）</div>;
    }
    if (block.type === 'divider') {
      return <DividerView styleBlock={styleBlock} accent={accent} />;
    }
    if (block.type === 'imageCard') {
      return (
        <ImageCardView
          block={block}
          styleBlock={styleBlock}
          accent={accent}
          onImageClick={onImageClick}
          onEdit={onSlotEdit} />);


    }
    return <StyledSlotView block={block} styleBlock={styleBlock} accent={accent} part={part} onEdit={onSlotEdit} />;
  }

  return (
    <div
      className={`cve-block${selected ? ' cve-block--selected' : ''}${multi ? ' cve-block--multi' : ''}${index % 2 ? ' cve-block--odd' : ' cve-block--even'}`}
      data-cve-uid={block.uid}
      data-cve-drop-start={index}
      data-cve-drop-end={index + 1}
      onClick={(e) => {e.stopPropagation();onSelect();}}>
      
      <div
        className="cve-drag-handle"
        onPointerDown={handleHandlePointerDown}
        title="拖拽排序"
        aria-label="拖拽排序">
        
        ⠿
      </div>
      {showBadge &&
      <span className="cve-block-badge" aria-hidden="true">{index + 1} · {blockTypeLabel(block)}</span>
      }
      {selected &&
      <BlockToolbar
        key={block.uid}
        block={block}
        index={index}
        total={total}
        styleBlock={styleBlock}
        flip={flip}
        anchorTop={toolbarAnchor?.top ?? null}
        onToolbarLayout={onToolbarLayout}
        getHostEl={() => bodyRef.current}
        activeRawImgIndex={activeRawImgIndex}
        activeRawImgKind={activeRawImgKind}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        onDuplicate={onDuplicate}
        onDelete={onDelete}
        onChangeStyle={onChangeStyle}
        onChangeAccent={onChangeAccent}
        onInsertParaAfter={onInsertParaAfter}
        onSplitRaw={onSplitRaw}
        onImgStyle={onImgStyle}
        onDescription={onDescription}
        onImageColumns={onImageColumns}
        onSplitGallery={onSplitGallery}
        onRawImgStyle={onRawImgStyle}
        onImgReplace={onImgReplace}
        onImgEdit={onImgEdit}
        onManageImages={onManageImages}
        onSpacing={onSpacing} />

      }
      <div className="cve-block-body" ref={bodyRef}>{renderBody()}</div>
    </div>);

}

const MemoBlockWrapper = React.memo(BlockWrapper);

const ObservedGalleryPreview = React.memo(function ObservedGalleryPreview({ run, actionsRef }) {
  return <PreviewBody className="cve-observed-original" data-cve-gallery-uid={run.items[0].block.uid}
    data-cve-drop-start={run.items[0].index} data-cve-drop-end={run.items.at(-1).index + 1}
    onClick={(event) => {
      const photo = event.target.closest('[data-gallery-slot]') ||
        [...event.currentTarget.querySelectorAll('[data-gallery-slot]')].find(element => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && event.clientX >= rect.left && event.clientX <= rect.right &&
            event.clientY >= rect.top && event.clientY <= rect.bottom;
        });
      const slot = photo?.getAttribute('data-gallery-slot');
      const item = slot && /^\d+$/.test(slot) ? run.items[Number(slot)] : null;
      if (item) actionsRef.current.onRequestImagePick(item.block.uid);
    }}
    value={observedGalleryHtml(run.items.map(item => item.block), run.template)} render={rawBlockPreview} />;
}, (previous, next) => previous.actionsRef === next.actionsRef && previous.run.template === next.run.template &&
  previous.run.items.length === next.run.items.length && previous.run.items.every(({ block, index }, i) =>
    block === next.run.items[i].block && index === next.run.items[i].index));

// ---------------------------------------------------------------------------
// 布局模式·元素检查器：选中 raw 块内某个嵌套元素后，浮在它上方，调它在父容器内的
// 相对定位（左右/上下居中对齐）与四向边距偏移（可负、可手动输入）。
// ---------------------------------------------------------------------------
function ElementInspector({ rect, box, onApply, onClose }) {
  const b = box || {};
  const flipBelow = rect.top < 176; // 靠画布顶时翻到元素下方，防裁
  const panelWidth = Math.min(260, Math.max(210, (rect.canvasWidth || 268) - 8));
  const maxLeft = Math.max(4, (rect.canvasWidth || panelWidth + 8) - panelWidth - 4);
  const style = {
    left: Math.max(4, Math.min(Math.round(rect.left), maxLeft)),
    top: flipBelow ? Math.round(rect.top + rect.height + 8) : Math.round(rect.top - 8),
    width: panelWidth,
    transform: flipBelow ? 'none' : 'translateY(-100%)'
  };
  const seg = (dim, val, label) =>
  <button
    type="button"
    className={`cve-elx-seg${b[dim] === val ? ' is-on' : ''}`}
    onPointerDown={(e) => e.stopPropagation()}
    onClick={() => onApply({ [dim]: b[dim] === val ? null : val })}
    aria-pressed={b[dim] === val}>
    {label}</button>;

  const mField = (key, label) =>
  <div className="cve-elx-mrow">
      <span>{label}</span>
      <NumInput value={b[key] != null ? b[key] : null} onChange={(v) => onApply({ [key]: v })} min={-400} max={400} step={2} suffix="px" placeholder="0" />
    </div>;

  return (
    <div className="cve-elx" style={style} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      <div className="cve-elx-head">
        <span className="cve-elx-title">元素定位 / 边距</span>
        <button type="button" className="cve-elx-close" onClick={onClose} aria-label="取消选中">×</button>
      </div>
      <div className="cve-elx-row">
        <span className="cve-elx-label">水平</span>
        <div className="cve-elx-seg-group">{seg('alignH', 'left', '左')}{seg('alignH', 'center', '居中')}{seg('alignH', 'right', '右')}</div>
      </div>
      <div className="cve-elx-row">
        <span className="cve-elx-label">垂直</span>
        <div className="cve-elx-seg-group">{seg('alignV', 'top', '上')}{seg('alignV', 'middle', '居中')}{seg('alignV', 'bottom', '下')}</div>
      </div>
      <div className="cve-elx-margins">
        {mField('marginTop', '上')}
        {mField('marginBottom', '下')}
        {mField('marginLeft', '左')}
        {mField('marginRight', '右')}
      </div>
      <p className="cve-elx-hint">宽容器对齐内部内容，窄元素相对父容器移动。</p>
    </div>);

}

// ---------------------------------------------------------------------------
// 画布主组件
// ---------------------------------------------------------------------------
function CanvasEditor({
  doc,
  onChange = () => {},
  selectedUid = null,
  onSelect = () => {},
  blocksById,
  globalAccent = null,
  bodyConfig,
  onRequestStylePicker = () => {},
  onRequestImagePick = () => {}, // (uid, imgIndex?)：imgIndex 非空=raw 块内第 N 张图换图
  onRequestImageEdit = () => {}, // (uid, imgIndex?)：打开图片编辑器（裁切/旋转/滤镜），imgIndex 非空=raw 内第 N 图
  onManageImages = () => {}, // (uid)：打开「本块图片」列表（按 svg 分组逐张替换/编辑）
  onExternalDrop = () => {},
  onNotify = () => {}, // (type, message)：画布内需要轻提示时回调（如拆分失败），父组件接 Toast
  onFavoriteSelection = () => {}, // (blocks)：框选后"收藏选中"，父组件存为 snippet 收藏
  layoutMode = false, // 布局模式：块加边框 + 类型角标，看清结构
  editAids = null, // 编辑辅助开关 { outline, index, zebra }
  pageStyle = null // 页面级样式（背景/左右留白）内联对象
}, ref) {
  const canvasRef = React.useRef(null);
  const list = React.useMemo(() => (Array.isArray(doc) ? doc : []), [doc]);
  const numbered = React.useMemo(() => sectionParts(list, blocksById), [list, blocksById]);
  const runs = React.useMemo(() => imageRuns(list), [list]);
  const blockActionsRef = React.useRef(null);
  const bodyStyle = React.useMemo(() => ({ ...paragraphTypography(bodyConfig), '--cve-accent': globalAccent || '#1a1a1a' }),
    [bodyConfig, globalAccent]);
  // 主题色调色板：以 globalAccent 为主色派生，刷到 raw 块内 data-mm-theme 标注元素（秀米式联动）
  const themePalette = React.useMemo(() => derivePalette(globalAccent || '#1a1a1a'), [globalAccent]);

  // 最近一次 raw 块内的光标位置：{ uid, range }。用于"容器内点击插入样式元素"——
  // 点击左侧样式库会夺走 raw 编辑区的焦点使选区塌缩，故提前在此缓存 Range，插入时用缓存值。
  const lastRawCaretRef = React.useRef(null);

  // raw 块内当前选中的图片：{ uid, imgIndex } | null。选中块变化/点击非图片处清除
  const [rawImgSelection, setActiveRawImg] = React.useState(null);
  const selectedRawHtml = rawImgSelection?.uid === selectedUid
    ? list.find(block => block.uid === selectedUid && block.kind === 'raw')?.html : undefined;
  const selectedRawIndex = rawImgSelection?.imgIndex;
  const currentRawPhoto = React.useMemo(() => selectedRawHtml
    ? listRawPhotos(selectedRawHtml)[selectedRawIndex] : undefined, [selectedRawHtml, selectedRawIndex]);
  const activeRawImg = currentRawPhoto && currentRawPhoto.kind === rawImgSelection.kind &&
    currentRawPhoto.url === rawImgSelection.url ? rawImgSelection : null;
  React.useEffect(() => {
    if (rawImgSelection && !activeRawImg) setActiveRawImg(null);
  }, [rawImgSelection, activeRawImg]);

  // 布局模式下选中的"单一元素"：{ uid, path }（path=从 raw-host 到该元素的 element children 索引）
  const [elSel, setElSel] = React.useState(null);
  const [elSelRect, setElSelRect] = React.useState(null); // 相对画布的矩形（检查器定位）
  const [elBox, setElBox] = React.useState(null); // 从 live 元素读到的盒样式（检查器回显；live 为准，反映所见）
  const elSelHostRef = React.useRef(null); // 缓存 live raw-host，apply 时直接改它里的元素
  React.useEffect(() => {if (!layoutMode) {setElSel(null);setElSelRect(null);setElBox(null);}}, [layoutMode]);
  // 高亮选中元素 + 定位矩形 + 从 live 元素读盒样式（doc/elSel 变化后重算，因 raw 重绘会换 DOM 节点）
  React.useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (canvas) canvas.querySelectorAll('[data-cve-elsel]').forEach((n) => n.removeAttribute('data-cve-elsel'));
    if (!elSel || !canvas) {elSelHostRef.current = null;return;}
    const host = canvas.querySelector(`.cve-block[data-cve-uid="${elSel.uid}"] .cve-raw-host`);
    elSelHostRef.current = host || null;
    const el = host ? resolveLiveElPath(host, elSel.path) : null;
    if (!el) {setElSelRect(null);setElBox(null);return;}
    el.setAttribute('data-cve-elsel', '1');
    setElBox(readElBoxFromEl(el));
    const cr = canvas.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    setElSelRect({ top: r.top - cr.top, left: r.left - cr.left, width: r.width, height: r.height, canvasWidth: cr.width });
  }, [elSel, doc]);

  // 浮动工具条锚点：{ top, flip } | null。top=工具条相对选中块顶部的 px 偏移，flip=放锚点下方。
  // 长容器里工具条不再钉块顶（改块下方内容时够不到），而是跟随光标/选区/选中图片的垂直位置。
  // null=尚未编辑（回退默认块顶定位，第一行结构按钮可见）。
  const [toolbarAnchor, setToolbarAnchor] = React.useState(null);
  const toolbarRafRef = React.useRef(null);

  const recomputeToolbarAnchor = React.useCallback(() => {
    const canvas = canvasRef.current;
    if (!selectedUid || !canvas) {setToolbarAnchor(null);return;}
    const blockEl = canvas.querySelector(`[data-cve-uid="${selectedUid}"]`);
    if (!blockEl) {setToolbarAnchor(null);return;}
    const blockRect = blockEl.getBoundingClientRect();

    let anchorViewTop = null;
    // 1) raw 照片选中优先：锚到该照片（img/svg image/背景图统一按文档序编号，与选中口径一致）
    if (activeRawImg && activeRawImg.uid === selectedUid) {
      const host = blockEl.querySelector('.cve-raw-host');
      const photos = host ? Array.from(host.querySelectorAll('*')).filter(isRawPhotoEl) : [];
      const ph = photos[activeRawImg.imgIndex];
      if (ph) anchorViewTop = ph.getBoundingClientRect().top;
    }
    // 2) 选区（含折叠光标）在本块内：锚到选区顶部
    if (anchorViewTop == null) {
      const sel = window.getSelection && window.getSelection();
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        if (blockEl.contains(range.commonAncestorContainer)) {
          let rect = range.getBoundingClientRect();
          if (!rect || !rect.top && !rect.height) {
            // 折叠光标在部分浏览器 rect 全 0，退回起点元素的 rect
            const node = range.startContainer;
            const el = node && (node.nodeType === 1 ? node : node.parentElement);
            if (el) rect = el.getBoundingClientRect();
          }
          if (rect && (rect.top || rect.height)) anchorViewTop = rect.top;
        }
      }
    }
    // Review jumps focus the block without a caret. On narrow screens the
    // wrapped toolbar can otherwise cover Copy even on the second block.
    const toolbarHeight = blockEl.querySelector('.cve-toolbar')?.getBoundingClientRect().height || 100;
    const flip = (anchorViewTop ?? blockRect.top) - toolbarHeight - 8 < Math.max(80, canvas.getBoundingClientRect().top + 8);
    const top = anchorViewTop == null ? null : anchorViewTop - blockRect.top;
    setToolbarAnchor(previous => previous?.top === top && previous.flip === flip ? previous : { top, flip });
  }, [selectedUid, activeRawImg]);

  // 选区落在某个 raw 块内时,缓存其 uid+Range（点样式库前的最后一次光标位置）
  const captureRawCaret = React.useCallback(() => {
    const sel = window.getSelection && window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    const rawHost = el && el.closest && el.closest('.cve-raw-host');
    if (!rawHost) return;
    const blockEl = rawHost.closest('[data-cve-uid]');
    if (!blockEl) return;
    lastRawCaretRef.current = { uid: blockEl.getAttribute('data-cve-uid'), range: range.cloneRange() };
  }, []);

  // 选区变化时重算工具条锚点 + 缓存 raw 光标（rAF 合并高频 selectionchange，避免打字每字符 setState 抖动）
  React.useEffect(() => {
    const schedule = () => {
      captureRawCaret();
      if (toolbarRafRef.current != null) return;
      toolbarRafRef.current = requestAnimationFrame(() => {
        toolbarRafRef.current = null;
        recomputeToolbarAnchor();
      });
    };
    document.addEventListener('selectionchange', schedule);
    return () => {
      document.removeEventListener('selectionchange', schedule);
      if (toolbarRafRef.current != null) {cancelAnimationFrame(toolbarRafRef.current);toolbarRafRef.current = null;}
    };
  }, [recomputeToolbarAnchor, captureRawCaret]);

  // 拖拽插入指示线状态：{ index, top } | null。index 是"插到 list 的哪个下标"，
  // top 是指示线相对画布外边框的像素偏移（渲染用）。两者一起算，一起清。
  const [dropIndicator, setDropIndicator] = React.useState(null);
  // 指针移动节流：一帧内只重算一次 rect（rAF），但要用最新鼠标 Y——每次 onMove 先把 Y 存进 ref，
  // 真正挂起的 rAF 回调执行时读 ref 最新值，不会因为节流丢新坐标。
  const dragRafRef = React.useRef(null);
  const pendingClientYRef = React.useRef(0);
  // drop zone 只在挂载时注册一次，回调经由该 ref 读取每次渲染的最新 props/doc，避免闭包吃到旧值
  const latestRef = React.useRef(null);

  const updateBlock = React.useCallback((uid, patch, opts) => {
    const index = list.findIndex(b => b.uid === uid);
    if (index < 0) return;
    const current = list[index];
    if (Object.keys(patch).every(key => current[key] === patch[key])) {
      // Blur after a shortcut must close the undo group without dirtying a saved draft.
      if (!opts?.transient) onChange(list, opts);
      return;
    }
    const next = list.slice();
    next[index] = { ...current, ...patch };
    onChange(next, opts);
  }, [list, onChange]);

  // 布局模式：调 raw 块内嵌套元素的相对定位/边距。
  // ①直接改 live 元素样式=即时可见（绕过 RawView 焦点守卫会跳过 innerHTML 重写的坑）；
  // ②再从干净的 block.html 走 setElBoxStyle 落库（持久、可撤销、导出同源），不读被 data-cve-elsel/主题色污染的 live innerHTML。
  const applyElBox = React.useCallback((patch) => {
    if (!elSel) return;
    const block = list.find((b) => b.uid === elSel.uid);
    if (!block || block.kind !== 'raw') return;
    const host = elSelHostRef.current;
    const liveEl = host ? resolveLiveElPath(host, elSel.path) : null;
    const effectivePatch = withElementAlignmentMode(liveEl, patch);
    if (liveEl) {applyElBoxToEl(liveEl, effectivePatch);setElBox(readElBoxFromEl(liveEl));} // 即时可见 + 回显立即更新
    const nextHtml = setElBoxStyle(block.html || '', elSel.path, effectivePatch);
    updateBlock(elSel.uid, { html: sanitizeRawHtml(nextHtml) });
  }, [elSel, list, updateBlock]);

  const moveBlock = React.useCallback((uid, dir) => {
    const idx = list.findIndex((b) => b.uid === uid);
    if (idx < 0) return;
    const swapIdx = idx + dir;
    if (swapIdx < 0 || swapIdx >= list.length) return; // 边界处理交给工具条按钮的 disabled 态，这里兜底
    const next = list.slice();
    const tmp = next[idx];
    next[idx] = next[swapIdx];
    next[swapIdx] = tmp;
    onChange(next);
  }, [list, onChange]);

  const duplicateBlock = React.useCallback((uid) => {
    const idx = list.findIndex((b) => b.uid === uid);
    if (idx < 0) return;
    const clone = cloneBlockWithNewUid(list[idx]);
    const next = list.slice();
    next.splice(idx + 1, 0, clone);
    onChange(next);
    onSelect(clone.uid);
  }, [list, onChange, onSelect]);

  const deleteBlock = React.useCallback((uid) => {
    const next = list.filter((b) => b.uid !== uid);
    onChange(next);
    if (selectedUid === uid) onSelect(null);
  }, [list, onChange, selectedUid, onSelect]);

  const insertParaAfter = React.useCallback((uid) => {
    const idx = list.findIndex((b) => b.uid === uid);
    const block = { uid: makeUid(), kind: 'para', html: '' };
    const next = list.slice();
    next.splice(idx < 0 ? next.length : idx + 1, 0, block);
    onChange(next);
    onSelect(block.uid);
  }, [list, onChange, onSelect]);

  const changeAccent = React.useCallback((uid, hex) => {
    updateBlock(uid, { accent: hex });
  }, [updateBlock]);

  // raw 容器拆分：顶层子元素各自成块（单容器自动下钻），替换原块并选中第一个新块。
  // 拆不开（单叶子元素）不改 doc，只轻提示——用户诉求是"把误合成一个容器的多个元素提出来"。
  const splitRaw = React.useCallback((uid) => {
    const idx = list.findIndex((b) => b.uid === uid);
    if (idx < 0) return;
    const parts = splitRawHtml(list[idx].html || '');
    if (!Array.isArray(parts) || parts.length < 2) {
      onNotify('info', '这个容器已是最小单元，拆不出更多元素');
      return;
    }
    const { sampleReference } = list[idx];
    const newBlocks = parts.map((html) => ({ uid: makeUid(), kind: 'raw', html, ...(sampleReference ? { sampleReference } : {}) }));
    const next = list.slice();
    next.splice(idx, 1, ...newBlocks);
    onChange(next);
    onSelect(newBlocks[0].uid);
    setActiveRawImg(null);
    onNotify('success', `已拆分为 ${newBlocks.length} 个元素`);
  }, [list, onChange, onSelect, onNotify]);

  // 从 Word/富文本粘贴的多段文字 → 多个 para 块（Notion 式一段一块）。空块被段落替换；非空块段落插其后。
  const pasteAsParagraphs = React.useCallback((uid, paragraphs) => {
    const idx = list.findIndex((b) => b.uid === uid);
    if (idx < 0 || !Array.isArray(paragraphs) || paragraphs.length === 0) return;
    const newBlocks = paragraphs.map((html) => ({ uid: makeUid(), kind: 'para', html }));
    const curEmpty = !String(list[idx].html || '').replace(/<[^>]+>/g, '').trim();
    const next = list.slice();
    if (curEmpty) next.splice(idx, 1, ...newBlocks);else
    next.splice(idx + 1, 0, ...newBlocks);
    onChange(next);
    onSelect(newBlocks[newBlocks.length - 1].uid);
    onNotify('success', `已按段落拆成 ${newBlocks.length} 段`);
  }, [list, onChange, onSelect, onNotify]);

  // imageCard 的图片样式（宽度/圆角/裁切）：存块级 imgStyle 字段，画布与导出各自渲染
  const setImgStyle = React.useCallback((uid, imgStyle) => {
    updateBlock(uid, { imgStyle });
  }, [updateBlock]);

  // 块级间距（行距/四向边距，可负）。传 null=清除。
  const setSpacing = React.useCallback((uid, spacing) => {
    updateBlock(uid, { spacing: spacing || null });
  }, [updateBlock]);

  // raw 块内选中图片的样式：直接改写 html 里该 img 的内联 style
  const setRawImgStyle = React.useCallback((uid, imgIndex, styleObj) => {
    const block = list.find((b) => b.uid === uid);
    if (!block) return;
    updateBlock(uid, { html: applyRawImgStyle(block.html || '', imgIndex, styleObj) });
  }, [list, updateBlock]);

  // 空画布默认给一个 para，仅在挂载时兜底一次；用户之后主动删空画布不再强行补回，
  // 那是"当前没有内容"的合法状态，不是需要被纠正的异常。
  const didInitRef = React.useRef(false);
  React.useEffect(() => {
    if (didInitRef.current) return;
    didInitRef.current = true;
    if (list.length === 0) {
      const block = { uid: makeUid(), kind: 'para', html: '' };
      onChange([block]);
      onSelect(block.uid);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 选中块变化时滚动到可见区域（插入/复制/换样式后自动定位）
  React.useEffect(() => {
    if (!selectedUid) return;
    const el = canvasRef.current && canvasRef.current.querySelector(`[data-cve-uid="${selectedUid}"]`);
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedUid]);


  const handleCanvasClick = (e) => {
    if (e.target === canvasRef.current) {onSelect(null);clearMultiSel();setElSel(null);}
  };

  // 布局模式：捕获阶段拦截点击 → 选中被点的"单一元素"（仅 raw 块内），改由元素检查器编辑其相对定位/边距。
  // 抢在块选中/图片选中之前，避免层内点击穿透误触。点 raw 空白/host 本身=取消选中。
  const handleLayoutClickCapture = (e) => {
    if (!layoutMode) return;
    const host = e.target.closest && e.target.closest('.cve-raw-host');
    if (!host) return; // 非 raw 块：放行常规行为（para/styled 用块级间距即可）
    const blockEl = host.closest('.cve-block');
    const uid = blockEl && blockEl.getAttribute('data-cve-uid');
    e.preventDefault();
    e.stopPropagation();
    const path = computeLiveElPath(host, e.target);
    if (!uid || !path) {setElSel(null);return;}
    setElSel({ uid, path });
  };

  // The drop zone and the imperative handle act on the committed canvas.
  React.useLayoutEffect(() => {
    latestRef.current = { list, onChange, onSelect, onExternalDrop, selectedUid, blocksById };
  }, [list, onChange, onSelect, onExternalDrop, selectedUid, blocksById]);

  // 向父组件暴露命令式能力：把一段样式元素 HTML 插入到"当前选中 raw 容器"的光标处（嵌套）。
  // 成功返回 true（父组件据此不再新建顶层块），无有效 raw 光标返回 false（父组件回退新块）。
  React.useImperativeHandle(ref, () => ({
    insertIntoRawCaret(html, onInsert) {
      const cap = lastRawCaretRef.current;
      const latest = latestRef.current;
      if (!cap || !latest || !html) return false;
      if (cap.uid !== latest.selectedUid) return false; // 光标块必须就是当前选中块，防跨块误插
      const canvas = canvasRef.current;
      const blockEl = canvas && canvas.querySelector(`[data-cve-uid="${cap.uid}"]`);
      const rawHost = blockEl && blockEl.querySelector('.cve-raw-host');
      if (!rawHost || !rawHost.contains(cap.range.commonAncestorContainer)) return false; // 光标节点已不在该容器内
      const tmp = document.createElement('div');
      tmp.innerHTML = String(html);
      const frag = document.createDocumentFragment();
      while (tmp.firstChild) frag.appendChild(tmp.firstChild);
      const range = cap.range;
      range.deleteContents();
      range.insertNode(frag);
      // 直接改了 rawHost 的 DOM，读回 innerHTML 走 sanitizeRawHtml 提交（与 RawView 失焦提交同源）
      const next = latest.list.map((b) => b.uid === cap.uid ? { ...b, html: sanitizeRawHtml(rawHost.innerHTML) } : b);
      (onInsert || latest.onChange)(next);
      return true;
    }
  }), []);

  // 把画布注册为指针拖拽引擎的 drop zone：onMove 算指示线（rAF 节流），onDrop 按松手坐标重算
  // 插入位置（不依赖节流缓存的指示线 state，最后一帧可能未落地）。只注册一次，卸载时注销。
  React.useEffect(() => {
    const el = canvasRef.current;
    if (!el) return undefined;

    const cancelPendingFrame = () => {
      if (dragRafRef.current != null) {
        cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
    };

    const unregister = registerDropZone(el, {
      onMove: (pt, payload) => {
        pendingClientYRef.current = { ...pt, payload };
        if (dragRafRef.current != null) return;
        dragRafRef.current = requestAnimationFrame(() => {
          dragRafRef.current = null;
          const canvas = canvasRef.current;
          if (!canvas) return;
          const canvasRect = canvas.getBoundingClientRect();
          const blockEls = visibleDropElements(canvas);
          const point = pendingClientYRef.current;
          const hit = point.payload?.kind === 'style-block' ? styleDropBlock(point, blockEls) : null;
          if (hit) {
            const latest = latestRef.current;
            const error = replacementError(latest.list.find((block) => block.uid === hit.uid), latest.blocksById[point.payload.data.blockId]);
            const group = latest.blocksById[point.payload.data.blockId]?.type === 'imageGroup' ?
            blockEls.find((el) => (el.dataset.cveUid || el.dataset.cveGalleryUid) === hit.uid)?.closest('.cve-image-group') : null;
            const rect = group?.getBoundingClientRect() || hit.rect;
            setDropIndicator({ replace: true, error, top: rect.top - canvasRect.top,
              left: rect.left - canvasRect.left, width: rect.width, height: rect.height });
          } else setDropIndicator(computeDropTarget(point.y, blockEls, canvasRect.top, point.x));
        });
      },
      onLeave: () => {
        cancelPendingFrame();
        setDropIndicator(null);
      },
      onDrop: (pt, payload) => {
        cancelPendingFrame();
        setDropIndicator(null);
        const latest = latestRef.current;
        if (!latest || !payload) return;
        const curList = latest.list;
        const canvas = canvasRef.current;
        let insertIndex = curList.length;
        let targetUid = null;
        if (canvas) {
          const blockEls = visibleDropElements(canvas);
          if (payload.kind === 'style-block') targetUid = styleDropBlock(pt, blockEls)?.uid || null;
          const target = computeDropTarget(pt.y, blockEls, canvas.getBoundingClientRect().top, pt.x);
          if (target) insertIndex = target.index;
        }

        if (payload.kind === 'style-block' || payload.kind === 'photo-item') {
          // 外部拖入统一转发 {kind, data}：样式块 data={type,blockId}，照片 data=photo 对象，
          // 具体如何转成 DocBlock 由父组件按 kind 分支决定
          if (payload.data) latest.onExternalDrop({ kind: payload.kind, data: payload.data }, insertIndex, targetUid);
          return;
        }
        if (payload.kind !== 'canvas-block' || !payload.data || !payload.data.uid) return;
        // 画布内部排序：先按原下标移除，若原下标在插入点之前则插入点要减一（数组少了一格），
        // 落回原位（toIdx === fromIdx）视为无操作，不产生新的 doc 引用。
        const fromIdx = curList.findIndex((b) => b.uid === payload.data.uid);
        if (fromIdx < 0) return;
        const toIdx = fromIdx < insertIndex ? insertIndex - 1 : insertIndex;
        if (toIdx === fromIdx) return;
        const next = curList.slice();
        const [moved] = next.splice(fromIdx, 1);
        next.splice(toIdx, 0, moved);
        latest.onChange(next);
        latest.onSelect(payload.data.uid); // 拖拽重排后保持该块选中
      }
    });
    return unregister;
     
  }, []);

  // ── 框选多选：在画布背景（空白/内边距）按住拖动框住若干块，选中后可批量收藏/删除 ──
  const [multiSel, setMultiSel] = React.useState(() => new Set()); // 多选块 uid 集合
  const [boxRect, setBoxRect] = React.useState(null); // rubber-band 矩形（画布相对坐标）
  const boxStateRef = React.useRef(null);
  const boxCleanupRef = React.useRef(null); // 当前框选会话的清理函数（供卸载/中断兜底）

  const clearMultiSel = React.useCallback(() => setMultiSel((s) => s.size ? new Set() : s), []);

  // 选中块变化时清多选（单选与多选互斥，避免两套高亮并存）
  React.useEffect(() => {if (selectedUid) clearMultiSel();}, [selectedUid, clearMultiSel]);

  // 卸载兜底：框选进行中组件被卸载时，移除挂在 document 上的监听器，防泄漏
  React.useEffect(() => () => {if (boxCleanupRef.current) boxCleanupRef.current();}, []);

  const startBoxSelect = React.useCallback((e) => {
    if (boxCleanupRef.current) boxCleanupRef.current(); // 起手前先清掉上一会话残留（防叠加两组监听器）
    const start = { x: e.clientX, y: e.clientY, moved: false };
    boxStateRef.current = start;
    // 全页禁文本选择：从页面背景起手拖过标题/文案时不拉出蓝色文本选区
    document.body.classList.add('cve-box-selecting');

    const compute = (cx, cy) => {
      const canvas = canvasRef.current;
      if (!canvas) return { rect: null, hits: new Set() };
      const cr = canvas.getBoundingClientRect();
      const x1 = Math.min(start.x, cx);const y1 = Math.min(start.y, cy);
      const x2 = Math.max(start.x, cx);const y2 = Math.max(start.y, cy);
      const hits = new Set();
      canvas.querySelectorAll('[data-cve-uid]').forEach((el) => {
        const r = el.getBoundingClientRect();
        if (!(r.right < x1 || r.left > x2 || r.bottom < y1 || r.top > y2)) hits.add(el.getAttribute('data-cve-uid'));
      });
      // rect 存画布相对坐标；起手点在画布外时为负值/越界,.cve-canvas 无 overflow 裁剪,橡皮筋照常显示
      return { rect: { left: x1 - cr.left, top: y1 - cr.top, width: x2 - x1, height: y2 - y1 }, hits };
    };

    const cleanup = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onCancel);
      document.body.classList.remove('cve-box-selecting');
      boxCleanupRef.current = null;
      setBoxRect(null);
      boxStateRef.current = null;
    };
    const onMove = (ev) => {
      if (!start.moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 5) return;
      start.moved = true;
      // 触屏不 preventDefault：否则会吞掉页面滚动手势（与 ImportPreviewModal 一致）；鼠标/触控笔照常
      if (ev.pointerType !== 'touch') ev.preventDefault();
      const { rect, hits } = compute(ev.clientX, ev.clientY);
      setBoxRect(rect);
      setMultiSel(hits);
    };
    const onUp = () => {
      const moved = boxStateRef.current && boxStateRef.current.moved;
      cleanup();
      if (moved) onSelect(null); // 进入多选,清单选
    };
    // 系统手势/切应用/拖出窗口松手：只会派发 pointercancel,丢弃本次框选、清监听器,不残留橡皮筋
    const onCancel = () => {cleanup();};

    boxCleanupRef.current = cleanup;
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
  }, [onSelect]);

  const handleCanvasPointerDown = (e) => {
    if (e.button !== 0 || e.target !== canvasRef.current) return; // 只在画布空白起手,块内留给文本选择/编辑
    startBoxSelect(e);
  };

  // 页面背景也可起手框选：target 必须精确等于这些容器自身（matches 不含 closest 语义），
  // 任何子元素——按钮/输入框/样式块/面板内容——都不会命中，不劫持既有交互；
  // 画布自身由上面的 React onPointerDown 处理（此处显式跳过防双开）。
  React.useEffect(() => {
    const BG_SELECTOR = [
    '.wxc-workspace', '.wxc-workarea', '.wxc-canvas-region',
    '.wxc-canvas-toolbar', '.wxc-canvas-toolbar-left', '.wxc-canvas-toolbar-right',
    '.wxc-page-header', '.wxc-meta-row',
    '.semi-layout', '.semi-layout-content',
    '.cve-empty-hint'].
    join(', ');
    const onDocPointerDown = (e) => {
      if (e.button !== 0) return;
      const t = e.target;
      if (!t || typeof t.matches !== 'function') return;
      if (t === canvasRef.current) return;
      if (!t.matches(BG_SELECTOR)) return;
      startBoxSelect(e);
    };
    document.addEventListener('pointerdown', onDocPointerDown);
    return () => document.removeEventListener('pointerdown', onDocPointerDown);
  }, [startBoxSelect]);

  const favoriteSelection = React.useCallback(() => {
    const blocks = list.filter((b) => multiSel.has(b.uid));
    if (blocks.length) onFavoriteSelection(blocks);
    clearMultiSel();
  }, [list, multiSel, onFavoriteSelection, clearMultiSel]);

  const deleteSelection = React.useCallback(() => {
    const next = list.filter((b) => !multiSel.has(b.uid));
    onChange(next);
    clearMultiSel();
  }, [list, multiSel, onChange, clearMultiSel]);

  // 键盘操作：⌘/Ctrl+A 全选画布块，Delete/Backspace（mac 退格）删除选中块（多选优先，其次单选）。
  // 输入场景一律放行原生行为——input/textarea/原地编辑 contenteditable 里 ⌘A 是选文字、退格是删字；
  // 任一弹窗（图片选择器/导入预览等）打开时也不接管，防止焦点在弹窗空白处时误删画布块。
  // 删除走 onChange 进历史栈，⌘Z 可撤销。
  React.useLayoutEffect(() => {
    const onKeyDown = (e) => {
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const key = String(e.key || '').toLowerCase();
      if (key !== 'a' && key !== 'delete' && key !== 'backspace') return;
      // 切到内容稿或推文观察时，画布仍挂载在 hidden 容器里。
      const canvas = canvasRef.current;
      if (!canvas || canvas.closest('[hidden]') || e.defaultPrevented || isComposingKey(e) || hasOpenModal()) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && key === 'a') {
        if (!list.length) return;
        e.preventDefault();
        setMultiSel(new Set(list.map((b) => b.uid)));
        onSelect(null); // 全选进多选态，清单选（避免两套高亮并存）
      } else if (!e.metaKey && !e.ctrlKey && !e.altKey && (key === 'delete' || key === 'backspace')) {
        if (multiSel.size) {
          e.preventDefault();
          deleteSelection();
        } else if (selectedUid) {
          e.preventDefault();
          deleteBlock(selectedUid);
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [list, multiSel, selectedUid, deleteSelection, deleteBlock, onSelect]);

  // Memoized blocks dispatch against the latest committed document and callbacks.
  React.useLayoutEffect(() => {
    blockActionsRef.current = {
      onSelect, moveBlock, duplicateBlock, deleteBlock, onRequestStylePicker, changeAccent, insertParaAfter,
      onRequestImagePick, updateBlock, pasteAsParagraphs, splitRaw, setImgStyle, setRawImgStyle,
      onRequestImageEdit, onManageImages, setSpacing,
      selectRawImg(uid, imgIndex) {
        const block = list.find(item => item.uid === uid && item.kind === 'raw');
        const photo = block && imgIndex != null ? listRawPhotos(block.html || '')[imgIndex] : null;
        setActiveRawImg(photo ? { uid, imgIndex, kind: photo.kind, url: photo.url } : null);
      },
      setImageColumns(block, columns) {
        if (block.galleryStyle && block.galleryTemplate && (block.galleryColumns || 1) !== columns) {
          onNotify?.('info', '已切换为普通组图列数，原版组图样式已移除，可用撤销恢复');
        }
        onChange(setImageRunColumns(list, block.uid, columns));
      },
      splitImageGallery(uid, narrow) {
        const next = splitGallery(list, uid);
        if (next === list) return;
        onChange(next);
        if (narrow) {
          requestAnimationFrame(() => {
            const group = new Set(next.filter((item, index) => item !== list[index]).map(item => item.uid));
            void focusSplitPhoto(canvasRef.current, uid, group);
          });
        } else onNotify?.('success', '已拆分为独立图片');
      },
    };
  });

  const aids = editAids || {};
  const canvasClass = [
  'cve-canvas',
  layoutMode ? 'cve-canvas--layout' : '',
  aids.outline ? 'cve-aid-outline' : '',
  aids.index ? 'cve-aid-index' : '',
  aids.zebra ? 'cve-aid-zebra' : ''].
  filter(Boolean).join(' ');
  const showBadge = layoutMode || aids.index;

  return (
    <>
    <div
        className={canvasClass}
        ref={canvasRef}
        style={pageStyle || undefined}
        onClickCapture={handleLayoutClickCapture}
        onClick={handleCanvasClick}
        onPointerDown={handleCanvasPointerDown}
        onDragStart={(e) => e.preventDefault()}>
        
      {layoutMode && elSel && elSelRect &&
        <ElementInspector rect={elSelRect} box={elBox} onApply={applyElBox} onClose={() => setElSel(null)} />
        }
      {boxRect &&
        <div
          className="cve-rubber"
          style={{ left: boxRect.left, top: boxRect.top, width: boxRect.width, height: boxRect.height }} />

        }
      {list.length === 0 && <div className="cve-empty-hint">从左侧样式库点击插入第一个块</div>}
      {dropIndicator?.replace ?
        <div className={`cve-style-drop-target${dropIndicator.error ? ' is-incompatible' : ''}`} style={{ top: dropIndicator.top,
          left: dropIndicator.left, width: dropIndicator.width, height: dropIndicator.height }}>
          <span>{dropIndicator.error ? '样式不适用' : '替换此块样式'}</span>
        </div> :
        dropIndicator &&
        <div className="cve-drop-indicator" style={{ top: dropIndicator.top }} />
        }
      {runs.map((run) => {
          const content = run.items.map(({ block, index: idx }) => {
            const styleBlock = block.kind === 'styled' || block.kind === 'para' && block.blockId ? resolveStyleBlock(blocksById, { ...block, type: block.type || 'body' }) : null;
            const accent = block.accent || globalAccent || '#1a1a1a';
            return (
              <MemoBlockWrapper
                key={block.uid}
                block={block}
                index={idx}
                total={list.length}
                showBadge={showBadge}
                layoutMode={layoutMode}
                selected={block.uid === selectedUid}
                multi={multiSel.has(block.uid)}
                styleBlock={styleBlock}
                part={numbered.get(block.uid)}
                accent={accent}
                bodyStyle={bodyStyle}
                activeRawImgIndex={activeRawImg && activeRawImg.uid === block.uid ? activeRawImg.imgIndex : null}
                activeRawImgKind={activeRawImg && activeRawImg.uid === block.uid ? activeRawImg.kind : null}
                themePalette={themePalette}
                toolbarAnchor={block.uid === selectedUid ? toolbarAnchor : null}
                onToolbarLayout={block.uid === selectedUid ? recomputeToolbarAnchor : null}
                actionsRef={blockActionsRef} />);


          });
          if (run.template) return <div key={run.items[0].block.uid} className="cve-image-group cve-image-group--observed" data-gallery-style={run.styleId}>
          <div className="cve-gallery-tools"><span>{run.template.name} · {content.length} 图组</span>
            <button type="button" onClick={() => onRequestStylePicker('imageGroup', run.items[0].block.uid)}>组图样式</button></div>
          <ObservedGalleryPreview run={run} actionsRef={blockActionsRef} />
          <details className="cve-observed-images"><summary>配图与图题 · {content.length}</summary><div>{content}</div></details>
        </div>;
          const tree = run.styleId ? galleryLayoutTree(run.styleId, content.length) : null;
          return run.items[0].block.type === 'imageCard' && (run.items.length > 1 || run.styleId) ? <div key={run.items[0].block.uid}
          className={`cve-image-group${tree ? ' cve-image-group--styled' : ''}`} data-gallery-style={run.styleId || 'placeholder'}
          style={tree ? undefined : { gridTemplateColumns: `repeat(${run.columns}, minmax(0, 1fr))`,
            ...(run.insetPercent != null ? { gap: '8px 0', '--gallery-cell-inset': `${run.insetPercent}%` } : {}) }}>
          <div className="cve-gallery-tools"><span>{run.styleId ? GALLERY_STYLES_BY_ID[run.styleId]?.name + ' · ' : ''}{content.length} 图组</span>
            <button type="button" onClick={() => onRequestStylePicker('imageGroup', run.items[0].block.uid)}>组图样式</button></div>
          {tree ? <GallerySlots node={tree}>{content}</GallerySlots> : content}</div> :
          <React.Fragment key={run.items[0].block.uid}>{content}</React.Fragment>;
        })}
    </div>
    {multiSel.size > 0 &&
      <div className="cve-multibar" onPointerDown={(e) => e.stopPropagation()}>
        <span className="cve-multibar-count">已选 {multiSel.size} 个元素</span>
        <button type="button" className="cve-multibar-btn" onClick={favoriteSelection}>★ 收藏</button>
        {list.filter((block) => multiSel.has(block.uid)).length >= 2 &&
        list.filter((block) => multiSel.has(block.uid)).every((block) => block.kind === 'styled' && block.type === 'imageCard') ?
        <button type="button" className="cve-multibar-btn" onClick={() => {
          if (multiSel.size > MAX_WECHAT_GROUP_PHOTOS) { onNotify?.('info', `一组最多 ${MAX_WECHAT_GROUP_PHOTOS} 张照片`); return; }
          const next = mergeGallery(list, [...multiSel]);
          if (next === list) {onNotify?.('info', '只能合并相邻的图片');return;}
          onChange(next);clearMultiSel();onNotify?.('success', '已合并为一组组图');
        }}>合并为组图</button> : null}
        <button type="button" className="cve-multibar-btn" onClick={deleteSelection}>删除</button>
        <button type="button" className="cve-multibar-btn cve-multibar-btn--ghost" onClick={clearMultiSel}>取消</button>
      </div>
      }
    </>);

}

// forwardRef：父组件通过 ref.current.insertIntoRawCaret(html) 实现"容器内点击插入样式元素"
export default React.forwardRef(CanvasEditor);

// ---------------------------------------------------------------------------
// 接线方参考：CanvasEditor 的 props 用法（仅文档用途，不参与运行时逻辑）
// ---------------------------------------------------------------------------
export const CANVAS_EDITOR_USAGE = `
<CanvasEditor
  doc={doc}                                    // DocBlock[]，来自 docModel，父组件持有单一状态源
  onChange={(nextDoc, opts) => {
    setDoc(nextDoc);
    if (!opts || !opts.transient) history.push(nextDoc); // 仅非 transient 才入历史栈
  }}
  selectedUid={selectedUid}
  onSelect={(uid) => setSelectedUid(uid)}
  blocksById={mergedBlocksById}                 // 内置块 + 组织提取块合并后的索引（同 themes.js 用法）
  globalAccent={currentPreset.accent}
  bodyConfig={currentPreset.body}
  onRequestStylePicker={(type, uid) => openLibrary({ filterType: type, replaceTarget: uid })}
  onRequestImagePick={(uid) => openPhotoPicker(uid)}
  onExternalDrop={(payload, insertIndex) => {
    // payload = { kind: 'style-block'|'photo-item', data }，data 是拖拽源 beginDrag 传入的原对象
    // （样式块 {type,blockId}，照片 {id,url,thumbUrl,description,...}）；本组件原样转发不解释字段，
    // 父组件按 kind 转成 DocBlock 插入 insertIndex。
    const block = externalPayloadToDocBlock(payload); // 父组件自行实现，不属于本组件契约
    const next = doc.slice();
    next.splice(insertIndex, 0, block);
    onChange(next);
    setSelectedUid(block.uid);
  }}
/>

行为要点：
- 结构性操作（插/删/移/复制/换样式/换色/拖拽重排/外部拖入）：onChange 不带 opts，父级应视为"提交"并 push 历史栈。
- 段落打字过程：onChange(next, { transient: true })，父级只更新 doc、不 push 历史；失焦时补一次非 transient 提交。
- 样式块与图注同样暂存输入，失焦提交一次。拼音组词中间态不进入文稿。
- 换样式/换图不由本组件完成，仅转发 onRequestStylePicker/onRequestImagePick，实际替换由父组件回填 doc。
- 拖拽统一走 pointerDrag.js 自研引擎（非 HTML5 DnD）：拖拽源在 onPointerDown 里调 beginDrag(e, { kind, data, ghostLabel })，
  画布已把自身注册为 drop zone。外部样式块用 kind='style-block'，落点转发 onExternalDrop(data, insertIndex)，
  父组件需自行转成 DocBlock（含 makeUid()）后插入并 onSelect 新块。
- 画布内部块拖拽重排（拖拽把手 .cve-drag-handle，kind='canvas-block'）完全由本组件闭环完成，
  父组件只会收到一次结构性 onChange，不涉及 onExternalDrop。
- kind='raw' 块（整文导入产物）：整块 contentEditable 富文本改字，失焦提交时经 sanitizeRawHtml 清洗；
  不支持换样式/换色，其余工具条操作（移动/复制/删除/后插段落）与普通块一致。
- 画布不持有历史栈，⌘Z/⌘⇧Z 不被拦截，父组件需自行在 document 级别监听撤销/重做快捷键。
`;
