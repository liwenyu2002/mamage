import React from 'react';
import { Grip, Image as ImageIcon, Maximize2 } from 'lucide-react';
import { Modal, Button, Input, SegmentedControl } from './ui';
import { IconChevronLeft, IconChevronRight, IconClose } from './ui/icons';
import PhotoImage from './PhotoImage';
import useAlbumPages from './useAlbumPages';
import usePagedItems from './usePagedItems';
import PageControls from './wechat/PageControls';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import { fetchAlbumMediaPage } from './services/albumMediaPage';
import { resolveAssetUrl } from './services/request';
import { getAll as getTransferAll } from './services/transferStore';
import { readableStationPhotos, STATION_PHOTO_BATCH_SIZE } from './services/newsStationPhotos';
import { getPhotoTimelineSectionId, getPhotoTimelineSectionLabel, normalizeTimelineSections } from './utils/albumTimeline';
import { projectPreviewSourceKey } from './utils/projectPreviewPhotos';
import { parseRecordId } from './utils/recordId';
import { NEWS_PHOTO_LIMIT, normalizeNewsPhoto, mergeNewsPhotos } from './utils/newsPhotoSelection';
import './NewsPhotoPicker.css';

function thumbnailUrl(thumb, original) {
  const src = resolveAssetUrl(thumb);
  return src && projectPreviewSourceKey(src) !== projectPreviewSourceKey(resolveAssetUrl(original)) ? src : '';
}

function PickerThumbnail({ photo, alt = '' }) {
  const src = thumbnailUrl(photo.thumbUrl, photo.url);
  return src ? <img src={src} alt={alt} loading="lazy" decoding="async" draggable={false} />
    : <span className="news-picker-thumb-placeholder" aria-hidden="true"><ImageIcon /></span>;
}

async function loadStationPage(photos, page, workspaceId, signal) {
  const start = (page - 1) * STATION_PHOTO_BATCH_SIZE;
  const batch = photos.slice(start, start + STATION_PHOTO_BATCH_SIZE);
  const list = await readableStationPhotos(batch, { workspaceId, signal });
  return { list, hasMore: start + batch.length < photos.length };
}

function AlbumTile({ album, onOpen }) {
  const cover = thumbnailUrl(album.coverThumbUrl, album.coverUrl || album.cover);
  return <button type="button" className="news-picker-album" onClick={() => onOpen(album)}>
    {cover ? <img src={cover} alt="" loading="lazy" decoding="async" />
      : <span className="news-picker-album-placeholder" aria-hidden="true" />}
    <strong>{album.projectName || album.name || album.title || '未命名相册'}</strong>
    <small>{album.photoCount ?? album.count ?? 0} 张</small>
  </button>;
}

function timelineKey(photo) {
  const id = getPhotoTimelineSectionId(photo);
  const name = getPhotoTimelineSectionLabel(photo);
  return id ? 'id:' + id : name ? 'name:' + name : 'unassigned';
}

function albumTimeline(album, photos, availableSections) {
  const sections = normalizeTimelineSections(availableSections ??
    album?.timelineSections ?? album?.timeline_sections ?? album?.meta?.timelineSections);
  const options = new Map(sections.map(section => [section.id ? 'id:' + section.id : 'name:' + section.name, section.name]));
  for (const photo of photos) {
    const name = getPhotoTimelineSectionLabel(photo, sections);
    const key = timelineKey(photo);
    if (name && !options.has(key)) options.set(key, name);
  }
  return options;
}

