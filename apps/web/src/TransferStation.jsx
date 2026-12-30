import { ALBUM_TRANSFER_LIMIT, albumTransferBatch } from '../../server/lib/editor_shared/albumTransferBatch.mjs';
import useDeferredComponent from './ui/useDeferredComponent';
import MobileTransferActions from './MobileTransferActions';
import { GlassButton } from './components/liquid-glass/glass-button';
import {
  GlassDropdownMenu, GlassDropdownMenuContent, GlassDropdownMenuItem, GlassDropdownMenuSeparator, GlassDropdownMenuTrigger,
} from './components/liquid-glass/glass-dropdown-menu';
import { hasDragType, PHOTO_DRAG_TYPE, readDraggedPhotos, STATION_PHOTO_DRAG_TYPE, writeDraggedPhotos, writeStationPhotoDrag } from './utils/photoDrag';
import React from 'react';
import useMaxWidth from './useMaxWidth';
import useTransferDockPosition from './useTransferDockPosition';
import { useMediaStudioStationSlot } from './mediaStudioStationSlot';
import storeTransferItems from './storeTransferItems';
import ReactDOM from 'react-dom';
import { Archive, ArrowDownToLine, ArrowLeft, ClipboardCopy, Copy, Eye, FolderInput, GripVertical, List, Share2, Trash2, X } from 'lucide-react';
import { getPhotoId, countMediaItems, formatMediaSummary } from './utils/photoMedia';
import './TransferStation.css';
import { Toast, Modal } from './ui';
import { getAll, clear, getMediaKind, subscribe, removeById, canDragStationPhotos, getStationScopeKey } from './services/transferStore';
import { normalizeNewsPhoto } from './utils/newsPhotoSelection';
import { resolveAssetUrl } from './services/request';
import { copyContent, copyText } from './utils/clipboard';
import { escapeHtml } from './utils/escapeHtml';
import { formatBytes } from './utils/formatBytes';
import { cancelDirectZipJob, getDirectZipJob, listActiveDirectZipJobs, triggerDirectDownload } from './services/directStorage';
import { getBatchVideoDownload } from './services/batchVideoDownload';
import { getToken, subscribeSessionChange, tabWorkspaceHeaders } from './services/sessionToken';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import useShareLink from './useShareLink';
import { createPublicShare } from './services/workspaceService';
import { prepareAlbumPhotoSelection } from './services/photoAlbumTransferService';
import AlbumPhotoTransferReceipt from './AlbumPhotoTransferReceipt';

const ZIP_POLL_MS = 1200;
const MAX_ZIP_RETRY_MS = 9600;
const isPendingZip = job => job.status === 'queued' || job.status === 'packing';

const loadPreview = () => import(/* webpackChunkName: "station-preview" */ './TransferStationPreview');

// Keep the launcher, drag target and running downloads available without the
// filename filter, batch selection and legacy recovery UI on every page.
function TransferStationPreview(props) {
  const { Component, failed, retry } = useDeferredComponent(loadPreview);
  if (Component) return <Component {...props} />;
  return <div className="station-panel-heading">
    <strong role="status">{failed ? '中转预览加载失败' : '正在加载中转预览'}</strong>
    {failed && <button type="button" onClick={retry}>重试</button>}
    <button type="button" onClick={props.onBack}>返回</button>
  </div>;
}

