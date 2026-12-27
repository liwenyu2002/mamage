import React from 'react';
import { ArrowLeft, ArrowRight, ImagePlus, Maximize2, Trash2, Type, Upload } from 'lucide-react';
import { Button, Modal, Toast } from './ui';
import deferredDialog from './ui/deferredDialog';
import useDeferredComponent from './ui/useDeferredComponent';
import { normalizeXhsPages, xhsPageKey, xhsPhotoIds } from './utils/xhsPages.mjs';
import { photoPage, pickXhsPhotos } from './utils/xhsPageEdits.mjs';
import PhotoImage from './PhotoImage';
import NewsSourcePhoto from './NewsSourcePhoto';
import { NewsPhotoPicker } from './newsDialogs';
import { getMediaThumbnail } from './utils/photoMedia';
import { restoreManuscriptCaptions } from './utils/manuscriptHandoff';
import useNewsStationDrop from './useNewsStationDrop';
import { mergeNewsPhotos, NEWS_PHOTO_LIMIT } from './utils/newsPhotoSelection';
import './NewsSocialPhotos.css';
import './XhsPagePreview.css';

const loadPage = () => import(/* webpackChunkName: "xhs-page" */ './XhsPagePreview');
const CardEditor = deferredDialog(async () => {
  // Load both in parallel on a blank note and reuse a restored note's viewer.
  const [{ default: Editor }, { default: Preview }] = await Promise.all([
    import(/* webpackChunkName: "xhs-design" */ './XhsCardEditor'), loadPage(),
  ]);
  return { default: props => <Editor {...props} Preview={Preview} /> };
}, '设计配图');
const loadLocal = () => import(/* webpackChunkName: "xhs-local" */ './utils/xhsLocalImages');

// Match the archive's explicit manuscript captions. Gallery descriptions are not copy.
export function socialCaption(photo) {
  return typeof photo?.manuscriptCaption === 'string' ? photo.manuscriptCaption.trim() : '';
}

// A failed thumbnail must not trigger a second request using the draft's full image URL.
const Picture = React.memo(function Picture({ src, index }) {
  return <PhotoImage src={src} alt={`配图 ${index + 1}`}
    draggable={false} decoding="async" loading="lazy" unavailable={<span>图片暂不可用</span>} />;
});

function PageImage({ photo, index, design, thumb = false }) {
  if (!photo.page) return <Picture src={getMediaThumbnail(photo)} index={index} />;
  const { View, failed, retry, ...props } = design;
  if (View) return <View {...props} page={photo.page} thumb={thumb} index={index} alt={`配图 ${index + 1}`} />;
  if (failed && !thumb) return <button type="button" className="news-note-original" onClick={retry}>重试预览</button>;
  return <span>{failed ? '无法预览' : '…'}</span>;
}

function PhotoPages({ photos, index, select, inspect, inspectRef, design }) {
  const touch = React.useRef(null);
  const photo = photos[index];
  return <div className="news-note-pages">
    <figure className="news-note-main-photo" data-page={photo.page?.kind}
      onTouchStart={event => { touch.current = event.touches.length === 1 ? event.touches[0] : null; }}
      onTouchCancel={() => { touch.current = null; }}
      onTouchEnd={event => {
        const start = touch.current;
        touch.current = null;
        if (!start) return;
        const end = event.changedTouches[0];
        const dx = end.clientX - start.clientX;
        if (Math.abs(dx) > Math.max(40, Math.abs(end.clientY - start.clientY) * 1.5)) select(index + Math.sign(-dx));
      }}>
      <PageImage key={photo.id} photo={photo} index={index} design={design} />
      {photos.length > 1 && <figcaption aria-live="polite">{index === 0 && '封面 · '}{index + 1} / {photos.length}</figcaption>}
      {inspect && <button type="button" className="news-note-original" ref={inspectRef}
        aria-haspopup="dialog" onClick={inspect}>查看原图</button>}
      {photos.length > 1 && <>
        <button type="button" aria-label="上一张配图" disabled={!index} onClick={() => select(index - 1)}><ArrowLeft /></button>
        <button type="button" aria-label="下一张配图" disabled={index === photos.length - 1} onClick={() => select(index + 1)}><ArrowRight /></button>
      </>}
    </figure>
    {socialCaption(photo) && <p className="news-note-caption">图题 · {socialCaption(photo)}</p>}
  </div>;
}