function SelectedPhotos({ photos, onMove, onRemove, onPreview, clearRef }) {
  const strip = React.useRef(null);
  const drag = React.useRef(null);
  const nextFocus = React.useRef(null);
  const [dropId, setDropId] = React.useState(null);

  React.useLayoutEffect(() => {
    if (!nextFocus.current) return;
    const { id, focus } = nextFocus.current;
    nextFocus.current = null;
    const handle = strip.current?.querySelector(`[data-photo-id="${id}"] .news-picker-sort-handle`);
    handle?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (focus) (handle || clearRef.current)?.focus({ preventScroll: true });
  }, [photos, clearRef]);

  const move = (id, index) => {
    if (index < 0 || index >= photos.length || photos[index].id === id) return;
    nextFocus.current = { id, focus: false };
    onMove(id, index);
  };
  const remove = (id, index) => {
    nextFocus.current = { id: photos[index + 1]?.id ?? photos[index - 1]?.id, focus: true };
    onRemove(id);
  };

  const dropTarget = (x, y) => {
    const card = document.elementFromPoint(x, y)?.closest('[data-photo-id]');
    return strip.current?.contains(card) ? Number(card.dataset.photoId) : null;
  };
  const startDrag = (event, id) => {
    if (!event.isPrimary || event.button !== 0 || photos.length < 2) return;
    drag.current = { pointerId: event.pointerId, id, x: event.clientX, y: event.clientY, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const updateDrag = event => {
    const active = drag.current;
    if (active?.pointerId !== event.pointerId) return;
    if (!active.moved && Math.hypot(event.clientX - active.x, event.clientY - active.y) < 6) return;
    active.moved = true;
    const bounds = strip.current?.getBoundingClientRect();
    if (bounds && event.clientY >= bounds.top && event.clientY <= bounds.bottom) {
      if (event.clientX < bounds.left + 20) strip.current.scrollLeft -= 16;
      if (event.clientX > bounds.right - 20) strip.current.scrollLeft += 16;
    }
    setDropId(dropTarget(event.clientX, event.clientY));
  };
  const finishDrag = event => {
    const active = drag.current;
    if (active?.pointerId !== event.pointerId) return;
    drag.current = null;
    setDropId(null);
    if (event.type === 'pointerup' && active.moved) {
      const target = dropTarget(event.clientX, event.clientY);
      move(active.id, photos.findIndex(photo => photo.id === target));
    }
  };

  if (!photos.length) return null;
  return <ol ref={strip} className="news-picker-selection" aria-label="已选照片">
    {photos.map((photo, index) => {
      const { id } = photo;
      return <li key={id} data-photo-id={id} data-drop-target={dropId === id || undefined}>
        <button type="button" className="news-picker-sort-handle" aria-label={`调整照片 ${id} 的顺序`}
          aria-description={`第 ${index + 1} 张，共 ${photos.length} 张。可拖动或用左右方向键调整顺序`}
          onPointerDown={event => startDrag(event, id)} onPointerMove={updateDrag}
          onPointerUp={finishDrag} onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}
          onKeyDown={event => {
            const target = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: photos.length - 1 }[event.key];
            if (target == null) return;
            event.preventDefault();
            move(id, target);
          }}>
          <PickerThumbnail photo={photo} />
          <span className="news-picker-selection-position" aria-hidden="true">{index + 1}</span>
          <Grip className="news-picker-grip" aria-hidden="true" />
        </button>
        <div className="news-picker-selection-controls">
          <button type="button" aria-label={`将照片 ${id} 前移`} aria-disabled={index === 0}
            onClick={() => move(id, index - 1)}><IconChevronLeft /></button>
          <button type="button" aria-label={`将照片 ${id} 后移`} aria-disabled={index === photos.length - 1}
            onClick={() => move(id, index + 1)}><IconChevronRight /></button>
          <button type="button" aria-label={`查看原图 ${id}`} onClick={() => onPreview(photo)}><Maximize2 aria-hidden="true" /></button>
          <button type="button" aria-label={`移除照片 ${id}`} onClick={() => remove(id, index)}><IconClose /></button>
        </div>
      </li>;
    })}
  </ol>;
}

// Only mounted while open. Aborted requests cannot replace a newer album or search.
export default function NewsPhotoPicker(props) {
  return <ScopedNewsPhotoPicker key={props.workspaceId || 'legacy'} {...props} />;
}