function useResumedDirectZipJobs(scope) {
  const [result, setResult] = React.useState(null);
  const currentJobs = React.useRef([]);
  const dismissed = React.useRef(new Set());
  const publish = React.useCallback(list => {
    currentJobs.current = list.filter(job => job?.id && !dismissed.current.has(job.id));
    setResult({ scope, jobs: currentJobs.current });
  }, [scope]);
  const dismiss = React.useCallback(id => {
    dismissed.current.add(id);
    publish(currentJobs.current);
  }, [publish]);

  React.useEffect(() => {
    if (typeof window === 'undefined' || window.location.protocol !== 'http:' || !scope.token) return undefined;
    currentJobs.current = [];
    dismissed.current.clear();
    const controller = new AbortController();
    const { signal } = controller;
    const hasPending = () => currentJobs.current.some(isPendingZip);
    let timer, inFlight = false, discovered = false, delay = ZIP_POLL_MS;
    const poll = async () => {
      if (signal.aborted || !scope.isCurrent() || document.hidden || inFlight || (discovered && !hasPending())) return;
      inFlight = true;
      let retryDiscovery = false;
      try {
        const list = await listActiveDirectZipJobs({ signal, headers: scope.headers });
        if (signal.aborted || !scope.isCurrent()) return;
        publish(list);
        discovered = true;
        delay = ZIP_POLL_MS;
      } catch (error) {
        // The first failed list has no pending jobs yet. Avoid polling unsupported endpoints.
        retryDiscovery = !discovered && (!error?.status || [408, 429, 500, 502, 503, 504].includes(error.status));
        delay = Math.min(delay * 2, MAX_ZIP_RETRY_MS);
      } finally {
        inFlight = false;
        if (!signal.aborted && scope.isCurrent() && !document.hidden && (retryDiscovery || hasPending())) {
          timer = window.setTimeout(poll, delay);
        }
      }
    };
    const resumePolling = () => {
      window.clearTimeout(timer);
      if (!document.hidden) void poll();
    };
    document.addEventListener('visibilitychange', resumePolling);
    window.addEventListener('online', resumePolling);
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', resumePolling);
      window.removeEventListener('online', resumePolling);
    };
  }, [publish, scope]);

  return { jobs: result?.scope === scope ? result.jobs : [], dismiss };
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

export default function TransferStation(props) {
  const scopeKey = React.useSyncExternalStore(subscribe, getStationScopeKey, () => null);
  const token = React.useSyncExternalStore(subscribeSessionChange, getToken, () => null);
  return <ScopedTransferStation key={JSON.stringify([scopeKey, props.workspaceId])}
    {...props} scopeKey={scopeKey} token={token} />;
}