function PhotoButtons({ photos, index, grid, select, preview, selectedRef, design }) {
  const strip = React.useRef(null);
  // Reveal the selection within the strip without scrolling the manuscript.
  React.useLayoutEffect(() => {
    const root = strip.current;
    if (preview || root.scrollHeight <= root.clientHeight) return;
    const bounds = root.getBoundingClientRect();
    const box = root.children[index].getBoundingClientRect();
    if (box.top < bounds.top + 4) root.scrollTop += box.top - bounds.top - 4;
    else if (box.bottom > bounds.bottom - 4) root.scrollTop += box.bottom - bounds.bottom + 4;
  }, [grid, preview, index, photos.length]);
  const navigate = (event, i) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const vertical = event.key === 'ArrowUp' || event.key === 'ArrowDown';
    const columns = vertical && !grid ? getComputedStyle(strip.current).gridTemplateColumns.split(' ').length : 3;
    const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: photos.length - 1,
      ArrowUp: i - columns, ArrowDown: i + columns }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    if (!photos[next]) return;
    strip.current.children[next].focus();
    if (!preview) select(next);
  };
  return <div ref={strip} className={grid ? 'news-note-grid' : 'news-note-thumbnails'} role="group"
    aria-label={preview ? '微博配图' : '图片顺序'}>
    {photos.map((photo, i) => <button type="button" key={photo.id} ref={i === index ? selectedRef : undefined}
      className={grid && !preview && i === index ? 'news-note-main-photo' : undefined}
      aria-pressed={preview ? undefined : index === i}
      aria-label={preview ? `查看第 ${i + 1} 张` : i === 0 ? '封面图' : `选中第 ${i + 1} 张`}
      onKeyDown={event => navigate(event, i)} onClick={event => select(i, event.currentTarget)}>
      <PageImage thumb photo={photo} index={i} design={design} />
      {!preview && <span className="news-note-number">{i + 1}{grid && !i && ' 首图'}</span>}
    </button>)}
  </div>;
}