function ScopedNewsPhotoPicker({ workspaceId, photos, materialPhotos, onConfirm, onClose }) {
  const [selected, setSelected] = React.useState(() => mergeNewsPhotos(photos));
  const [materials] = React.useState(() => mergeNewsPhotos(materialPhotos || []));
  const [stationPhotos, setStationPhotos] = React.useState([]);
  const [source, setSource] = React.useState(() => materials.some(row => !selected.some(p => p.id === row.id)) ? 'materials' : 'albums');
  const sources = [
    ...(materials.length ? [{ value: 'materials', label: '本稿配图' }] : []),
    { value: 'albums', label: '相册' },
    { value: 'station', label: '中转站' },
  ];
  const [album, setAlbum] = React.useState(null);
  const [albumSections, setAlbumSections] = React.useState(undefined);
  const [keyword, setKeyword] = React.useState('');
  const [section, setSection] = React.useState('all');
  const [limitNotice, setLimitNotice] = React.useState(false);
  const [preview, setPreview] = React.useState(null);
  const clearRef = React.useRef(null);
  const confirmingRequest = React.useRef(null);
  const [confirming, setConfirming] = React.useState(false);
  const [confirmNotice, setConfirmNotice] = React.useState('');
  const [unavailableIds, setUnavailableIds] = React.useState([]);
  React.useLayoutEffect(() => () => confirmingRequest.current?.abort(), []);
  const selectedOrder = React.useMemo(() => new Map(selected.map((photo, index) => [photo.id, index + 1])), [selected]);
  const headers = React.useMemo(() => workspaceHeaders(workspaceId), [workspaceId]);
  const browsingAlbums = source === 'albums' && !album;
  const albumPages = useAlbumPages(keyword, { enabled: browsingAlbums, headers });
  const filteredSection = albumSections && section !== 'all'
    ? section === 'unassigned' ? section : section.startsWith('id:') ? parseRecordId(section.slice(3)) || undefined : undefined
    : undefined;
  const loadPhotos = React.useCallback(async (page, signal, cursor) => {
    if (source === 'materials') return { list: materials };
    if (source === 'station') {
      return loadStationPage(stationPhotos, page, workspaceId, signal);
    }
    const includeTimelineSections = page === 1 && filteredSection === undefined;
    const result = await fetchAlbumMediaPage(album.id, { mediaType: 'image', limit: 40, cursor, signal, headers,
      timelineSectionId: filteredSection, includeTimelineSections });
    if (!signal.aborted && includeTimelineSections) setAlbumSections(result.timelineSections);
    return { ...result, list: result.list.map(photo => normalizeNewsPhoto(photo, album)).filter(Boolean) };
  }, [source, album, headers, materials, stationPhotos, workspaceId, filteredSection]);
  const photoPages = usePagedItems(loadPhotos, { enabled: !browsingAlbums });
  const pages = browsingAlbums ? albumPages : photoPages;
  const { items: rows, hasMore, busy } = pages;
  const sections = React.useMemo(() => album ? albumTimeline(album, rows, albumSections) : new Map(), [album, rows, albumSections]);
  const hasTimeline = sections.size > 0 || album?.timelineEnabled === true || album?.meta?.timelineEnabled === true;
  const localSectionFilter = section !== 'all' && filteredSection === undefined;
  // A request may reach an older server during a rolling update.
  const visibleRows = React.useMemo(() => browsingAlbums ? rows : rows.filter(photo =>
    !unavailableIds.includes(photo.id) && (section === 'all' || timelineKey(photo) === section)),
  [browsingAlbums, rows, section, unavailableIds]);

  const openAlbum = next => {
    setAlbum(next);
    setAlbumSections(undefined);
    setSection('all');
    setKeyword('');
  };
  const resetConfirmation = () => {
    confirmingRequest.current?.abort();
    confirmingRequest.current = null;
    setConfirming(false);
    setConfirmNotice('');
  };
  const confirm = async () => {
    if (confirmingRequest.current) return;
    if (!selected.length) { onConfirm([]); return; }
    const controller = new AbortController();
    confirmingRequest.current = controller;
    setConfirming(true);
    setConfirmNotice('');
    let current;
    try {
      current = await readableStationPhotos(selected, { workspaceId, signal: controller.signal, requireScopedProjection: true });
    } catch {
      if (!controller.signal.aborted) setConfirmNotice('暂时无法核对所选照片，请重试。');
      return;
    } finally {
      if (confirmingRequest.current === controller) {
        confirmingRequest.current = null;
        if (!controller.signal.aborted) setConfirming(false);
      }
    }
    if (controller.signal.aborted) return;
    const currentIds = new Set(current.map(photo => photo.id));
    const removed = selected.flatMap((photo, index) => currentIds.has(photo.id) ? [] : [{ id: photo.id, position: index + 1 }]);
    setSelected(current);
    setLimitNotice(false);
    if (removed.length) {
      setUnavailableIds(previous => [...previous, ...removed.map(photo => photo.id)]);
      const positions = removed.map(photo => photo.position).join('、');
      const prompt = current.length ? '请核对剩余选择后继续。' : '请重新选图，或确认清空。';
      setConfirmNotice(`原第 ${positions} 张照片在当前小组已不可用，已移除。${prompt}`);
      return;
    }
    onConfirm(current);
  };

  const remove = id => {
    resetConfirmation();
    setSelected(previous => previous.filter(photo => photo.id !== id));
    setLimitNotice(false);
  };
  const choose = photo => {
    if (selectedOrder.has(photo.id)) remove(photo.id);
    else if (selected.length < NEWS_PHOTO_LIMIT) {
      resetConfirmation();
      setSelected(previous => mergeNewsPhotos(previous, [photo]));
      setLimitNotice(false);
    }
    else setLimitNotice(true);
  };
  const move = (id, position) => {
    resetConfirmation();
    setSelected(previous => {
      const index = previous.findIndex(photo => photo.id === id);
      if (index < 0 || index === position) return previous;
      const next = [...previous];
      const [moved] = next.splice(index, 1);
      next.splice(position, 0, moved);
      return next;
    });
  };
  const selectVisible = () => {
    resetConfirmation();
    setLimitNotice(selected.length + visibleRows.filter(photo => !selectedOrder.has(photo.id)).length > NEWS_PHOTO_LIMIT);
    setSelected(previous => mergeNewsPhotos(previous, visibleRows));
  };
  const loadingText = source === 'materials' ? '正在读取配图…' : source === 'station' ? '正在核对中转站照片…' : album ? '正在读取照片…' : '正在读取相册…';
  const emptyText = source === 'materials' ? '暂无配图' : source === 'station' ? '中转站暂无当前小组可用的照片' : album ? '相册暂无照片' : '没有找到相册';

  return <>
    <Modal visible className="news-photo-picker" title="选择活动照片" width={820} onCancel={onClose} footer={
      <div className="news-picker-bottom">
        <SelectedPhotos photos={selected} onMove={move} onRemove={remove} onPreview={setPreview} clearRef={clearRef} />
        {confirmNotice && <p role="alert" className="news-picker-message">{confirmNotice}</p>}
        <div className="news-picker-footer">
          <span role="status">已选 {selected.length} / {NEWS_PHOTO_LIMIT} 张{limitNotice ? '，已达上限' : ''}</span>
          <Button ref={clearRef} theme="borderless" onClick={() => { resetConfirmation(); setSelected([]); setLimitNotice(false); }}>清空选择</Button>
          <Button type="primary" loading={confirming} onClick={confirm}>使用所选照片</Button>
        </div>
      </div>}>
      <div className="news-picker">
        <div className="news-picker-toolbar" data-with-materials={materials.length > 0 || undefined}>
          <SegmentedControl label="照片来源" value={source} options={sources}
            onChange={value => {
              if (value === 'station') setStationPhotos(getTransferAll().map(photo => normalizeNewsPhoto(photo)).filter(Boolean));
              setSource(value);
              openAlbum(null);
            }} />
          {browsingAlbums ? <Input aria-label="搜索活动相册" placeholder="搜索相册" value={keyword} onChange={setKeyword} /> : null}
        </div>
        {album ? <>
          <div className="news-picker-path">
            <Button icon={<IconChevronLeft />} size="small" theme="borderless" onClick={() => openAlbum(null)}>相册</Button>
            <strong>{album.projectName || album.name || album.title}</strong>
            <Button size="small" theme="borderless" disabled={busy || !visibleRows.length} onClick={selectVisible}>选择本页</Button>
          </div>
          {hasTimeline && <div className="news-picker-timeline">
            <label>时间线环节 <select value={section} onChange={event => setSection(event.target.value)}>
              <option value="all">全部环节</option>
              {[...sections].map(([key, name]) => <option key={key} value={key}>{name}</option>)}
              <option value="unassigned">未归类</option>
            </select></label>
            {hasMore && localSectionFilter && <span>仅筛选已加载的照片</span>}
          </div>}
        </> : null}
        <div className={`news-picker-grid${browsingAlbums ? '' : ' is-photos'}`} aria-busy={busy}>
          {visibleRows.map(row => browsingAlbums ? <AlbumTile key={row.id} album={row} onOpen={openAlbum} />
            : <button type="button" className="news-picker-photo" key={row.id}
            aria-label={`选择照片 ${row.id}`} aria-description={row.description || row.title || row.originalFilename || undefined}
            aria-pressed={selectedOrder.has(row.id)} onClick={() => choose(row)}>
            <PickerThumbnail photo={row} alt={row.description || '活动照片'} />
            <span className="news-picker-check" aria-hidden="true">{selectedOrder.get(row.id) ?? ''}</span>
          </button>)}
        </div>
        {!busy && !pages.error && section !== 'all' && !visibleRows.length && <p className="news-picker-message">
          {hasMore ? '已加载的照片中暂无此环节，可继续加载。' : '此环节暂无照片。'}
        </p>}
        {source === 'station' && !busy && !pages.error && hasMore && !rows.length &&
          <p className="news-picker-message">已核对的照片在当前小组不可用，可继续加载。</p>}
        <div className="news-picker-pagination">
          <PageControls pages={pages} loadingText={loadingText} emptyText={section === 'all' ? emptyText : ''} />
        </div>
      </div>
    </Modal>
    {preview && <Modal visible width={760} className="news-picker-original" title="查看原图"
      lockBackground onCancel={() => setPreview(null)} footer={null}>
      <PhotoImage src={resolveAssetUrl(preview.fullUrl || preview.url)} alt={preview.description || preview.title || '活动照片'}
        decoding="async" unavailable={<p role="status">原图暂不可用</p>} />
    </Modal>}
  </>;
}
