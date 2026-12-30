import React from 'react';
import { GripVertical, Maximize2 } from 'lucide-react';
import { Modal, Button, Input, SegmentedControl } from './ui';
import { IconChevronLeft, IconChevronRight, IconClose, IconSimilarStack } from './ui/icons';
import PhotoImage from './PhotoImage';
import useAlbumPages from './useAlbumPages';
import usePagedItems from './usePagedItems';
import PageControls from './wechat/PageControls';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import { fetchAlbumMediaPage } from './services/albumMediaPage';
import { resolveAssetUrl } from './services/request';
import { getAll as getTransferAll, getMediaKind } from './services/transferStore';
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
    : <span className="news-picker-thumb-placeholder" aria-hidden="true"><IconSimilarStack /></span>;
}

async function loadStationPage(photos, page, workspaceId, signal) {
  const start = (page - 1) * STATION_PHOTO_BATCH_SIZE;
  const batch = photos.slice(start, start + STATION_PHOTO_BATCH_SIZE);
  const list = await readableStationPhotos(batch, { workspaceId, signal });
  return { list, hasMore: start + batch.length < photos.length };
}

function albumLabel(album) {
  return album.projectName || album.name || album.title || '未命名相册';
}

function AlbumTile({ album, onOpen }) {
  const cover = thumbnailUrl(album.coverThumbUrl, album.coverUrl || album.cover);
  return <button type="button" className="news-picker-album" onClick={() => onOpen(album)}>
    {cover ? <img src={cover} alt="" loading="lazy" decoding="async" />
      : <span className="news-picker-album-placeholder" aria-hidden="true" />}
    <strong>{albumLabel(album)}</strong>
    <small>{album.photoCount ?? album.count ?? 0} 张</small>
  </button>;
}

function timelineKey(photo) {
  const id = getPhotoTimelineSectionId(photo);
  const name = getPhotoTimelineSectionLabel(photo);
  return id ? 'id:' + id : name ? 'name:' + name : 'unassigned';
}

function stationAlbumKey(photo) {
  return String(parseRecordId(photo.projectId) || '');
}