export default function NewsSocialPhotos({ note, microblog, materialPhotos, userId, workspaceId, getDraftSnapshot, referenceText, onChange, preview = false,
  selectedId, onSelectId, pasteRef }) {
  // Only the carousel uses these display keys. Real gallery IDs and the
  // delivery order stay separate in both the picker and the stored draft.
  const { photos: sources, xhsPages } = note;
  const sequence = React.useMemo(() => xhsPages || sources.map(p => photoPage(Number(p.id))), [xhsPages, sources]);
  const photos = React.useMemo(() => {
    if (!xhsPages) return sources;
    const byId = new Map(sources.map(photo => [Number(photo.id), photo]));
    return xhsPages.map(page => page.kind === 'photo' ? byId.get(page.photoId) : { page, id: xhsPageKey(page) });
  }, [xhsPages, sources]);
  const standalone = xhsPages ? photos.filter(photo => !photo.page) : photos;
  const maxPhotos = NEWS_PHOTO_LIMIT - (photos.length - standalone.length);
  const { Component: View, failed, retry } = useDeferredComponent(loadPage, !!xhsPages);
  const design = { View, failed, retry, userId, workspaceId, photos: sources, total: photos.length };
  const [dialog, setDialog] = React.useState(null);
  const [importing, setImporting] = React.useState(false);
  const [storageFull, setStorageFull] = React.useState(false);
  const files = React.useRef(null);
  const [localId, setLocalId] = React.useState(selectedId);
  const controlled = selectedId !== undefined && !!onSelectId;
  const focused = controlled ? selectedId : localId;
  const setFocused = id => {
    if (!controlled) setLocalId(id);
    onSelectId?.(id);
  };
  const [picking, setPicking] = React.useState(false);
  const [expanded, setExpanded] = React.useState(null);
  const [source, setSource] = React.useState(null);
  const inspectRef = React.useRef(null);
  const previewTile = React.useRef(null);
  const returnTo = React.useRef(null);
  const index = Math.max(0, photos.findIndex(photo => String(photo.id) === String(focused)));
  const current = photos[index];
  const save = (next, pool = sources, focus = current?.id) => {
    if (next.length > NEWS_PHOTO_LIMIT) return '一篇最多排 30 张图，请先减少几张';
    if (!normalizeXhsPages(next)) return '配图无效或文字过长，请核对后重试';
    const byId = new Map(pool.map(photo => [Number(photo.id), photo]));
    const originals = xhsPhotoIds(next).map(id => byId.get(id));
    if (originals.some(photo => !photo)) return '图库原图已变化，请重新选图';
    const selected = next.find(page => xhsPageKey(page) === focus) || next[0];
    setFocused(selected ? xhsPageKey(selected) : null);
    onChange({ photos: originals, xhsPages: next });
    return true;
  };
  const commit = (...args) => {
    const result = save(...args);
    if (result !== true) Toast.warning(result);
    return result === true;
  };
  const attach = next => {
    const selected = restoreManuscriptCaptions(next, sources);
    if (xhsPages) return commit(pickXhsPhotos(sequence, selected.map(p => Number(p.id))), [...sources, ...selected]);
    if (!next.some(photo => photo.id === current?.id)) setFocused(next[0]?.id ?? null);
    onChange({ photos: selected });
    return true;
  };
  const busy = preview || picking || !!source || !!expanded || !!dialog || importing || storageFull;
  const station = useNewsStationDrop({ workspaceId, selectedPhotos: standalone, maxPhotos,
    disabled: busy, onAccept: attach, onFiles: microblog || preview ? null : importFiles });
  // File decoding may outlive this editor. Never write into a different draft
  // or clobber intervening copy edits with a captured version of the note.
  const latest = React.useRef(null);
  const order = sequence.map(xhsPageKey).join('|');
  React.useLayoutEffect(() => {
    latest.current = { order, userId, workspaceId, sequence, commit };
    return () => { latest.current = null; };
  });
  async function importFiles(list) {
    if (!list.length || busy || station.checking) return;
    if (photos.length + list.length > NEWS_PHOTO_LIMIT) return Toast.warning('一篇最多排 30 张图，请先减少几张');
    setImporting(true);
    try {
      const { importXhsLocalImages } = await loadLocal();
      if (!latest.current) return;
      await importXhsLocalImages(list, { userId, workspaceId }, added => {
        const active = latest.current;
        if (!active || active.workspaceId !== workspaceId || active.userId !== userId) return false;
        if (active.order !== order) {
          Toast.info('配图顺序已变化，请重新添加图片');
          return false;
        }
        return active.commit([...active.sequence, ...added], undefined, xhsPageKey(added[0]));
      });
    } catch (error) {
      if (!latest.current) return;
      if (error.code === 'XHS_STORAGE_FULL') setStorageFull(true);
      else Toast.warning(error.message || '未能添加本机图片，请重试');
    } finally { setImporting(false); }
  }
  // Only a deliberate image paste in the note title/body adds a local page.
  // Preserve ordinary text paste even if a rich document also supplies an image.
  React.useImperativeHandle(pasteRef, () => {
    if (microblog || busy || station.checking) return null;
    return event => {
      const data = event.clipboardData;
      if (event.defaultPrevented || !data?.files.length || data.getData('text/plain') ||
          data.getData('text/html') || data.getData('text/uri-list')) return;
      const images = [...data.files];
      if (!images.every(file => file.type.startsWith('image/'))) return;
      event.preventDefault();
      importFiles(images);
    };
  });
  const applyCards = (arranged, focus) => {
    if (!dialog || dialog.order !== order || dialog.userId !== userId || dialog.workspaceId !== workspaceId) return '配图已变化，请重新打开设计';
    const result = save(arranged, sources, xhsPageKey(focus));
    if (result === true) setDialog(null);
    return result;
  };
  const openDesign = target => setDialog({ order, index: target, userId, workspaceId });
  if (source && (source.id !== current?.id || source.workspaceId !== workspaceId)) setSource(null);
  React.useLayoutEffect(() => {
    const trigger = returnTo.current;
    returnTo.current = null;
    if (!trigger) return;
    // The full-image dialog remounts its inspect button after the viewer closes.
    const target = trigger.isConnected ? trigger : inspectRef.current;
    target?.focus({ preventScroll: target !== previewTile.current });
  }, [source, expanded]);
  const select = i => { if (photos[i]) setFocused(photos[i].id); };
  const move = target => {
    if (!photos[target] || target === index) return;
    if (xhsPages) {
      const reordered = sequence.slice();
      reordered.splice(index, 1);
      reordered.splice(target, 0, sequence[index]);
      return commit(reordered);
    }
    const next = [...photos];
    next.splice(index, 1);
    next.splice(target, 0, current);
    setFocused(current.id);
    onChange({ photos: next });
  };
  // undefined is still resolving, while null explicitly selects the legacy workspace.
  const inspect = workspaceId === undefined || current?.page ? undefined
    : event => setSource({ id: current.id, workspaceId, trigger: event.currentTarget });
  const pages = current && <PhotoPages photos={photos} index={index} select={select} inspectRef={inspectRef} inspect={inspect} design={design} />;
  // Replace the Weibo dialog while inspecting so only one layer handles Escape.
  const detail = current && (source ? <NewsSourcePhoto id={source.id} workspaceId={source.workspaceId}
    label={`核对第 ${index + 1} 张配图原图`} caption={socialCaption(current)} onClose={() => {
      returnTo.current = source.trigger;
      setSource(null);
    }} /> : expanded && <Modal visible title="查看配图" width={560} lockBackground
    footer={null} onCancel={() => {
      returnTo.current = previewTile.current || expanded;
      setExpanded(null);
    }}>{pages}</Modal>);
  if (preview) {
    if (!current) return null;
    return <>
      {microblog ? <PhotoButtons grid preview photos={photos} index={index} selectedRef={previewTile}
        select={(i, trigger) => { select(i); setExpanded(trigger); }} /> : pages}
      {detail}
    </>;
  }
  const extras = materialPhotos?.filter(photo => !sources.some(current => String(current.id) === String(photo.id))) || [];
  const fromGallery = <Button size="small" theme="borderless" icon={<ImagePlus size={16} />} onClick={() => setPicking(true)}
    title="从相册、中转站或参考图片选取发布配图">从图库选图</Button>;
  const editingPhoto = current && !current.page;
  const single = !microblog && photos.length === 1;
  const remove = <Button size="small" className="news-note-remove" aria-label="移除当前配图"
    title="从本稿移除，不影响原图" theme="borderless" icon={<Trash2 size={16} />}
    onClick={() => {
      const focus = photos[index + 1]?.id ?? photos[index - 1]?.id ?? null;
      if (xhsPages) return commit(sequence.filter((_, i) => i !== index), sources, focus);
      setFocused(focus);
      onChange({ photos: photos.filter(photo => photo.id !== current.id) });
    }} />;
  return <section className="news-note-images" aria-label="发布配图" data-empty={!current} {...station.dropProps}>
    {microblog ? <div className="news-note-label">
      <strong>微博配图 {photos.length ? `· ${photos.length} 张` : ''}</strong>
      {fromGallery}
      {!current && <small>从相册或中转站选图，按九宫格排版</small>}
    </div> : <>
      {current && <div className="news-note-label news-note-cover-label">
        <strong>{single ? '封面' : `封面与内页 · ${photos.length} 张`}</strong>
        {current.page?.kind === 'local' && <span>仅存本机</span>}
        {current.page?.kind === 'card' && <Button size="small" className="news-note-edit-card" aria-haspopup="dialog"
          onClick={() => openDesign(index)}>编辑图卡</Button>}
        {single && remove}
      </div>}
      <div className="news-note-add" role="group" aria-label="添加配图">
        <Button size="small" theme="borderless" icon={<Type size={16} />} aria-haspopup="dialog"
          title={editingPhoto ? '给照片加字或把多张照片拼成一张图' : '只用文字排成封面和内页'}
          onClick={() => openDesign(editingPhoto ? index : null)}>{editingPhoto ? '设计配图' : '文字做图'}</Button>
        {fromGallery}
        <Button size="small" theme="borderless" icon={<Upload size={16} />} disabled={importing || station.checking}
          title="点击选图、拖入文件或在正文粘贴截图，仅保存在本机浏览器" onClick={() => files.current?.click()}>{importing ? '读取中' : '本机图片'}</Button>
        <input hidden ref={files} type="file" aria-label="选择本机图片" multiple accept="image/png,image/jpeg,image/webp" onChange={event => {
          const list = [...event.target.files];
          event.target.value = '';
          importFiles(list);
        }} />
      </div>
    </>}
    {station.checking && <p role="status">正在核对中转站照片…</p>}
    {extras.length > 0 && extras.length + standalone.length <= maxPhotos &&
      <Button size="small" theme="borderless" onClick={() => attach(mergeNewsPhotos(standalone, extras))}>
        加入素材中的 {extras.length} 张图
      </Button>}
    {current && <>
      {microblog ? <div className="news-note-grid-info">
        <span aria-live="polite">已选第 {index + 1} 张{photos.length > 9 && ` · 共 ${photos.length} 张均打包`}</span>
        <div className="news-note-grid-actions">
          <Button size="small" theme="borderless" icon={<Maximize2 size={14} />} onClick={event => setExpanded(event.currentTarget)}>查看整图</Button>
          {inspect && <Button size="small" theme="borderless" aria-haspopup="dialog" onClick={inspect}>查看原图</Button>}
        </div>
      </div> : pages}
      {!single && <PhotoButtons photos={photos} grid={microblog} index={index} select={select} design={design} />}
      {!single && <div className="news-note-reorder">
        <Button size="small" disabled={!index} onClick={() => move(0)}>{index ? '设为封面' : '已是封面'}</Button>
        {photos.length > 1 && <select aria-label="移动到指定图位" value={index} onChange={event => move(Number(event.target.value))}>
          {photos.map((photo, i) => <option key={i} value={i}>{index === i ? `第 ${i + 1} 张` : `移到第 ${i + 1} 张`}</option>)}
        </select>}
        {photos.length > 1 && <>
          <Button size="small" aria-label="图片前移" theme="borderless" disabled={!index} onClick={() => move(index - 1)}>前移</Button>
          <Button size="small" aria-label="图片后移" theme="borderless" disabled={index === photos.length - 1} onClick={() => move(index + 1)}>后移</Button>
        </>}
        {remove}
      </div>}
      {microblog && socialCaption(current) && <p className="news-note-caption">图题 · {socialCaption(current)}</p>}
      {detail}
    </>}
    {picking && <NewsPhotoPicker workspaceId={workspaceId} photos={standalone} materialPhotos={materialPhotos} maxPhotos={maxPhotos} onClose={() => setPicking(false)}
      onConfirm={selected => {
        if (attach(selected)) setPicking(false);
      }} />}
    {dialog && <CardEditor note={note} page={sequence[dialog.index] || null} photos={sources} userId={userId} workspaceId={workspaceId}
      referenceText={referenceText} sequence={sequence} limit={NEWS_PHOTO_LIMIT}
      onApply={applyCards} onClose={() => setDialog(null)} />}
    {storageFull && <Modal visible lockBackground title="本机图片空间已满" width={400} cancelText="取消"
      okText="清理未使用的图片" onCancel={() => setStorageFull(false)} onOk={async () => {
        try {
          const { cleanupXhsLocalImages } = await loadLocal();
          const count = await cleanupXhsLocalImages({ userId, workspaceId, activeDraft: getDraftSnapshot() });
          Toast.info(count ? `已清理 ${count} 张，请重新添加` : '没有可清理的图片');
        } catch (error) { Toast.warning(error.message); }
        setStorageFull(false);
      }}>
      <p>仅清理本工作空间未被已保存草稿和撤销记录使用的本机图片。请先保存其他标签页中的草稿。清理后无法恢复。</p>
    </Modal>}
  </section>;
}
