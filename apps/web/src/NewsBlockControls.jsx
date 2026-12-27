import React from 'react';
import { Replace } from 'lucide-react';
import { createPortal } from 'react-dom';
import { IconPlus, IconChevronRight, IconTrash, IconSparkleAI, IconMoreStroked, IconSimilarStack, IconInfoEdit } from './ui/icons';
import { observeVisualViewport, readVisualViewport } from './ui/visualViewport';
import { editorInsertionGaps, floatingPosition } from './utils/newsEditorSelection';
import { editorPhotoGroups } from './utils/newsEditorModel';
import { MAX_WECHAT_GROUP_PHOTOS } from './utils/newsImageGroups';

const formats = { paragraph: '正文', h1: '一级标题', h2: '二级标题', h3: '三级标题' };
const symbol = style => style !== 'paragraph' && formats[style] ? style.toUpperCase() : 'T';

// Decoration, gutter measurement and dragging all use the same immutable document.
const documents = new WeakMap();
export function articleBlocksInfo(doc) {
  if (documents.has(doc)) return documents.get(doc);
  const cells = new Map(), groups = editorPhotoGroups(doc);
  groups.forEach(({ items, columns, id }, i) => {
    const last = items.at(-1), next = groups[i + 1];
    const canMerge = next && next.items[0].pos === last.pos + last.node.nodeSize
      && items.length + next.items.length <= MAX_WECHAT_GROUP_PHOTOS;
    items.forEach(({ index }, j) => cells.set(index, {
      id, columns: Math.min(columns, items.length), grouped: items.length > 1,
      groupStart: j === 0, canSplitBefore: j > 0, canSplitAfter: j < items.length - 1, canMerge,
    }));
  });
  const titleIndex = doc.children.findIndex(node => node.type.name === 'heading' && node.attrs.depth === 1);
  const firstParagraph = doc.children.findIndex(node => node.type.name === 'paragraph');
  const info = { groups, cells, titleIndex, titleOnly: doc.childCount === 1 && doc.firstChild.type.name === 'heading',
    emptyParagraph: firstParagraph >= 0 && !doc.children.some(node => node.type.name === 'paragraph' && node.textContent.trim())
      ? firstParagraph : -1 };
  documents.set(doc, info);
  return info;
}

export default function NewsBlockControls({ editorRef, revision, resolvePhotoId, onAction, children }) {
  const frame = React.useRef(null);
  const [layout, setLayout] = React.useState({ doc: null, blocks: [], gaps: [] });
  const [hovered, setHovered] = React.useState(-1), [menu, setMenu] = React.useState(null);
  const measure = React.useCallback(() => {
    const editor = editorRef.current, canvas = frame.current;
    if (!editor || !canvas) return;
    const rect = canvas.getBoundingClientRect(), scale = rect.width / canvas.offsetWidth || 1;
    const blocks = [];
    const doc = editor.state.doc;
    const { cells } = articleBlocksInfo(doc);
    doc.forEach((node, pos, index) => {
      const dom = editor.nodeDOM(pos); if (!(dom instanceof Element)) return;
      const bounds = dom.getBoundingClientRect();
      const cell = cells.get(index);
      const header = cell?.groupStart && dom.previousElementSibling?.classList.contains('news-edit-gallery-header') && dom.previousElementSibling;
      blocks.push({ pos, index, top: (bounds.top - rect.top) / scale, bottom: (bounds.bottom - rect.top) / scale,
        left: (bounds.left - rect.left) / scale, width: bounds.width / scale,
        cell, groupStart: cell?.groupStart, groupTop: header ? (header.getBoundingClientRect().top - rect.top) / scale : null,
        photoHref: node.attrs.href, hasCaption: cell && node.textContent.trim(),
        style: node.type.name === 'heading' ? `h${node.attrs.depth}` : node.type.name });
    });
    // ProseMirror documents are immutable. For the same doc only the DOM
    // geometry can have moved (e.g. when a photo finishes loading).
    setLayout(previous => previous.doc === doc && previous.blocks.length === blocks.length &&
      blocks.every((item, i) => {
        const prev = previous.blocks[i];
        return item.pos === prev.pos && item.top === prev.top && item.left === prev.left &&
          item.bottom === prev.bottom && item.width === prev.width && item.groupTop === prev.groupTop;
      }) ? previous : { doc, blocks, gaps: editorInsertionGaps(blocks, doc.content.size) });
    setMenu(previous => previous && previous.doc !== doc ? null : previous);
  }, [editorRef]);
  React.useLayoutEffect(() => {
    let queued;
    const schedule = () => { cancelAnimationFrame(queued); queued = requestAnimationFrame(measure); };
    schedule();
    const frameNode = frame.current;
    const observer = new ResizeObserver(schedule); observer.observe(frameNode);
    frameNode.addEventListener('load', schedule, true);
    window.addEventListener('resize', schedule);
    return () => { cancelAnimationFrame(queued); observer.disconnect(); frameNode.removeEventListener('load', schedule, true); window.removeEventListener('resize', schedule); };
  }, [measure]);
  React.useLayoutEffect(() => { measure(); }, [revision, measure]);
  const { gaps, blocks } = layout;
  const active = menu?.index;
  return <div ref={frame} className="news-edit-canvas" onPointerMove={event => {
    const block = event.target.closest('[data-news-index]');
    if (block && frame.current.contains(block)) setHovered(Number(block.dataset.newsIndex));
  }} onPointerLeave={() => setHovered(-1)}>
    {children}
    {blocks.map(block => <div key={block.index} className={`news-block-gutter${block.cell ? ' is-photo' : ''}`}
      style={block.cell ? { top: block.top + 4, left: block.left + 4, height: 28 } : { top: block.top, height: Math.max(28, block.bottom - block.top) }}>
      <button type="button" className="news-block-handle" data-news-block-handle={block.index}
        data-visible={hovered === block.index || active === block.index ? 'true' : undefined}
        aria-label={`编辑第 ${block.index + 1} 个内容块`} title={block.cell ? '图片与图题操作' : '段落样式与操作'} aria-haspopup="dialog" aria-expanded={active === block.index}
        onPointerDown={event => event.preventDefault()} onClick={event => {
          if (active === block.index) { setMenu(null); return; }
          const target = { ...block, doc: layout.doc, trigger: event.currentTarget };
          onAction('menu', target); setMenu(target);
        }}><span>{block.cell ? <IconSimilarStack /> : symbol(block.style)}</span><IconMoreStroked /></button>
    </div>)}
    {gaps.map(gap => <div key={gap.index} className="news-block-insert" data-news-insert-index={gap.index}
      style={{ top: gap.top - gap.height / 2, height: gap.height }}>
      <button type="button" aria-label={`在第 ${gap.index + 1} 个位置插入段落`} title="插入段落"
        onPointerDown={event => event.preventDefault()} onClick={() => { onAction('insert', { pos: gap.pos, doc: layout.doc }); setMenu(null); }}><IconPlus /></button>
    </div>)}
    {menu && <BlockMenu menu={menu} count={blocks.length} resolvePhotoId={resolvePhotoId} onAction={onAction} setMenu={setMenu} />}
  </div>;
}