// Never group by a display name or by metadata cached in the transfer store.
function stationAlbums(photos, hasMore) {
  const groups = new Map();
  for (const photo of photos) {
    const id = stationAlbumKey(photo);
    if (!id) continue;
    if (!groups.has(id)) groups.set(id, { name: photo.projectTitle || '相册', count: 0 });
    groups.get(id).count++;
  }
  for (const [id, { name, count }] of groups) {
    groups.set(id, `${name} #${id}（${hasMore ? '已核对 ' : ''}${count} 张）`);
  }
  return groups;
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

  const move = (id, index, focusHandle = false) => {
    if (index < 0 || index >= photos.length || photos[index].id === id) return;
    nextFocus.current = { id, focus: focusHandle };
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
    if (drag.current || !event.isPrimary || event.button !== 0 || photos.length < 2) return;
    drag.current = { pointerId: event.pointerId, id, x: event.clientX, y: event.clientY,
      scrollLeft: strip.current.scrollLeft, moved: false };
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const updateDrag = event => {
    const active = drag.current;
    if (active?.pointerId !== event.pointerId) return;
    if (!active.moved && Math.hypot(event.clientX - active.x, event.clientY - active.y) < 6) return;
    active.moved = true;
    const bounds = strip.current?.getBoundingClientRect();
    if (bounds && event.clientY >= bounds.top && event.clientY <= bounds.bottom &&
        event.clientX >= bounds.left && event.clientX <= bounds.right) {
      if (event.clientX < bounds.left + 20) strip.current.scrollLeft -= 16;
      if (event.clientX > bounds.right - 20) strip.current.scrollLeft += 16;
    }
    setDropId(dropTarget(event.clientX, event.clientY));
  };
  const cancelDrag = () => {
    if (drag.current.moved) strip.current.scrollLeft = drag.current.scrollLeft;
    drag.current = null;
    setDropId(null);
  };
  const finishDrag = event => {
    const active = drag.current;
    if (active?.pointerId !== event.pointerId) return;
    const target = event.type === 'pointerup' && active.moved ? dropTarget(event.clientX, event.clientY) : null;
    if (target == null || target === active.id) return cancelDrag();
    drag.current = null;
    setDropId(null);
    move(active.id, photos.findIndex(photo => photo.id === target));
  };

  if (!photos.length) return null;
  return <ol ref={strip} className="news-picker-selection" aria-label="已选照片">
    {photos.map((photo, index) => {
      const { id } = photo;
      return <li key={id} data-photo-id={id} data-drop-target={dropId === id || undefined}>
        <button type="button" className="news-picker-sort-handle" aria-label={`调整照片 ${id} 的顺序`}
          aria-description={`第 ${index + 1} 张，共 ${photos.length} 张。可拖动或用左右方向键调整顺序，Home 移至首位，End 移至末位`}
          onPointerDown={event => startDrag(event, id)} onPointerMove={updateDrag}
          onPointerUp={finishDrag} onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}
          onKeyDown={event => {
            if (event.key === 'Escape' && drag.current) {
              event.preventDefault();
              cancelDrag();
              return;
            }
            const target = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: photos.length - 1 }[event.key];
            if (target == null) return;
            event.preventDefault();
            move(id, target, true);
          }}>
          <PickerThumbnail photo={photo} />
          <span className="news-picker-selection-position" aria-hidden="true">{index + 1}</span>
          <GripVertical className="news-picker-grip" aria-hidden="true" />
        </button>
        <div className="news-picker-selection-controls">
          <button type="button" aria-label={`将照片 ${id} 前移`} aria-disabled={index === 0}
            onClick={() => move(id, index - 1)}><IconChevronLeft /></button>
          <button type="button" aria-label={`将照片 ${id} 后移`} aria-disabled={index === photos.length - 1}
            onClick={() => move(id, index + 1)}><IconChevronRight /></button>
          <button type="button" aria-label={`查看原图 ${id}`} onClick={() => onPreview(photo)}><Maximize2 aria-hidden="true" /></button>
          <button type="button" aria-label={`移除照片 ${id}`} onClick={() => remove(id, index)}><IconClose /></button>
          {photos.length > 1 && <button type="button" className="news-picker-move-first"
            aria-label={`将照片 ${id} 移至首位`} disabled={index === 0}
            onClick={() => move(id, 0, true)}>移至首位</button>}
        </div>
      </li>;
    })}
  </ol>;
}

// Only mounted while open. Aborted requests cannot replace a newer album or search.
export default function NewsPhotoPicker(props) {
  return <ScopedNewsPhotoPicker key={`${props.workspaceId || 'legacy'}:${props.single ? 'single' : 'multi'}`} {...props} />;
}

