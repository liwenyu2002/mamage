import { hasDragType, PHOTO_DRAG_TYPE, readDraggedPhotos, STATION_PHOTO_DRAG_TYPE, writeDraggedPhotos } from './utils/photoDrag';
import React from 'react';
import useMaxWidth from './useMaxWidth';
import ReactDOM from 'react-dom';
import { Archive, ArrowDownToLine, ClipboardCopy, FolderInput, List, Share2, Trash2, X } from 'lucide-react';
import { getMediaThumbnail, getPhotoId } from './utils/photoMedia';
import './TransferStation.css';
import { Button, Toast, Tooltip, Modal } from './ui';
import { getAll, addMany, clear, getMediaKind, subscribe, removeById, canDragStationPhotos } from './services/transferStore';
import { normalizeNewsPhoto } from './utils/newsPhotoSelection';
import { resolveAssetUrl } from './services/request';
import { copyContent, copyText } from './utils/clipboard';
import { escapeHtml } from './utils/escapeHtml';
import { formatBytes } from './utils/formatBytes';
import { cancelDirectZipJob, getDirectZipJob, listActiveDirectZipJobs, triggerDirectDownload } from './services/directStorage';
import { getBatchVideoDownload } from './services/batchVideoDownload';
import { getToken } from './services/authService';
import useShareLink from './useShareLink';
import { createPublicShare } from './services/workspaceService';
import { prepareAlbumPhotoSelection } from './services/photoAlbumTransferService';

async function storeItems(items) {
  const result = await addMany(items);
  if (!result) return;
  const { added, duplicates, full, invalid, memoryOnly } = result;
  const parts = [];
  if (added) parts.push(`已存入 ${added} 项`);
  if (duplicates) parts.push(`${duplicates} 项已在中转站`);
  if (full) parts.push(`空间已满，${full} 项未存入`);
  if (invalid) parts.push(`${invalid} 项缺少素材信息`);
  if (memoryOnly) parts.push('浏览器未能保存，刷新后会丢失此次新增素材');
  const message = parts.join('，');
  if (full || invalid || memoryOnly) Toast.warning(message);
  else if (added) Toast.success(message);
  else if (duplicates) Toast.info(message);
}

function countMediaItems(items) {
  return (items || []).reduce((summary, item) => {
    if (getMediaKind(item) === 'video') summary.videos += 1;else
    summary.photos += 1;
    return summary;
  }, { photos: 0, videos: 0 });
}

function formatMediaSummary(summary) {
  const parts = [];
  if (summary && summary.photos) parts.push(`${summary.photos} 张照片`);
  if (summary && summary.videos) parts.push(`${summary.videos} 个视频`);
  return parts.join(' · ') || '0 项媒体';
}

function getMediaLabel(item) {
  return getMediaKind(item) === 'video' ? '视频' : '照片';
}

function readStationMedia() {
  const items = getAll();
  if (!items.length) {
    Toast.warning('中转站为空');
    return null;
  }
  const ids = items.map(getPhotoId);
  const missing = ids.filter(id => !id).length;
  if (missing) {
    Toast.warning(`中转站有 ${missing} 项缺少图库编号，请移出这些素材或从相册重新存入`);
    return null;
  }
  return { items, ids: [...new Set(ids)] };
}