// Scrolling repositions just the menu, without rendering every paragraph handle.
function BlockMenu({ menu, count, resolvePhotoId, onAction, setMenu }) {
  const panel = React.useRef(null);
  const [position, setPosition] = React.useState(null);
  React.useLayoutEffect(() => {
    const { trigger } = menu, popup = panel.current;
    const place = event => {
      const scrolling = event?.currentTarget === document;
      if (scrolling && popup.contains(event.target)) return;
      const bounds = trigger.getBoundingClientRect();
      if (scrolling && (!trigger.isConnected || bounds.bottom < 0 || bounds.top > innerHeight)) { setMenu(null); return; }
      setPosition(floatingPosition(bounds, { width: 244, height: popup.offsetHeight || 326 }, readVisualViewport()));
    };
    place();
    const outside = event => {
      if (!popup.contains(event.target) && !trigger.contains(event.target)) setMenu(null);
    };
    const escape = event => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); setMenu(null);
      trigger.focus({ preventScroll: true });
    };
    const observer = new ResizeObserver(place); observer.observe(popup);
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape);
    document.addEventListener('scroll', place, true);
    const stopObservingViewport = observeVisualViewport(place);
    return () => {
      stopObservingViewport();
      observer.disconnect();
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      document.removeEventListener('scroll', place, true);
    };
  }, [menu, setMenu]);
  const act = (action, value) => { onAction(action, menu, value); setMenu(null); };
  const item = (action, label, Icon = IconPlus) => <button type="button" onClick={() => act(action)}>
    <Icon aria-hidden="true" /><span>{label}</span></button>;
  const { cell, index } = menu;
  const move = (delta, label, disabled) => <button type="button" aria-label={`${label}内容块 ${index + 1}`}
    disabled={disabled} onClick={() => act('move', delta)}>
    <IconChevronRight style={{ transform: `rotate(${delta * 90}deg)` }} /><span>{label}</span></button>;
  return createPortal(<div ref={panel} className="news-block-menu" role="dialog" aria-label="段落操作"
      style={position || { visibility: 'hidden', position: 'fixed', top: 0, left: 0, width: 244 }}>
      {!cell ? <div className="news-block-formats" role="group" aria-label="段落样式">
        {Object.entries(formats).map(([style, label]) => <button key={style} type="button" aria-label={label} title={label}
          aria-pressed={menu.style === style} onClick={() => act('format', style)}>{symbol(style)}</button>)}
      </div> : null}
      <div className="news-block-menu-actions">
        {cell && <>
          {menu.photoHref && resolvePhotoId(menu.photoHref) && item('source', '核对图库原图', IconSimilarStack)}
          {item('replacePhoto', '更换此图', Replace)}
          {menu.hasCaption ? item('removeCaption', '移除图题', IconInfoEdit) : item('addCaption', '添加图题', IconInfoEdit)}
          {cell.canSplitBefore && item('splitBefore', '从此图开始新组', IconSimilarStack)}
          {cell.canSplitAfter && item('splitAfter', '在此图后拆分', IconSimilarStack)}
          {!cell.grouped && cell.canMerge && item('mergeNext', '合并下一组', IconSimilarStack)}
        </>}
        {item('ai', 'AI 辅助', IconSparkleAI)}
        {item('insertBefore', '在上方插入段落')}
        {item('insertAfter', '在下方插入段落')}
        {item('photo', '在下方插入图片')}
      </div>
      <div className="news-block-menu-actions news-block-menu-divider">
        {move(-1, '上移', index === 0)}
        {move(1, '下移', index === count - 1)}
        <button type="button" className="news-block-remove" aria-label={`移除内容块 ${index + 1}`} onClick={() => act('delete')}><IconTrash /><span>{cell ? '删除图片' : '删除段落'}</span></button>
      </div>
    </div>, document.body);
}