function ScopedNewsPhotoPicker({ workspaceId, photos, materialPhotos, single = false, maxPhotos = NEWS_PHOTO_LIMIT, onConfirm, onClose }) {
  const limit = Math.max(0, Math.min(NEWS_PHOTO_LIMIT, Math.trunc(maxPhotos) || 0));
  const [selected, setSelected] = React.useState(() => single ? [] : mergeNewsPhotos(photos).slice(0, limit));
  const [materials, setMaterials] = React.useState(() => mergeNewsPhotos(materialPhotos || []));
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
  const [filling, setFilling] = React.useState(false);
  const [preview, setPreview] = React.useState(null);
  const clearRef = React.useRef(null);
  const pickerRef = React.useRef(null);
  const focusSearchFromEmpty = React.useRef(false);
  const confirmRef = React.useRef(null);
  const selectionId = React.useId();
  const confirmingRequest = React.useRef(null);
  const [confirming, setConfirming] = React.useState(false);
  const [confirmNotice, setConfirmNotice] = React.useState('');
  const [unavailableIds, setUnavailableIds] = React.useState([]);
  React.useLayoutEffect(() => () => confirmingRequest.current?.abort(), []);
  const selectedOrder = React.useMemo(() => new Map(selected.map((photo, index) => [photo.id, single ? '✓' : index + 1])), [selected, single]);
  const full = selected.length >= limit;
  const needsPhoto = single && selected.length !== 1;
  // Entering or leaving an album unmounts the button that opened the next view.
  React.useLayoutEffect(() => {
    if (!single || document.activeElement !== document.body) return;
    pickerRef.current.querySelector(album ? '.news-picker-path button' : '.news-picker-toolbar [aria-pressed="true"]')?.focus();
  }, [single, album]);

  // Loading disables the submit button. Recover lost focus without interrupting a new choice.
  React.useLayoutEffect(() => {
    if (!single || !confirmNotice || (document.activeElement !== document.body && document.activeElement !== confirmRef.current)) return;
    const picker = pickerRef.current;
    const target = needsPhoto
      ? picker.querySelector('.news-picker-photo') || picker.querySelector('.news-picker-toolbar [aria-pressed="true"]')
      : confirmRef.current;
    target?.focus();
  }, [single, confirmNotice, needsPhoto]);
  const headers = React.useMemo(() => workspaceHeaders(workspaceId), [workspaceId]);
  const station = source === 'station';
  const browsingAlbums = source === 'albums' && !album;
  React.useLayoutEffect(() => {
    if (!focusSearchFromEmpty.current) return;
    focusSearchFromEmpty.current = false;
    if (browsingAlbums) pickerRef.current?.querySelector('.news-picker-toolbar input')?.focus();
  }, [browsingAlbums]);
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
  const sections = React.useMemo(() => station ? stationAlbums(rows, hasMore) : album ? albumTimeline(album, rows, albumSections) : new Map(),
    [station, hasMore, album, rows, albumSections]);
  const showFilter = sections.size > 0 || album?.timelineEnabled === true || album?.meta?.timelineEnabled === true;
  const filtering = section !== 'all' && (!station || sections.has(section));
  // The station authorizes each new page. Other sources can still contain
  // revoked records, and older servers can ignore the timeline filter.
  const visibleRows = browsingAlbums ? rows : rows.filter(photo =>
    (station || !unavailableIds.includes(photo.id)) &&
    (!filtering || (station ? stationAlbumKey(photo) : timelineKey(photo)) === section));

  const openAlbum = next => {
    setAlbum(next);
    setAlbumSections(undefined);
    setSection('all');
    setFilling(false);
    setKeyword('');
  };
  const resetConfirmation = () => {
    setFilling(false);
    confirmingRequest.current?.abort();
    confirmingRequest.current = null;
    setConfirming(false);
    setConfirmNotice('');
  };
  React.useLayoutEffect(() => {
    if (!full) return;
    if (selected.length === limit) return setFilling(false);
    resetConfirmation();
    setSelected(selected.slice(0, limit));
  }, [selected, limit, full]);
  const checkPhotos = async (candidates, onChecked, failure = '暂时无法核对所选照片，请重试。') => {
    if (confirmingRequest.current) return;
    const controller = new AbortController();
    confirmingRequest.current = controller;
    setConfirming(true);
    setConfirmNotice('');
    let current;
    try {
      current = await readableStationPhotos(candidates, { workspaceId, signal: controller.signal, requireScopedProjection: true });
    } catch {
      if (!controller.signal.aborted) setConfirmNotice(failure);
      return;
    } finally {
      if (confirmingRequest.current === controller) {
        confirmingRequest.current = null;
        if (!controller.signal.aborted) setConfirming(false);
      }
    }
    if (!controller.signal.aborted) onChecked(current);
  };
  const restorePhotos = current => {
    // Restore only freshly authorized records. Picking and confirming remain separate.
    const restored = new Map(current.map(photo => [photo.id, photo]));
    setMaterials(previous => previous.map(photo => restored.get(photo.id) || photo));
    setUnavailableIds(previous => previous.filter(id => !restored.has(id)));
  };
  const retryMaterials = () => checkPhotos(materials, current => {
    if (current.length) restorePhotos(current);
    else setConfirmNotice('重新核验后仍无可用配图，请从相册选图。');
  }, '暂时无法核验本稿配图，请重试。');
  const finishConfirmation = current => {
    const checked = new Map(current.map(photo => [photo.id, photo]));
    const removed = selected.flatMap((photo, index) => checked.has(photo.id) ? [] : [{ id: photo.id, position: index + 1 }]);
    setSelected(current);
    if (removed.length) {
      // Apply revocations to this query, including any page still in flight.
      if (station) photoPages.updateItems(rows => rows.flatMap(row =>
        selectedOrder.has(row.id) ? checked.get(row.id) || [] : row));
      setUnavailableIds(previous => [...previous, ...removed.map(photo => photo.id)]);
      if (single) {
        setConfirmNotice('这张照片在当前小组已不可用，请重新选图。');
        return;
      }
      const positions = removed.map(photo => photo.position).join('、');
      const prompt = current.length ? '请核对剩余选择后继续。' : '请重新选图，或确认清空。';
      setConfirmNotice(`原第 ${positions} 张照片在当前小组已不可用，已移除。${prompt}`);
      return;
    }
    onConfirm(current);
  };
  const confirm = () => {
    if (needsPhoto || confirmingRequest.current) return;
    if (!selected.length) { onConfirm([]); return; }
    return checkPhotos(selected, finishConfirmation);
  };

  const remove = id => {
    resetConfirmation();
    setSelected(previous => previous.filter(photo => photo.id !== id));
  };
  const choose = photo => {
    if (selectedOrder.has(photo.id)) remove(photo.id);
    else if (single ? limit > 0 : !full) {
      resetConfirmation();
      setSelected(previous => single ? [photo] : mergeNewsPhotos(previous, [photo]));
    }
  };
  const move = (id, position) => {
    // Reordering preserves membership. Pending additions follow the new order.
    if (!filling) resetConfirmation();
    setSelected(previous => {
      const index = previous.findIndex(photo => photo.id === id);
      if (index < 0 || index === position) return previous;
      const next = [...previous];
      const [moved] = next.splice(index, 1);
      next.splice(position, 0, moved);
      return next;
    });
  };
  // The station reader restores author order and the pager deduplicates IDs.
  const additions = visibleRows.filter(photo => !selectedOrder.has(photo.id));
  const selectVisible = () => {
    if (station && (!filtering || pages.error)) return setFilling(false);
    const next = selected.concat(additions);
    if (station && hasMore && next.length < limit) {
      setFilling(true);
      pages.loadNext();
      return;
    }
    resetConfirmation();
    setSelected(next.slice(0, limit));
  };
  // A revoked group must not silently reactivate when another page contains it.
  React.useEffect(() => {
    if (station && !filtering) setSection('all');
  }, [station, filtering]);
  // Only an explicit album selection advances station pages. Commit once, after
  // all needed pages have been checked, so a failed read never adds a partial batch.
  React.useEffect(() => {
    if (filling && !busy) selectVisible();
  });
  const loadingText = source === 'materials' ? '正在读取配图…' : station ? '正在核对中转站照片…' : album ? '正在读取照片…' : '正在读取相册…';
  const emptyText = source === 'materials' ? '暂无配图' : station ? '中转站暂无当前小组可用的照片' : album ? '相册暂无照片' : '没有找到相册';
  const pagination = <div className="news-picker-pagination">
    {source === 'materials' && !busy && !pages.error && !visibleRows.length ? <>
      <p role="status">本稿配图暂不可用，可切换到相册选图。</p>
      <Button onClick={() => {
        focusSearchFromEmpty.current = true;
        setSource('albums');
      }}>从相册选图</Button>
      <Button disabled={confirming} onClick={retryMaterials}>重新核验本稿配图</Button>
    </> : <PageControls pages={pages} loadingText={loadingText} emptyText={filtering ? '' : emptyText} />}
  </div>;

  return <>
    <Modal visible className="news-photo-picker" title={single ? '选择替换照片' : '选择活动照片'} width={820} onCancel={onClose} footer={
      <div className="news-picker-bottom">
        {!single && <SelectedPhotos photos={selected} onMove={move} onRemove={remove} onPreview={setPreview} clearRef={clearRef} />}
        {confirmNotice && <p role="alert" className="news-picker-message">{confirmNotice}</p>}
        <div className="news-picker-footer">
          {single ? <>
            <span role="status" id={selectionId} aria-atomic="true">
              {!limit ? '已达上限，无法再添加照片' : confirming ? '正在核对照片权限…' : selected.length ? `已选照片 ${selected[0].id}，可换选` : '请选择一张照片'}
            </span>
            {selected.length > 0 && <Button theme="borderless" disabled={confirming} aria-describedby={selectionId}
              onClick={() => setPreview(selected[0])}>查看原图</Button>}
          </> : <>
            <span role="status">已选 {selected.length} / {limit} 张{full ? '，已达上限' : ''}</span>
            <Button ref={clearRef} theme="borderless" onClick={() => { resetConfirmation(); setSelected([]); }}>清空选择</Button>
          </>}
          <Button type="primary" ref={single ? confirmRef : undefined} aria-describedby={single ? selectionId : undefined}
            disabled={needsPhoto || filling} loading={confirming} onClick={confirm}>
            {single ? '确认更换' : '使用所选照片'}
          </Button>
        </div>
      </div>}>
      <div className="news-picker" ref={pickerRef}>
        <div className="news-picker-toolbar" data-with-materials={materials.length > 0 || undefined}>
          <SegmentedControl label="照片来源" value={source} options={sources}
            onChange={value => {
              if (value === 'station') {
                const next = getTransferAll().filter(photo => parseRecordId(photo.id) && getMediaKind(photo) !== 'video');
                if (station && next.length === stationPhotos.length && next.every((photo, i) => photo === stationPhotos[i])) return;
                setStationPhotos(next);
              } else if (station && unavailableIds.length) {
                // Only explicitly reselected station rows can lift a previous revocation.
                restorePhotos(selected.filter(photo => unavailableIds.includes(photo.id)));
              }
              if (confirming) resetConfirmation();
              setSource(value);
              openAlbum(null);
            }} />
          {browsingAlbums ? <Input aria-label="搜索活动相册" placeholder="搜索相册" value={keyword} onChange={setKeyword} /> : null}
        </div>
        {album && <div className="news-picker-path">
          <Button icon={<IconChevronLeft />} size="small" theme="borderless" aria-label={single ? '返回相册列表' : undefined}
            onClick={() => openAlbum(null)}>相册</Button>
          <strong>{albumLabel(album)}</strong>
          {!single && <Button size="small" theme="borderless" disabled={busy || !visibleRows.length} onClick={selectVisible}>选择本页</Button>}
        </div>}
        {showFilter && <div className="news-picker-timeline">
          <label>{station ? '来源相册' : '时间线环节'} <select value={filtering ? section : 'all'}
            onChange={event => { setFilling(false); setSection(event.target.value); }}>
            <option value="all">{station ? '全部来源' : '全部环节'}</option>
            {[...sections].map(([key, name]) => <option key={key} value={key}>{name}</option>)}
            {!station && <option value="unassigned">未归类</option>}
          </select></label>
          {station && !single && filtering && <Button size="small" theme="borderless"
            disabled={busy || confirming || !!pages.error || full || (!hasMore && !additions.length)}
            onClick={selectVisible}>选择本相册</Button>}
          {hasMore && (station || (filtering && filteredSection === undefined)) &&
            <span>{station && filtering && !single ? '选择时会继续核对后续照片' : '仅筛选已加载的照片'}</span>}
        </div>}
        {station && pagination}
        <div className={`news-picker-grid${browsingAlbums ? '' : ' is-photos'}`} aria-busy={busy}>
          {visibleRows.map(row => browsingAlbums ? <AlbumTile key={row.id} album={row} onOpen={openAlbum} />
            : <button type="button" className="news-picker-photo" key={row.id}
            aria-label={`选择照片 ${row.id}`} aria-description={row.description || row.title || row.originalFilename || undefined}
            aria-pressed={selectedOrder.has(row.id)} onClick={() => choose(row)}>
            <PickerThumbnail photo={row} alt={row.description || '活动照片'} />
            <span className="news-picker-check" aria-hidden="true">{selectedOrder.get(row.id) ?? ''}</span>
          </button>)}
        </div>
        {!station && !busy && !pages.error && filtering && !visibleRows.length && <p className="news-picker-message">
          {hasMore ? '已加载的照片中暂无此环节，可继续加载。' : '此环节暂无照片。'}
        </p>}
        {station && !busy && !pages.error && hasMore && !rows.length &&
          <p className="news-picker-message">已核对的照片在当前小组不可用，可继续加载。</p>}
        {!station && pagination}
      </div>
    </Modal>
    {preview && <Modal visible width={760} className="news-picker-original" title="查看原图"
      lockBackground onCancel={() => setPreview(null)} footer={null}>
      <PhotoImage src={resolveAssetUrl(preview.fullUrl || preview.url)} alt={preview.description || preview.title || '活动照片'}
        decoding="async" unavailable={<p role="status">原图暂不可用</p>} />
    </Modal>}
  </>;
}