export default function TransferStation({ stationSelectionRef, onInternalShare, onCopyAlbumPhotos, hideLauncher = false, enableDraftPhotoDrag = false, allowPermanentPublicShare = false }) {
  const [items, setItems] = React.useState(getAll);
  const count = items.length;
  const [batchSelection, setBatchSelection] = React.useState(null);
  const eligible = React.useMemo(() => prepareAlbumPhotoSelection(items), [items]);
  const batchIds = React.useMemo(() => {
    if (!batchSelection) return eligible.photoIds.slice(0, 100);
    return eligible.photoIds.filter(id => batchSelection.has(id));
  }, [eligible, batchSelection]);
  const chosenIds = React.useMemo(() => new Set(batchIds), [batchIds]);
  const eligibleIds = React.useMemo(() => new Set(eligible.photoIds), [eligible]);
  const toggleCopyItem = id => {
    const next = new Set(batchIds);
    if (next.has(id)) next.delete(id);
    else if (next.size < 100) next.add(id);
    setBatchSelection(next);
  };
  const [open, setOpen] = React.useState(false);
  const [view, setView] = React.useState('actions');
  const triggerRef = React.useRef(null);
  const panelRef = React.useRef(null);
  const panelId = React.useId();
  // 防重复触发：正在执行的动作 key（'pack'/'copy'/'share'）
  const [busyKey, setBusyKey] = React.useState('');
  const busyKeyRef = React.useRef('');
  const setBusy = (k) => {busyKeyRef.current = k;setBusyKey(k);};
  const { copyShareLink, shareLinkDialog } = useShareLink();
  const [resumedDirectZipJobs, setResumedDirectZipJobs] = React.useState([]);
  const [dragOver, setDragOver] = React.useState(false);
  const [isDraggingPhoto, setIsDraggingPhoto] = React.useState(false);
  const isMobile = useMaxWidth(900);
  const supportsDraftDrag = enableDraftPhotoDrag && !isMobile && canDragStationPhotos();
  const canDragDraftPhotos = supportsDraftDrag && items.some(photo => getMediaKind(photo) === 'image' && normalizeNewsPhoto(photo));
  const [vvInset, setVvInset] = React.useState({ right: 0, bottom: 0 });
  const shareExpiryOptions = React.useMemo(() => [
  { label: '1分钟', s: 60 },
  { label: '1小时', s: 3600 },
  { label: '6小时', s: 3600 * 6 },
  { label: '12小时', s: 3600 * 12 },
  { label: '1天', s: 86400 },
  { label: '7天', s: 86400 * 7 },
  { label: '1个月', s: 86400 * 30 },
  allowPermanentPublicShare ? { label: '永久', s: null } : { label: '1年', s: 86400 * 365 }],
  [allowPermanentPublicShare]);

  React.useEffect(() => subscribe(setItems), []);


  React.useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    let frame = 0;
    const applyInset = () => {
      frame = 0;
      try {
        const vv = window.visualViewport;
        if (!vv) {
          setVvInset({ right: 0, bottom: 0 });
          return;
        }
        const rightGap = Math.max(0, Math.round(window.innerWidth - (vv.offsetLeft + vv.width)));
        const bottomGap = Math.max(0, Math.round(window.innerHeight - (vv.offsetTop + vv.height)));
        setVvInset({ right: rightGap, bottom: bottomGap });
      } catch (e) {
        setVvInset({ right: 0, bottom: 0 });
      }
    };
    const scheduleInset = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(applyInset);
    };

    applyInset();
    window.addEventListener('resize', scheduleInset);
    window.addEventListener('orientationchange', scheduleInset);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', scheduleInset);
      window.visualViewport.addEventListener('scroll', scheduleInset);
    }
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', scheduleInset);
      window.removeEventListener('orientationchange', scheduleInset);
      if (window.visualViewport) {
        window.visualViewport.removeEventListener('resize', scheduleInset);
        window.visualViewport.removeEventListener('scroll', scheduleInset);
      }
    };
  }, []);

  const hideMenu = React.useCallback(() => {
    setOpen(false);
    setView('actions');
  }, []);

  const changeView = next => {
    setView(next);
    // The old button leaves the DOM when switching panels. Keep keyboard navigation inside the new one.
    requestAnimationFrame(() => panelRef.current?.focus({ preventScroll: true }));
  };

  const handleStore = React.useCallback(() => {
    const readSelection = stationSelectionRef?.current;
    if (!readSelection) return Toast.warning('先到相册里勾选要存入的照片或视频');
    const list = readSelection();
    if (!list.length) return Toast.info('当前没有选中任何媒体');
    storeItems(list);
  }, [stationSelectionRef]);

  const handleClear = React.useCallback(() => {
    const ids = getAll().map(item => item.id || item.url);
    const count = ids.length;
    if (!count) {
      Toast.info('中转站已是空的');
      return;
    }
    Modal.confirm({
      title: '清空中转站？',
      content: `将移除暂存的 ${count} 项媒体（不会删除相册里的原文件）。`,
      okText: '清空',
      cancelText: '取消',
      onOk: async () => {
        const saved = await clear(ids);
        if (saved === null) return;
        if (saved) Toast.info(getAll().length ? '已移除确认时的素材，保留了新加入的素材' : '已清空中转站');
        else Toast.warning('已在本页清空，浏览器未能保存，刷新后素材可能再次出现');
      }
    });
  }, []);

  const refreshResumedDirectZipJobs = React.useCallback(async () => {
    try {
      const jobs = await listActiveDirectZipJobs();
      setResumedDirectZipJobs(jobs || []);
      return jobs || [];
    } catch (err) {
      console.warn('load active direct ZIP jobs failed', err);
      return [];
    }
  }, []);

  React.useEffect(() => {
    if (typeof window === 'undefined' || window.location.protocol !== 'http:') return undefined;
    let disposed = false;
    let timer = null;
    const poll = async () => {
      const jobs = await refreshResumedDirectZipJobs();
      if (disposed) return;
      if (jobs.some((job) => job && ['queued', 'packing'].includes(job.status))) {
        timer = window.setTimeout(poll, 1200);
      }
    };
    poll();
    return () => {
      disposed = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [refreshResumedDirectZipJobs]);

  const handleResumeDirectZipDownload = React.useCallback(async (jobId) => {
    try {
      const job = await getDirectZipJob(jobId);
      if (!job || !job.downloadUrl) throw new Error('DIRECT_ZIP_DOWNLOAD_URL_MISSING');
      triggerDirectDownload(job.downloadUrl);
      setResumedDirectZipJobs((jobs) => (jobs || []).filter((entry) => entry && entry.id !== jobId));
      Toast.success('压缩包已交给浏览器下载');
    } catch (err) {
      console.error('resume direct ZIP download failed', err);
      Toast.error('压缩包暂不可下载，请稍后重试');
    }
  }, []);

  const handleResumeDirectZipCancel = React.useCallback(async (jobId) => {
    try {
      const result = await cancelDirectZipJob(jobId);
      if (!result || !result.cancelled) throw new Error('DIRECT_ZIP_CANCEL_FAILED');
      setResumedDirectZipJobs((jobs) => (jobs || []).filter((entry) => entry && entry.id !== jobId));
      Toast.info('已中断压缩任务并清理临时文件');
    } catch (err) {
      console.error('cancel resumed direct ZIP failed', err);
      Toast.error('中断任务失败，请稍后重试');
    }
  }, []);

  const handlePackDownload = React.useCallback(() => {
    if (busyKeyRef.current) return;
    const selection = readStationMedia();
    if (!selection) return;
    const batchVideoDownload = getBatchVideoDownload();
    if (batchVideoDownload.isRunning()) return Toast.info('已有下载任务，请先查看下载进度');
    const videosOnly = selection.items.every((item) => getMediaKind(item) === 'video');
    void batchVideoDownload.start(selection.ids, { mediaKind: videosOnly ? 'video' : 'mixed', forceZip: !videosOnly });
  }, []);

  const createShareWithExpiry = React.useCallback(async (expiresInSeconds) => {
    if (busyKeyRef.current) return;
    const selection = readStationMedia();
    if (!selection) return;

    setBusy('share');
    try {
      if (!getToken()) {
        Toast.warning('创建分享需要先登录');
        return;
      }

      const body = {
        shareType: 'collection',
        photoIds: selection.ids,
        expiresInSeconds: typeof expiresInSeconds === 'number' ? expiresInSeconds : null
      };
      const share = await createPublicShare(body);
      await copyShareLink(share, '分享链接已复制到剪贴板');
    } catch (e) {
      console.error('create share failed', e);
      Toast.error(`创建分享失败: ${e?.message || '请求错误'}`);
    } finally {
      setBusy('');
    }
  }, [copyShareLink]);

  const startInternalShare = () => {
    if (typeof onInternalShare !== 'function') return;
    const selection = readStationMedia();
    if (!selection) return;
    hideMenu();
    onInternalShare(selection.ids);
  };

  const startAlbumCopy = () => {
    const selection = { photoIds: batchIds, ignoredCount: eligible.ignoredCount };
    if (!selection.photoIds.length) return Toast.warning('中转站内没有已入库的照片');
    hideMenu();
    onCopyAlbumPhotos(selection);
  };

  const handleCopyRichHtml = React.useCallback(async () => {
    if (busyKeyRef.current) return;
    const list = getAll();
    if (!list.length) return Toast.warning('中转站为空');
    const rich = [], links = [];
    for (const item of list) {
      const src = resolveAssetUrl(item.url || item.original || item.fullUrl || item.src || item.thumbSrc);
      if (!src) continue;
      let url;
      try { url = new URL(src, window.location.href); } catch { continue; }
      if (!['https:', 'http:'].includes(url.protocol)) continue;
      const href = escapeHtml(url.href);
      rich.push(getMediaKind(item) === 'video'
        ? `<a href="${href}">${escapeHtml(item.description || item.title || '视频')}</a>`
        : `<img src="${href}" alt="${escapeHtml(item.description || '')}" />`);
      links.push(url.href);
    }
    if (!links.length) return Toast.warning('中转站内没有可用链接');
    setBusy('copy');
    const plainText = links.join('\n');
    try {
      await copyContent({ html: rich.join('\n'), plainText });
      Toast.success(`已复制 ${links.length} 项素材`);
    } catch {
      try {
        await copyText(plainText);
        Toast.success('已复制素材链接');
      } catch { Toast.error('复制失败，请检查浏览器的剪贴板权限后重试'); }
    } finally { setBusy(''); }
  }, []);

  const handleRemove = React.useCallback(async (photo) => {
    const key = photo.id || photo.url;
    if (!key) return;
    const saved = await removeById(key);
    if (saved === null) return;
    if (saved) Toast.success('已移出中转站');
    else Toast.warning('已在本页移出，浏览器未能保存，刷新后素材可能再次出现');
  }, []);

  const internalDragRef = React.useRef(false);
  const handleDragOver = React.useCallback((e) => {
    if (hasDragType(e.dataTransfer, STATION_PHOTO_DRAG_TYPE) || internalDragRef.current) return;
    if (!hasDragType(e.dataTransfer, PHOTO_DRAG_TYPE) && !hasDragType(e.dataTransfer, 'application/json')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setDragOver(true);
    setIsDraggingPhoto(true);
    setOpen(true);
  }, []);

  const handleDragLeave = React.useCallback((e) => {
    try {
      const rt = e.relatedTarget;
      if (!rt || !e.currentTarget.contains(rt)) {
        setDragOver(false);
      }
    } catch (e2) {
      setDragOver(false);
    }
  }, []);

  // 条目拖出（如拖到"合影救场"候选区）：payload 与相册拖入一致；
  // 拖出过程中自己也是 drop 目标，标记内部拖动避免"拖回自己"触发重复入站提示
  const handleStationDragStart = (e) => {
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setData(STATION_PHOTO_DRAG_TYPE, 'all');
    hideMenu();
  };
  const handleItemDragStart = React.useCallback((e, p) => {
    internalDragRef.current = true;
    try {
      writeDraggedPhotos(e.dataTransfer, [p]);
      if (supportsDraftDrag && getMediaKind(p) === 'image' && normalizeNewsPhoto(p)) {
        e.dataTransfer.setData(STATION_PHOTO_DRAG_TYPE, String(p.id));
      }
    } catch (err) {}
  }, [supportsDraftDrag]);
  const handleItemDragEnd = React.useCallback(() => {internalDragRef.current = false;}, []);

  const handleDrop = React.useCallback((e) => {
    if (hasDragType(e.dataTransfer, STATION_PHOTO_DRAG_TYPE)) return;
    e.preventDefault();
    setDragOver(false);
    setIsDraggingPhoto(false);
    if (internalDragRef.current) {internalDragRef.current = false;return;}

    const items = readDraggedPhotos(e.dataTransfer);
    if (!items.length) {
      Toast.warning('未识别到可存入中转站的照片');
      return;
    }

    storeItems(items);
  }, []);

  React.useEffect(() => {
    const onDragStartEvt = () => {
      setIsDraggingPhoto(true);
      setOpen(true);
    };
    const onDragEndEvt = () => {
      setIsDraggingPhoto(false);
      setDragOver(false);
    };

    window.addEventListener('mamage-photo-drag-start', onDragStartEvt);
    window.addEventListener('mamage-photo-drag-end', onDragEndEvt);
    window.addEventListener('drop', onDragEndEvt);
    window.addEventListener('dragend', onDragEndEvt);

    return () => {
      window.removeEventListener('mamage-photo-drag-start', onDragStartEvt);
      window.removeEventListener('mamage-photo-drag-end', onDragEndEvt);
      window.removeEventListener('drop', onDragEndEvt);
      window.removeEventListener('dragend', onDragEndEvt);
    };
  }, []);

  React.useEffect(() => {
    if (!open) return undefined;
    const onDocClick = event => {
      if (!event.composedPath().some(node => node.dataset?.transferStationRoot)) hideMenu();
    };
    const onKeyDown = event => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || !event.composedPath().some(node => node.dataset?.transferStationRoot)) return;
      event.preventDefault();
      if (view !== 'actions') changeView('actions');
      else {
        hideMenu();
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, view, hideMenu]);

  const stationMediaSummary = formatMediaSummary(countMediaItems(items));

  const resumedTaskJobs = resumedDirectZipJobs;
  const resumedTaskTray = resumedTaskJobs.length ?
  <div
    className="transfer-task-tray"
    style={{
      position: 'fixed', zIndex: 2690,
      ...(isMobile ?
      { left: 12, right: 12, bottom: 174 + vvInset.bottom } :
      { right: 144, bottom: 18, width: 258 }),
      display: 'flex', flexDirection: 'column', gap: 8,
      padding: 10, borderRadius: 12,
      background: 'var(--liquid-glass-material-readable, rgba(255,255,255,0.94))',
      border: 'var(--liquid-glass-stroke-width) solid var(--liquid-glass-border)',
      boxShadow: 'var(--liquid-glass-shadow-tight), var(--liquid-glass-edge)',
      backdropFilter: 'var(--liquid-glass-backdrop)',
      WebkitBackdropFilter: 'var(--liquid-glass-backdrop)',
      maxHeight: 'min(42vh, 330px)', overflowY: 'auto'
    }}>
    
      <style>{'@keyframes mm-pack-indet{0%{left:-40%}100%{left:100%}}'}</style>
      <div style={{ fontSize: 12, color: 'var(--app-text, #0f172a)', fontWeight: 800, padding: '0 2px' }}>正在处理的下载</div>
      {resumedTaskJobs.map((job) => {
      const total = Math.max(0, Number(job.totalBytes) || 0);
      const loaded = Math.max(0, Number(job.processedBytes) || 0);
      const queued = job.status === 'queued';
      const ready = job.status === 'ready';
      const label = ready ?
      '压缩包已就绪' :
      queued ?
      Number(job.queueAhead) > 0 ? `正在排队，前方 ${job.queueAhead} 个任务` : '等待开始准备' :
      '正在准备压缩包';
      return (
        <div key={job.id} className="transfer-task-card" style={{ padding: '8px', borderRadius: 9, background: 'var(--app-raised, rgba(255,255,255,0.58))', border: '1px solid var(--app-line, rgba(15,23,42,0.08))' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <div style={{ flex: 1, minWidth: 0, color: 'var(--app-text, #0f172a)', fontSize: 11.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {label}{job.fileCount ? ` · ${job.fileCount} 项` : ''}
              </div>
              {ready ?
            <button type="button" onClick={() => handleResumeDirectZipDownload(job.id)} style={{ border: 0, borderRadius: 7, padding: '4px 7px', background: '#111827', color: '#fff', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>下载</button> :

            <button className="transfer-action--danger" type="button" onClick={() => handleResumeDirectZipCancel(job.id)} style={{ border: '1px solid var(--app-line, rgba(185,28,28,0.2))', borderRadius: 7, padding: '3px 6px', background: 'var(--app-danger-fill, #fff5f5)', color: 'var(--app-danger, #b91c1c)', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>中断</button>
            }
            </div>
            {!ready && !queued ?
          <>
                <div className="transfer-progress-track" style={{ position: 'relative', height: 5, borderRadius: 999, overflow: 'hidden', background: 'var(--app-hover, #e5e7eb)', marginTop: 7 }}>
                  <div className="transfer-progress-fill" style={{ position: 'absolute', inset: '0 auto 0 0', width: total > 0 ? `${Math.min(100, loaded / total * 100)}%` : '36%', borderRadius: 999, background: 'var(--app-text, #111827)', animation: total > 0 ? undefined : 'mm-pack-indet 1.1s ease-in-out infinite' }} />
                </div>
                <div style={{ color: 'var(--app-muted, #64748b)', fontSize: 10.5, marginTop: 5, fontVariantNumeric: 'tabular-nums' }}>已处理 {formatBytes(loaded)}{total > 0 ? ` / ${formatBytes(total)}` : ''}</div>
              </> :
          null}
          </div>);

    })}
    </div> :
  null;

  const previewPanelNode = open && view === 'preview' && <div className="transfer-preview-panel">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0 6px' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <div style={{ fontSize: 13, color: 'var(--app-text, #0f172a)', fontWeight: 700 }}>已存入 ({count})</div>
          <div style={{ fontSize: 11, color: 'var(--app-muted, #64748b)' }}>{stationMediaSummary}</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {onInternalShare && <button type="button" onClick={startInternalShare}
        style={{ border: 0, background: 'transparent', color: 'var(--app-text, #111)', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>
            内部分享
          </button>}
          <button type="button" style={{ border: 0, background: 'transparent', color: 'var(--app-text, #26333b)', fontSize: 12, cursor: 'pointer' }}
        onClick={() => changeView('actions')}>返回</button>
        </div>
      </div>

      {onCopyAlbumPhotos && eligible.photoIds.length > 0 && <>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span>本次已选 {batchIds.length} 张</span>
          {eligible.photoIds.length > 100 && <select aria-label="选择复制批次" value="" onChange={event => {
            const start = Number(event.target.value);
            setBatchSelection(new Set(eligible.photoIds.slice(start, start + 100)));
          }}>
            <option value="" disabled>按批选择</option>
            {eligible.photoIds.filter((_, i) => i % 100 === 0).map((id, i) =>
              <option key={id} value={i * 100}>第 {i * 100 + 1}–{Math.min(eligible.photoIds.length, (i + 1) * 100)} 张</option>)}
          </select>}
          <button type="button" onClick={() => setBatchSelection(batchIds.length ? new Set() : null)}>
            {batchIds.length ? '清空选择' : '选择前 ' + Math.min(100, eligible.photoIds.length) + ' 张'}
          </button>
        </div>
        <Button type="tertiary" size="small" disabled={!batchIds.length} onClick={startAlbumCopy}
          icon={<FolderInput size={15} />}>复制到相册</Button>
      </>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {items && items.length ? items.map((p, idx) => {
          const thumbnail = getMediaThumbnail(p);
          const photoId = getPhotoId(p);
          return <div
        key={p.id || p.url}
        className="transfer-media-item"
        draggable
        onDragStart={(e) => handleItemDragStart(e, p)}
        onDragEnd={handleItemDragEnd}
        title="拖出这项素材"
        style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 8px', borderRadius: 12, background: 'var(--app-surface, rgba(255,255,255,0.55))', border: '1px solid var(--app-line, rgba(255,255,255,0.66))', cursor: 'grab' }}>
        
            {onCopyAlbumPhotos && eligibleIds.has(photoId) && <input type="checkbox"
              aria-label={`选择第 ${idx + 1} 项用于复制`} checked={chosenIds.has(photoId)}
              disabled={!chosenIds.has(photoId) && batchIds.length >= 100}
              onChange={() => toggleCopyItem(photoId)} />}
            <div className="transfer-thumb" style={{ width: 72, height: 72, overflow: 'hidden', borderRadius: 8, flex: '0 0 72px', background: 'var(--app-raised, #f1f5f9)', position: 'relative' }}>
              {thumbnail && <img src={thumbnail} alt="" loading="lazy" decoding="async" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />}
              <span style={{ position: 'absolute', right: 4, bottom: 4, padding: '2px 5px', borderRadius: 6, background: 'rgba(15,23,42,0.78)', color: '#fff', fontSize: 10, fontWeight: 700 }}>
                {getMediaLabel(p)}
              </span>
            </div>
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
              <div style={{ fontSize: 12, color: 'var(--app-text, #1e293b)' }}>
                {p.projectTitle ?
            <>
                    来自
                    <span style={{ fontWeight: 700, color: 'var(--app-text, #111)', display: 'inline', whiteSpace: 'normal', wordBreak: 'break-word', margin: '0 4px' }}>
                      {p.projectTitle.length > 12 ? p.projectTitle.slice(0, 12) + '...' : p.projectTitle}
                    </span>
                    的{getMediaLabel(p)}
                  </> :
            p.id || p.url || '未命名'}
              </div>
              {!photoId && <small>缺少图库编号</small>}
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="transfer-item-remove" onClick={() => handleRemove(p)}>移出中转站</button>
              </div>
            </div>
          </div>;
      }) :
      <div className="transfer-empty" style={{ padding: '22px 12px', color: 'var(--app-muted, rgba(20,32,50,0.5))', textAlign: 'center', fontSize: 12.5, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
            <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 8h16M6 8l1.2 11a2 2 0 0 0 2 1.8h5.6a2 2 0 0 0 2-1.8L18 8M9 8V6a3 3 0 0 1 6 0v2" />
            </svg>
            <span>中转站还是空的</span>
            <span style={{ fontSize: 11.5 }}>在相册里选择照片或视频后点"存入"即可暂存到这里</span>
          </div>
      }
      </div>
    </div>;


  // Keep download state mounted while removing the media launcher from account administration.
  if (hideLauncher) return <>{shareLinkDialog}{resumedTaskTray}</>;

  const runAction = action => {
    if (isMobile) hideMenu();
    action();
  };
  const actions = [
    { label: '存入', title: '存入当前选择', Icon: FolderInput, run: () => runAction(handleStore) },
    { label: '预览', title: '展开中转预览', Icon: List, run: () => changeView('preview') },
    { label: '打包', title: '打包下载', Icon: ArrowDownToLine, run: () => runAction(handlePackDownload) },
    { label: '分享', title: '分享中转站', Icon: Share2, run: () => changeView('expiry'), busy: busyKey === 'share' },
    { label: '复制', title: '复制为富文本 (HTML)', Icon: ClipboardCopy, run: () => runAction(handleCopyRichHtml), busy: busyKey === 'copy' },
    { label: '清空', title: '清空中转站', Icon: Trash2, run: () => runAction(handleClear), danger: true },
  ];

  const trigger = <button type="button" ref={triggerRef} className="station-trigger" title="中转站"
    aria-label={isMobile ? '中转站菜单' : '中转站'} aria-controls={open ? panelId : undefined} aria-expanded={open}
    onClick={() => open ? hideMenu() : setOpen(true)}
    draggable={canDragDraftPhotos} onDragStart={canDragDraftPhotos ? handleStationDragStart : undefined}>
    {open && isMobile ? <X aria-hidden="true" /> : <Archive aria-hidden="true" />}
    {!isMobile && <span>中转站</span>}
    <span className="station-count">{count}</span>
  </button>;

  const station = <>
    {resumedTaskTray}{shareLinkDialog}
    {open && isMobile && <div className="station-shade" onClick={hideMenu} />}
    <div className={`station-launcher ${isMobile ? 'is-mobile' : 'is-desktop'}${dragOver ? ' is-drag-over' : ''}${isDraggingPhoto ? ' is-dragging' : ''}`}
      data-transfer-station-root="1" style={isMobile ? { '--station-bottom': (94 + vvInset.bottom) + 'px', right: 12 + vvInset.right } : undefined}
      onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
      {!isMobile && <a className="station-feedback" href="https://aqzp8yijm6s.feishu.cn/share/base/form/shrcnwu5HlSiXlpt6JiqumTVKec"
        target="_blank" rel="noopener noreferrer">反馈问题</a>}
      {isMobile ? trigger : <Tooltip content="选中素材后存入，或直接拖到中转站" position="left">{trigger}</Tooltip>}
      {open && <section ref={panelRef} id={panelId} className="station-panel" tabIndex={-1} aria-label="中转站操作">
        {view === 'preview' ? previewPanelNode : <>
          <div className="station-panel-heading"><strong>{view === 'expiry' ? '分享有效期' : '中转站'}</strong>
            {view === 'expiry' ? <button type="button" onClick={() => changeView('actions')}>返回</button> : <span>{stationMediaSummary}</span>}
          </div>
          {view === 'expiry' ? <div className="station-expiry-grid">{shareExpiryOptions.map(option =>
            <button type="button" key={option.label} title={'分享有效期：' + option.label} className="transfer-expiry-option"
              onClick={() => { hideMenu(); void createShareWithExpiry(option.s); }}>{option.label}</button>)}</div>
            : <div className="station-action-grid">{actions.map(({ label, title, Icon, run, busy, danger }) =>
              <button type="button" title={title} key={label} disabled={busy} className={danger ? 'is-danger' : undefined} onClick={run}>
                <Icon aria-hidden="true" />{label}
              </button>)}</div>}
        </>}
      </section>}
    </div>
  </>;
  return isMobile ? ReactDOM.createPortal(station, document.body) : station;
}