function ScopedTransferStation({ workspaceId, scopeKey, token, stationSelectionRef, onInternalShare, onCopyAlbumPhotos,
  albumCopyPending, albumCopyReceipt, onDismissAlbumCopyReceipt,
  hideLauncher = false, compactStudio = false, enableDraftPhotoDrag = false, allowPermanentPublicShare = false }) {
  const scope = React.useMemo(() => {
    const headers = workspaceId === undefined
      ? tabWorkspaceHeaders(token) || workspaceHeaders(null) : workspaceHeaders(workspaceId);
    return {
      token, headers, active: false,
      isCurrent() {
        const unit = tabWorkspaceHeaders(token)?.['x-mamage-unit-id'];
        return this.active && Boolean(scopeKey) && getStationScopeKey() === scopeKey && getToken() === token
          && (unit === undefined || unit === headers['x-mamage-unit-id']);
      },
    };
  }, [scopeKey, token, workspaceId]);
  React.useLayoutEffect(() => {
    scope.active = true;
    return () => { scope.active = false; };
  }, [scope]);
  const [items, setItems] = React.useState(getAll);
  const count = items.length;
  const [batchSelection, setBatchSelection] = React.useState(null);
  const eligible = React.useMemo(() => prepareAlbumPhotoSelection(items), [items]);
  const batchIds = React.useMemo(() => {
    if (!batchSelection) return albumTransferBatch(eligible.photoIds);
    return eligible.photoIds.filter(id => batchSelection.has(id));
  }, [eligible, batchSelection]);
  const chosenIds = React.useMemo(() => new Set(batchIds), [batchIds]);
  const eligibleIds = React.useMemo(() => new Set(eligible.photoIds), [eligible]);
  const toggleCopyItem = id => {
    const next = new Set(batchIds);
    if (next.has(id)) next.delete(id);
    else if (next.size < ALBUM_TRANSFER_LIMIT) next.add(id);
    setBatchSelection(next);
  };
  const [open, setOpen] = React.useState(false);
  const [view, setView] = React.useState('actions');
  const triggerRef = React.useRef(null);
  const panelRef = React.useRef(null);
  const menuRef = React.useRef(null);
  const draftDragPointer = React.useRef(false);
  const pendingViewFocus = React.useRef(null);
  const clearConfirmation = React.useRef(false);
  const [panelHeight, setPanelHeight] = React.useState(0);
  const panelId = React.useId();
  const menuLabelId = React.useId();
  const albumCopyId = React.useId();
  // 防重复触发：正在执行的动作 key（'pack'/'copy'/'share'）
  const [busyKey, setBusyKey] = React.useState('');
  const busyKeyRef = React.useRef('');
  const setBusy = (k) => {busyKeyRef.current = k;setBusyKey(k);};
  const { copyShareLink, shareLinkDialog } = useShareLink();
  const { jobs: resumedTaskJobs, dismiss: dismissResumedZip } = useResumedDirectZipJobs(scope);
  const resumeRequests = React.useRef(new Map());
  const [resumingIds, setResumingIds] = React.useState(() => new Set());
  React.useLayoutEffect(() => {
    busyKeyRef.current = '';
    setBusyKey('');
    clearConfirmation.current = false;
    setResumingIds(new Set());
  }, [scope]);
  const [dragOver, setDragOver] = React.useState(false);
  const [isDraggingPhoto, setIsDraggingPhoto] = React.useState(false);
  const isMobile = useMaxWidth(900);
  const studioAnchor = useMediaStudioStationSlot();
  const verticalPanel = isMobile || Boolean(studioAnchor);
  const supportsDraftDrag = enableDraftPhotoDrag && !isMobile && canDragStationPhotos();
  const canDragDraftPhotos = supportsDraftDrag && items.some(photo => getMediaKind(photo) === 'image' && normalizeNewsPhoto(photo));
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

  React.useEffect(() => subscribe(rows => {
    if (scope.isCurrent()) setItems(rows);
  }), [scope]);


  const hideMenu = React.useCallback(() => {
    pendingViewFocus.current = null;
    setOpen(false);
    setView('actions');
  }, []);

  const dock = useTransferDockPosition({ isMobile, onGrab: hideMenu, hidden: hideLauncher, anchor: studioAnchor, open });

  React.useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel || verticalPanel) return undefined;
    const measure = () => setPanelHeight(panel.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [open, view, verticalPanel, hideLauncher]);

  const changeView = React.useCallback(next => {
    if (next === view) return;
    pendingViewFocus.current = next;
    setView(next);
  }, [view]);

  React.useLayoutEffect(() => {
    if (!open || pendingViewFocus.current !== view) return;
    pendingViewFocus.current = null;
    // Move focus to the committed panel so consecutive Escape presses reach it.
    const target = isMobile || view === 'preview' ? panelRef.current
      : menuRef.current?.querySelector('[role="menuitem"]:not([data-disabled])');
    target?.focus({ preventScroll: true });
  }, [open, view, isMobile]);

  const handleStore = React.useCallback(() => {
    const readSelection = stationSelectionRef?.current;
    if (!readSelection) return Toast.warning('先到相册里勾选要存入的照片或视频');
    const list = readSelection();
    if (!list.length) return Toast.info('当前没有选中任何媒体');
    storeTransferItems(list);
  }, [stationSelectionRef]);

  const handleClear = React.useCallback(() => {
    if (!scope.isCurrent() || clearConfirmation.current) return;
    const ids = getAll().map(item => item.id || item.url);
    const count = ids.length;
    if (!count) {
      Toast.info('中转站已是空的');
      return;
    }
    clearConfirmation.current = true;
    const opener = document.activeElement;
    const restoreFocus = () => {
      clearConfirmation.current = false;
      requestAnimationFrame(() => {
        if (!scope.isCurrent()) return;
        const target = opener?.isConnected && !opener.disabled ? opener : panelRef.current || triggerRef.current;
        target?.focus({ preventScroll: true });
      });
    };
    Modal.confirm({
      title: '清空中转站？',
      content: `将移除暂存的 ${count} 项媒体（不会删除相册里的原文件）。`,
      okText: '清空',
      cancelText: '取消',
      onCancel: restoreFocus,
      onOk: async () => {
        try {
          if (!scope.isCurrent()) return;
          const saved = await clear(ids);
          if (saved === null || !scope.isCurrent()) return;
          if (saved) Toast.info(getAll().length ? '已移除确认时的素材，保留了新加入的素材' : '已清空中转站');
          else Toast.warning('已在本页清空，浏览器未能保存，刷新后素材可能再次出现');
        } finally {
          restoreFocus();
        }
      }
    });
  }, [scope]);

  React.useLayoutEffect(() => {
    const requests = resumeRequests.current;
    const abort = () => requests.forEach(controller => controller?.abort());
    window.addEventListener('pagehide', abort);
    return () => {
      abort();
      requests.clear();
      window.removeEventListener('pagehide', abort);
    };
  }, [scope]);

  const handleResumeDirectZipDownload = React.useCallback(async (jobId) => {
    const requests = resumeRequests.current;
    if (!scope.isCurrent() || requests.has(jobId)) return;
    const controller = new AbortController();
    requests.set(jobId, controller);
    setResumingIds(new Set(requests.keys()));
    try {
      const job = await getDirectZipJob(jobId, { signal: controller.signal, headers: scope.headers });
      if (controller.signal.aborted || !scope.isCurrent()) return;
      if (!job || !job.downloadUrl) throw new Error('DIRECT_ZIP_DOWNLOAD_URL_MISSING');
      triggerDirectDownload(job.downloadUrl);
      dismissResumedZip(jobId);
      Toast.success('压缩包已交给浏览器下载');
    } catch (err) {
      if (!controller.signal.aborted && scope.isCurrent()) {
        console.error('resume direct ZIP download failed', err);
        Toast.error('压缩包暂不可下载，请稍后重试');
      }
    } finally {
      if (requests.get(jobId) === controller) {
        requests.delete(jobId);
        setResumingIds(new Set(requests.keys()));
      }
    }
  }, [dismissResumedZip, scope]);

  const handleResumeDirectZipCancel = React.useCallback(async (jobId) => {
    const requests = resumeRequests.current;
    if (!scope.isCurrent() || requests.has(jobId)) return;
    // The cancel POST cannot be aborted. Reserve the job even if a poll marks it ready.
    requests.set(jobId, null);
    setResumingIds(new Set(requests.keys()));
    try {
      const result = await cancelDirectZipJob(jobId, { headers: scope.headers });
      if (!scope.isCurrent()) return;
      if (!result || !result.cancelled) throw new Error('DIRECT_ZIP_CANCEL_FAILED');
      dismissResumedZip(jobId);
      Toast.info('已中断压缩任务并清理临时文件');
    } catch (err) {
      if (!scope.isCurrent()) return;
      console.error('cancel resumed direct ZIP failed', err);
      Toast.error('中断任务失败，请稍后重试');
    } finally {
      if (scope.isCurrent() && requests.get(jobId) === null) {
        requests.delete(jobId);
        setResumingIds(new Set(requests.keys()));
      }
    }
  }, [dismissResumedZip, scope]);

  const handlePackDownload = React.useCallback(() => {
    if (!scope.isCurrent() || busyKeyRef.current) return;
    const selection = readStationMedia();
    if (!selection) return;
    const batchVideoDownload = getBatchVideoDownload(workspaceId);
    if (batchVideoDownload.isRunning()) return Toast.info('已有下载任务，请先查看下载进度');
    const videosOnly = selection.items.every((item) => getMediaKind(item) === 'video');
    void batchVideoDownload.start(selection.ids, { mediaKind: videosOnly ? 'video' : 'mixed', forceZip: !videosOnly });
  }, [scope, workspaceId]);

  const createShareWithExpiry = React.useCallback(async (expiresInSeconds) => {
    if (!scope.isCurrent() || busyKeyRef.current) return;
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
      const share = await createPublicShare(body, { headers: scope.headers });
      if (!scope.isCurrent()) return;
      await copyShareLink(share, '分享链接已复制到剪贴板', () => scope.isCurrent());
    } catch (e) {
      if (!scope.isCurrent()) return;
      console.error('create share failed', e);
      Toast.error(`创建分享失败: ${e?.message || '请求错误'}`);
    } finally {
      if (scope.isCurrent()) setBusy('');
    }
  }, [copyShareLink, scope]);

  const startInternalShare = () => {
    if (!scope.isCurrent() || typeof onInternalShare !== 'function') return;
    const selection = readStationMedia();
    if (!selection) return;
    hideMenu();
    onInternalShare(selection.ids);
  };

  const startAlbumCopy = (photoIds, filtering) => {
    if (!scope.isCurrent()) return;
    const selection = { ...eligible, photoIds, ignoredCount: filtering ? 0 : eligible.ignoredCount };
    if (!selection.photoIds.length) return Toast.warning('中转站内没有已入库的照片');
    onCopyAlbumPhotos(selection);
  };

  const handleCopyRichHtml = React.useCallback(async () => {
    if (!scope.isCurrent() || busyKeyRef.current) return;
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
        : `<img src="${href}" alt="${escapeHtml(item.altText ?? item.description ?? '')}" />`);
      links.push(url.href);
    }
    if (!links.length) return Toast.warning('中转站内没有可用链接');
    setBusy('copy');
    const plainText = links.join('\n');
    const isCurrent = () => scope.isCurrent();
    try {
      await copyContent({ html: rich.join('\n'), plainText, isCurrent });
      if (isCurrent()) Toast.success(`已复制 ${links.length} 项素材`);
    } catch {
      if (!isCurrent()) return;
      try {
        await copyText(plainText, isCurrent);
        if (isCurrent()) Toast.success('已复制素材链接');
      } catch { if (isCurrent()) Toast.error('复制失败，请检查浏览器的剪贴板权限后重试'); }
    } finally { if (isCurrent()) setBusy(''); }
  }, [scope]);

  const handleRemove = React.useCallback(async (photo) => {
    const key = photo.id || photo.url;
    if (!key || !scope.isCurrent()) return;
    const saved = await removeById(key);
    if (saved === null || !scope.isCurrent()) return;
    if (saved) Toast.success('已移出中转站');
    else Toast.warning('已在本页移出，浏览器未能保存，刷新后素材可能再次出现');
  }, [scope]);

  const internalDragRef = React.useRef(false);
  const handleDragOver = React.useCallback((e) => {
    if (hasDragType(e.dataTransfer, STATION_PHOTO_DRAG_TYPE) || internalDragRef.current) return;
    if (!hasDragType(e.dataTransfer, PHOTO_DRAG_TYPE) && !hasDragType(e.dataTransfer, 'application/json')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setDragOver(true);
    setIsDraggingPhoto(true);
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
    writeStationPhotoDrag(e.dataTransfer, 'all');
    hideMenu();
  };
  const handleItemDragStart = React.useCallback((e, p) => {
    internalDragRef.current = true;
    try {
      writeDraggedPhotos(e.dataTransfer, [p]);
      if (supportsDraftDrag && getMediaKind(p) === 'image' && normalizeNewsPhoto(p)) {
        writeStationPhotoDrag(e.dataTransfer, p.id);
      }
    } catch (err) {}
  }, [supportsDraftDrag]);
  const handleItemDragEnd = React.useCallback(() => {internalDragRef.current = false;}, []);

  const handleDrop = React.useCallback((e) => {
    if (hasDragType(e.dataTransfer, STATION_PHOTO_DRAG_TYPE)) return;
    const isPhotoDrag = hasDragType(e.dataTransfer, PHOTO_DRAG_TYPE);
    if (!isPhotoDrag && !hasDragType(e.dataTransfer, 'application/json')) return;
    e.preventDefault();
    setDragOver(false);
    setIsDraggingPhoto(false);
    if (internalDragRef.current) {internalDragRef.current = false;return;}

    const items = readDraggedPhotos(e.dataTransfer);
    if (!items.length) {
      if (isPhotoDrag) Toast.warning('未识别到可存入中转站的照片');
      return;
    }

    storeTransferItems(items);
  }, []);

  React.useEffect(() => {
    const onDragStartEvt = () => {
      setIsDraggingPhoto(true);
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
    // Desktop menus handle dismissal themselves, including when the morph covers the trigger.
    if (!open || albumCopyPending || (!isMobile && view !== 'preview')) return undefined;
    const onDocClick = event => {
      if (!clearConfirmation.current && !event.composedPath().some(node => node.dataset?.transferStationRoot)) hideMenu();
    };
    const onKeyDown = event => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented
        || !event.composedPath().some(node => node.dataset?.transferStationRoot)) return;
      event.preventDefault();
      if (view !== 'actions') changeView('actions');
      else {
        hideMenu();
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    // A nested dialog can close and reattach this listener during its own click.
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('click', onDocClick, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, view, hideMenu, albumCopyPending, isMobile, changeView]);

  const stationMediaSummary = formatMediaSummary(countMediaItems(items));

  const resumedTaskTray = resumedTaskJobs.length ?
  <div
    className="transfer-task-tray"
    style={{
      position: 'fixed', zIndex: 2690,
      ...(isMobile ?
      { left: 12, right: 12, bottom: 174 + dock.inset.bottom } :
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
            <button type="button" disabled={resumingIds.has(job.id)} onClick={() => handleResumeDirectZipDownload(job.id)}
              style={{ border: 0, borderRadius: 7, padding: '4px 7px', background: '#111827', color: '#fff', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>
              {resumingIds.has(job.id) ? '准备中…' : '下载'}</button> :

            <button className="transfer-action--danger" type="button" disabled={resumingIds.has(job.id)} onClick={() => handleResumeDirectZipCancel(job.id)} style={{ border: '1px solid var(--app-line, rgba(185,28,28,0.2))', borderRadius: 7, padding: '3px 6px', background: 'var(--app-danger-fill, #fff5f5)', color: 'var(--app-danger, #b91c1c)', fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>
              {resumingIds.has(job.id) ? '中断中…' : '中断'}</button>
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

  // Keep download state mounted while removing the media launcher from account administration.
  if (hideLauncher) return <>{shareLinkDialog}{resumedTaskTray}</>;

  const runAction = action => {
    if (isMobile) hideMenu();
    action();
  };
  const actions = [
    { label: '存入', title: '存入当前选择', Icon: isMobile ? FolderInput : Archive, run: () => runAction(handleStore) },
    { label: '预览', title: '展开中转预览', Icon: isMobile ? List : Eye, run: () => changeView('preview') },
    { label: '打包', title: '打包下载', Icon: ArrowDownToLine, run: () => runAction(handlePackDownload) },
    { label: '分享', title: '分享中转站', Icon: Share2, run: () => changeView('expiry'), busy: busyKey === 'share' },
    { label: '复制', title: '复制为富文本 (HTML)', Icon: isMobile ? ClipboardCopy : Copy, run: () => runAction(handleCopyRichHtml), busy: busyKey === 'copy' },
    { label: '清空', title: '清空中转站', Icon: Trash2, run: () => runAction(handleClear), danger: true },
  ];

  const { viewport, side, top, size, style: dockStyle, launcherProps } = dock;
  const { zoom } = viewport;
  const above = top - viewport.top - 22;
  const below = viewport.bottom - top - size - 22;
  const panelBelow = below > above;
  const availableHeight = verticalPanel ? (panelBelow ? below : above) : viewport.height - 24;
  const maxPanelHeight = Math.max(0, isMobile ? availableHeight : Math.min(480 * zoom, viewport.height * 0.7, availableHeight));
  const paintHeight = Math.min(panelHeight * zoom, maxPanelHeight);
  const panelTop = Math.min(
    Math.max(viewport.top + 12, top + (size - paintHeight) / 2),
    Math.max(viewport.top + 12, viewport.bottom - 12 - paintHeight),
  );
  const panelStyle = {
    '--station-visible-width': `${Math.max(0, (viewport.width - 24) / zoom)}px`,
    maxHeight: maxPanelHeight / zoom,
    ...(verticalPanel
      ? (panelBelow ? { top: 'calc(100% + 10px)' } : { bottom: 'calc(100% + 10px)' })
      : { top: (panelTop - top) / zoom }),
  };

  const dropProps = { onDragOver: handleDragOver, onDragLeave: handleDragLeave, onDrop: handleDrop };
  const launcher = <div className={`station-launcher ${isMobile ? 'is-mobile' : 'is-desktop'}${studioAnchor ? ' is-studio-nav' : ''}${dragOver ? ' is-drag-over' : ''}${isDraggingPhoto ? ' is-dragging' : ''}`}
    data-transfer-station-root="1" data-dock-side={side} data-dock-auto={dock.automatic} style={dockStyle} {...dropProps}>
    {canDragDraftPhotos && !studioAnchor && <span className="station-dock-grip" title="拖动中转站位置" aria-hidden="true" {...launcherProps}>
      <GripVertical size={16} />
    </span>}
    {isMobile ? <GlassButton ref={triggerRef} className="station-trigger" title="中转站" pull={false} tempo="quick"
      material={studioAnchor ? 'tinted' : 'clear'}
      aria-label="中转站菜单" aria-controls={open ? panelId : undefined} aria-expanded={open}
      onClick={() => open ? hideMenu() : setOpen(true)} draggable={false} {...launcherProps}>
      {open ? <X aria-hidden="true" /> : <Archive aria-hidden="true" />}
      <span className="station-count">{count}</span>
    </GlassButton> : <GlassDropdownMenuTrigger ref={triggerRef} className="station-trigger" title="中转站"
      data-glass-fill={studioAnchor ? '' : undefined}
      aria-label="中转站" aria-description={stationMediaSummary} draggable={canDragDraftPhotos}
      onDragStart={canDragDraftPhotos ? handleStationDragStart : undefined}
      {...(canDragDraftPhotos ? {
        onPointerDownCapture: event => {
          // Let a mouse drag export the drafts before opening the menu.
          draftDragPointer.current = event.button === 0 && event.pointerType !== 'touch';
          if (draftDragPointer.current) event.stopPropagation();
        },
        onClick: event => {
          if (!event.detail || !draftDragPointer.current) return;
          draftDragPointer.current = false;
          if (open) hideMenu();
          else setOpen(true);
        },
      } : launcherProps)}>
      中转站 <span>{count}</span>
    </GlassDropdownMenuTrigger>}
    {isMobile && view === 'actions' && <MobileTransferActions open={open} actions={actions} dock={dock}
      panelRef={panelRef} panelId={panelId} panelStyle={panelStyle} panelBelow={panelBelow} />}
    {open && (view === 'preview' || isMobile && view === 'expiry') && <section ref={panelRef} id={panelId}
      className={`station-panel${view === 'preview' ? ' is-preview' : ''}`} tabIndex={-1} aria-label="中转站操作" style={panelStyle}>
        {view === 'preview' ?
          <TransferStationPreview items={items} summary={stationMediaSummary} onBack={() => changeView('actions')}
            onInternalShare={onInternalShare && startInternalShare} onRemove={handleRemove} onClear={handleClear}
            onDragStart={handleItemDragStart} onDragEnd={handleItemDragEnd}
            copy={onCopyAlbumPhotos && {
              buttonId: albumCopyId, batchIds, chosenIds, eligibleIds, onCopy: startAlbumCopy, toggleItem: toggleCopyItem,
              selectBatch: start => setBatchSelection(new Set(albumTransferBatch(eligible.photoIds, start))),
              reset: () => setBatchSelection(batchIds.length ? new Set() : null),
            }}>
            <AlbumPhotoTransferReceipt receipt={albumCopyReceipt} placement="station" onOpened={hideMenu}
              onDismiss={event => {
                if (event.detail === 0) {
                  const opener = document.getElementById(albumCopyId);
                  (opener && !opener.disabled ? opener : panelRef.current)?.focus({ preventScroll: true });
                }
                onDismissAlbumCopyReceipt?.();
              }} />
          </TransferStationPreview> : <>
          <div className="station-panel-heading"><strong>分享有效期</strong>
            <button type="button" onClick={() => changeView('actions')}>返回</button>
          </div>
          <div className="station-expiry-grid">{shareExpiryOptions.map(option =>
            <button type="button" key={option.label} title={'分享有效期：' + option.label} className="transfer-expiry-option"
              onClick={() => { hideMenu(); void createShareWithExpiry(option.s); }}>{option.label}</button>)}</div>
        </>}
    </section>}
  </div>;

  // Only the launcher belongs to the navigation bar. Keep dialogs and downloads on the body.
  const placedLauncher = studioAnchor ? ReactDOM.createPortal(launcher, studioAnchor) : launcher;
  if (isMobile) return ReactDOM.createPortal(<>
    {resumedTaskTray}{shareLinkDialog}
    {!compactStudio && !studioAnchor && <div className="station-shade" data-open={open} aria-hidden="true" />}
    {(!compactStudio || studioAnchor) && placedLauncher}
  </>, document.body);

  return ReactDOM.createPortal(<>
    {resumedTaskTray}{shareLinkDialog}
    <GlassDropdownMenu over="edge" from="anchor" tempo="quick" open={open && view !== 'preview'} modal={false}
      onOpenChange={next => {
        if (next && view !== 'preview') setOpen(true);
        else if (!clearConfirmation.current && !albumCopyPending) hideMenu();
      }}>
      {placedLauncher}
      <GlassDropdownMenuContent ref={menuRef} className="mamage-scrollable-glass-menu transfer-station-menu"
        aria-labelledby={menuLabelId}
        finalFocus={view === 'preview' ? 'none' : 'trigger'}
        side={studioAnchor ? 'bottom' : side === 'left' ? 'right' : 'left'} align={studioAnchor ? 'end' : 'start'} collisionPadding={8}
        data-transfer-station-root="1" {...dropProps}
        onKeyDownCapture={event => {
          if (view !== 'expiry' || event.key !== 'Escape' || event.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          changeView('actions');
        }}>
        <span id={menuLabelId} hidden>{view === 'expiry' ? '分享有效期' : '中转站操作'}</span>
        {view === 'expiry' ? [
          <GlassDropdownMenuItem key="back" label="返回" closeOnSelect={false} onSelect={() => changeView('actions')}>
            <ArrowLeft aria-hidden="true" />返回
          </GlassDropdownMenuItem>,
          ...shareExpiryOptions.map(({ label, s }) => <GlassDropdownMenuItem key={label} label={label}
            title={'分享有效期：' + label} onSelect={() => { void createShareWithExpiry(s); }}>{label}</GlassDropdownMenuItem>),
        ] : actions.flatMap(({ label, title, Icon, run, busy, danger }) => [
          ...(danger ? [<GlassDropdownMenuSeparator key="before-clear" />] : []),
          <GlassDropdownMenuItem key={label} label={label} title={title} disabled={busy}
            destructive={danger} closeOnSelect={false} onSelect={run}>
            <Icon aria-hidden="true" />{label}
          </GlassDropdownMenuItem>
        ])}
      </GlassDropdownMenuContent>
    </GlassDropdownMenu>
  </>, document.body);
}
