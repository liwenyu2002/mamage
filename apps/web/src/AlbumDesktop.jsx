import GalleryGlassSelect from './folders/GalleryGlassSelect';
import { GlassLens } from './components/liquid-glass/glass-lens';
import { Checkbox } from './components/liquid-glass/controls/Checkbox';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import FolderBreadcrumb from './folders/FolderBreadcrumb';
import useProjectImportStatuses from './useProjectImportStatuses';
import GroupSymbol from './folders/GroupSymbol';
import { eventDateKey } from './utils/projectCalendar';
import useAlbumOrderDrag from './folders/useAlbumOrderDrag';
import { orderKey, reorderItems, replaceOrderedItems } from './folders/useAlbumSortLayout';
// Account-scoped desktop with shared workspace collections and production album data.
import CardActionMenu from './folders/CardActionMenu';
import React from 'react';
import useDesktopSectionJump from './folders/useDesktopSectionJump';
import { Button, Input, MotionModal } from './ui';
import { IconSearch, IconChevronRight, IconGridView, IconListView,
IconClose, IconStar, IconSimilarStack, IconSliders, IconEditStroked, IconShare, IconTrash, IconPlus } from './ui/icons';

import ProjectCard from './ProjectCard';
import { pickProjectPreviewSrc } from './utils/projectPreviewPhotos';
import { resolveAssetUrl } from './services/request';
import { loadAlbumDesktop, createDesktopSaver } from './services/albumDesktopService';
import { createProject, deleteProject } from './services/projectService';
import { canAny } from './permissions/permissionStore';
import AlbumActionBar from './AlbumActionBar';
import { CollectionCard, AlbumShortcut, AlbumDirectory, MoveFolderDirectory } from './folders/GlassFolders';
import FolderColumns from './folders/FolderColumns';
import useNavigation, { useNavigationState } from './useNavigation';
import useMaxWidth from './useMaxWidth';
import NewShares from './NewShares';
import { sentRecords, ShareRecordStatus, useShareRecords } from './ShareRecords';
import { navigate, goBack, withoutParams } from './utils/navigation';
import { albumLibraryLocation } from './utils/albumLibraryLocation';
import ScopedPhotoSearch from './ScopedPhotoSearch';

import AlbumSharingStatus from './AlbumSharingStatus';
import { getFolderShare } from './services/workspaceService';
import { receivedFolderSharing, shareStatusLabel } from './utils/sharingStatus';
import { workspaceShares, folderById, childFolders, folderPath, folderBranchHeight, folderMoveIssue, groupsWithAlbumIds, directFolderAlbums, groupAlbums as treeAlbums, folderLatestEventTime, MAX_FOLDER_DEPTH, FOLDER_DEPTH_LIMIT_MESSAGE, ROOT_DROP_ID } from './folders/folderTree';
import './AlbumDesktop.css';
import './folders/folders.css';

// 首屏骨架：按真实布局铺出来（侧栏目录 + 标题 + 工具条 + 相册网格），避免"白屏 → 内容"的跳变。
function DesktopSkeleton() {
  return <div className="album-desktop acp-page acp-skeleton" role="status" aria-live="polite" aria-busy="true">
    <div className="acp-workspace">
      <aside className="acp-sidebar" aria-hidden="true">
        <div className="acp-sidebar-directory acp-skeleton-panel" data-glass="readable">
          {[0, 1, 2, 3, 4, 5].map((index) => <div className="acp-skeleton-row" key={index}>
            <span className="acp-skeleton-dot" /><span className="acp-skeleton-bar" style={{ width: `${72 - index * 7}%` }} />
          </div>)}
        </div>
      </aside>
      <div className="acp-main">
        <div className="acp-skeleton-heading" aria-hidden="true">
          <span className="acp-skeleton-bar is-title" /><span className="acp-skeleton-pill is-action" />
        </div>
        <div className="acp-skeleton-toolbar" aria-hidden="true">
          <span className="acp-skeleton-pill is-search" />
          <span className="acp-skeleton-pill" /><span className="acp-skeleton-pill is-narrow" />
        </div>
        <div className="acp-albums acp-skeleton-grid" aria-hidden="true">
          {[0, 1, 2, 3, 4, 5, 6, 7].map((index) => <div className="acp-skeleton-card" key={index} style={{ animationDelay: `${index * 70}ms` }}>
            <span className="acp-skeleton-cover" />
            <span className="acp-skeleton-bar" style={{ width: `${64 + index % 3 * 9}%` }} />
            <span className="acp-skeleton-bar is-muted" style={{ width: '38%' }} />
          </div>)}
        </div>
      </div>
    </div>
    <div className="acp-skeleton-caption"><span className="acp-skeleton-pulse" />正在加载小组空间…</div>
  </div>;
}


// 同一个相册可能分享给多个小组/多次，按相册聚合，卡片上写清「发给谁、几次、最近一次」。
function aggregateSentAlbums(shares) {
  const map = new Map();
  for (const share of shares || []) {
    const id = share.projectId || `sent-album-${share.id}`;
    if (!map.has(id)) map.set(id, { album: { id, name: share.albumName || '未命名相册', groups: [],
        count: Number(share.photoCount ?? share.snapshotCount) || 0,
        image: share.coverUrl ? resolveAssetUrl(share.coverUrl) : null }, targets: [], times: [], modes: new Set() });
    const entry = map.get(id);
    const target = share.targetUserName || share.targetUnitName || '其他小组';
    if (!entry.targets.includes(target)) entry.targets.push(target);
    entry.times.push(share.createdAt);
    entry.modes.add(shareStatusLabel(share));
  }
  return [...map.values()].map((entry) => {
    const times = entry.times.filter(Boolean).sort().reverse();
    const latest = times[0] ? new Date(times[0]) : null;
    const date = latest && !Number.isNaN(latest.getTime()) ? `${latest.getMonth() + 1}/${latest.getDate()}` : '';
    const meta = [`分享给 ${entry.targets.slice(0, 2).join('、')}${entry.targets.length > 2 ? ` 等 ${entry.targets.length} 个小组` : ''}`,
    [...entry.modes].join('/'), date ? `最近 ${date}` : ''].filter(Boolean).join(' · ');
    return { ...entry, meta };
  });
}

function shareSource(item) {
  const origin = item.originLabel || item.sourceUnitName;
  return [origin && '来自 ' + origin, item.sharedByName].filter(Boolean).join(' · ');
}

function sharedFolderSummary(folder) {
  const covers = [...(Array.isArray(folder.coverUrls) ? folder.coverUrls : []), ...(Array.isArray(folder.covers) ? folder.covers : [])]
    .filter(cover => typeof cover === 'string' && cover).map(resolveAssetUrl).filter(Boolean);
  return { covers, albumCount: Number(folder.albumCount) || 0, photoCount: Number(folder.photoCount) || 0 };
}

const CreateAlbumModal = React.lazy(() => import('./CreateAlbumModal'));
const EditAlbumModal = React.lazy(() => import('./EditAlbumModal'));


const FOLDER_DRAG_TYPE = 'application/x-mamage-folder';
const ALBUM_DRAG_TYPE = 'application/x-mamage-album';
const COLORS = [{ color: '#93464e', tint: '#f0e2e3', name: '玫瑰红' }, { color: '#466c55', tint: '#e0e9de', name: '松叶绿' },
{ color: '#4a6f91', tint: '#dfe8f1', name: '雾蓝' }, { color: '#8c6a28', tint: '#eee8d7', name: '麦金' }];
const DEFAULT_COLLECTION_COLOR = '#ffffff';
const COLLECTION_COLORS = [{ color: DEFAULT_COLLECTION_COLOR, name: '白色' }, ...COLORS.map(({ tint, name }) => ({ color: tint, name }))];
const DESKTOP_VIEWS = new Set(['shared', 'unfiled']);
function albumSearch(query) {
  const now = new Date().getFullYear();
  const year = /去年/.test(query) ? String(now - 1) : /今年/.test(query) ? String(now) : null;
  const text = query.replace(/今年|去年/g, '').trim();
  return { year, text };
}

const TIME_SORT_OPTIONS = [
{ value: 'default', label: '默认顺序' },
{ value: 'desc', label: '活动日期 · 新到旧' },
{ value: 'asc', label: '活动日期 · 旧到新' }];


function eventTime(album) {
  const time = album.eventDate ? Date.parse(album.eventDate) : NaN;
  return Number.isFinite(time) ? time : null;
}

function sortByEventTime(items, order, getTime = eventTime) {
  if (order === 'default') return items;
  return items.map((item, index) => ({ item, index, time: getTime(item) })).
  sort((a, b) => {
    if (a.time === null || b.time === null) return a.time === b.time ? a.index - b.index : a.time === null ? 1 : -1;
    return (a.time - b.time) * (order === 'asc' ? 1 : -1) || a.index - b.index;
  }).map(({ item }) => item);
}

function removeDesktopFolders(groups, ids) {
  const removed = new Set(ids);
  const byId = new Map(groups.map((group) => [group.id, group]));
  return groups.filter((group) => !removed.has(group.id)).map((group) => {
    let parentId = group.parentId;
    const seen = new Set();
    while (removed.has(parentId) && !seen.has(parentId)) {
      seen.add(parentId);parentId = byId.get(parentId)?.parentId || null;
    }
    return parentId === group.parentId ? group : { ...group, parentId };
  });
}

function desktopAlbumCover(album) {
  const source = album.coverThumbUrl || album.coverUrl || album.image || pickProjectPreviewSrc(album.previewImages?.[0]);
  return source ? resolveAssetUrl(source) : null;
}

function AlbumCard({ album, groups, onOpen, shareMeta, onPlace, placed, onMove, onShare, onDelete, pinned, onPin, dragProps, importStatus, selecting, selected, onToggle, previewScope }) {
  const group = groups.find((g) => album.groups.includes(g.id));
  const [menuOpen, setMenuOpen] = React.useState(false);
  return <div className={`desktop-album${selecting ? ' is-selecting' : ''}${selected ? ' is-selected' : ''}`} {...dragProps}>
    <ProjectCard {...album} title={album.name} cover={desktopAlbumCover(album)} images={album.previewImages ?? album.images}
    previewPhotos={album.previewImages ?? album.previewPhotos} previewSeeded={Array.isArray(album.previewImages)}
    thumbnails={album.thumbnails || []} subtitle={group?.name || ''} pinned={pinned} importStatus={importStatus} previewScope={previewScope} selectionMode={selecting}
    shareMeta={shareMeta} onClick={() => selecting ? onToggle(album.id) : onOpen(album)}
    onPreviewOpen={(photo) => selecting ? onToggle(album.id) : onOpen(album, photo)} />
    {selecting && <Checkbox className="collection-album-check" ariaLabel={`选择相册 ${album.name}`} size="lg"
      shape="circle" color="#435162" checked={selected} onChange={() => onToggle(album.id)} />}
    {!selecting && <CardActionMenu name={album.name} subject="相册" triggerClass="desktop-album-glass-trigger" open={menuOpen} setOpen={setMenuOpen}
      actions={[
        onPin && { Icon: IconStar, label: pinned ? '取消置顶' : '置顶相册', checked: Boolean(pinned), select: () => onPin('album:' + album.id) },
        onShare && !album.isShared && { Icon: IconShare, label: '共享相册', select: () => onShare(album) },
        onMove && { Icon: IconListView, label: '移动到…', select: () => onMove(album) },
        onPlace && { Icon: placed ? IconListView : IconPlus, label: placed ? '更改位置…' : '添加到小组空间…', select: () => onPlace(album) },
        onDelete && { Icon: IconTrash, label: '删除相册', destructive: true, select: () => onDelete(album) },
      ]} />}
  </div>;
}

function ResourceResult({ Icon, kind, name, location, onOpen }) {
  const id = React.useId();
  return <button type="button" aria-labelledby={id} aria-describedby={`${id}-location`} onClick={onOpen}><Icon aria-hidden="true" />
    <span className="acp-resource-copy">
      <strong id={id}>{name}</strong>
      <small id={`${id}-location`}>{kind} · {location}</small>
    </span>
    <IconChevronRight aria-hidden="true" />
  </button>;
}

function DesktopContent({ initial, userId, workspaceName, organizationName, onOpen, onShare, sharingOpen, onOpenSharedFolder, onReload, sort, folderStyle, footer, onSearchScopeChange, searchRequest }) {
  const route = useNavigation();
  const params = new URL(route.url, window.location.origin).searchParams;
  const [placedAlbums, setAlbums] = React.useState(() => {
    const memberships = new Map(initial.albums.map(album => [album.id, []]));
    for (const group of initial.groups) {
      for (const id of group.projectIds) memberships.get(id)?.push(group.id);
    }
    return initial.albums.map(album => ({ ...album, groups: memberships.get(album.id), image: desktopAlbumCover(album) }));
  });
  const sharedAlbumIds = React.useMemo(() =>
    new Set((initial.sharedAlbums || []).map(album => Number(album.id))), [initial.sharedAlbums]);
  // Keep the placement draft while checking visibility against the latest grants.
  const revokedAlbumIds = React.useMemo(() => new Set(placedAlbums
    .filter(album => album.isShared && !sharedAlbumIds.has(Number(album.id))).map(album => Number(album.id))),
  [placedAlbums, sharedAlbumIds]);
  const albums = React.useMemo(() => revokedAlbumIds.size
    ? placedAlbums.filter(album => !revokedAlbumIds.has(Number(album.id))) : placedAlbums,
  [placedAlbums, revokedAlbumIds]);
  const revokedAlbumsRef = React.useRef(revokedAlbumIds);
  revokedAlbumsRef.current = revokedAlbumIds;
  const [groups, setGroups] = React.useState(initial.groups);
  const [pins, setPins] = React.useState(initial.preferences.pins);
  const [sharedFolderLocations, setSharedFolderLocations] = React.useState(initial.preferences.sharedFolderLocations || {});
  const [sharedRootAlbums, setSharedRootAlbums] = React.useState(initial.preferences.sharedRootAlbums || []);
  const [sharedRootFolders, setSharedRootFolders] = React.useState(initial.preferences.sharedRootFolders || []);
  const [recentItems, setRecentItems] = React.useState(initial.preferences.recentItems);
  const requestedView = params.get('view');
  const view = DESKTOP_VIEWS.has(requestedView) ? requestedView : 'all';
  const sharedView = view === 'shared';
  const columnBrowsing = folderStyle === 'classic' && !sharedView;
  const [expandedFolders, setExpandedFolders] = React.useState([]);
  const [desktopExpanded, setDesktopExpanded] = React.useState(true);
  const [draggedFolderId, setDraggedFolderId] = React.useState(null);
  const draggedFolderRef = React.useRef(null);
  const [pendingFolderMove, setPendingFolderMove] = React.useState(null);
  const [movePicker, setMovePicker] = React.useState(null);
  const [folderDepthLimit, setFolderDepthLimit] = React.useState(null);
  const [orderModal, setOrderModal] = React.useState(null);
  const requestedFolder = params.get('folder');
  const currentGroup = folderById(requestedFolder, groups);
  const selected = currentGroup?.id || 'all';
  const unavailableFolder = requestedFolder && requestedFolder !== 'all' && selected === 'all';
  const workspaceSearch = requestedFolder === 'all';
  const [timeSort, setTimeSort] = useNavigationState('desktopSort', 'default');
  const navigateDesktop = url => navigate(url, { initialViews: { desktopSort: timeSort } });
  const [activeSection, setActiveSection] = React.useState('desktop');
  const query = params.get('q') || '';
  const setQuery = (text) => {
    const url = new URL(window.location.href);
    if (text.trim()) {
      url.searchParams.set('q', text.trim());
      if (!requestedFolder) url.searchParams.set('folder', 'all');
    } else {
      url.searchParams.delete('q');
      if (workspaceSearch) url.searchParams.delete('folder');
    }
    navigateDesktop(url);
  };
  const [searchRun, setSearchRun] = React.useState(0);
  const searchSubmissionRef = React.useRef(0);
  const locationRef = React.useRef(selected);
  locationRef.current = selected;
  const [unfiledCollapsed, setUnfiledCollapsed] = React.useState(false);
  const [newGroup, setNewGroup] = React.useState(false);
  const [groupName, setGroupName] = React.useState('');
  const [editingGroup, setEditingGroup] = React.useState(null);
  const [deletingGroup, setDeletingGroup] = React.useState(null);
  const [saveError, setSaveError] = React.useState('');
  const [saveStatus, setSaveStatus] = React.useState('saved');
  const creatingFolderWriteRef = React.useRef(false);
  const savingAlbumMoveRef = React.useRef(false);
  const saverRef = React.useRef(null);
  if (!saverRef.current) saverRef.current = createDesktopSaver(initial, (error) => {
    if (!creatingFolderWriteRef.current || !saverRef.current.canRetry()) {
      setSaveError(error?.message || '保存失败，请重新加载后重试');
    }
  }, (status) => {
    const handledInForm = status === 'error' && creatingFolderWriteRef.current && saverRef.current.canRetry();
    setSaveStatus(handledInForm ? 'saved' : status);
    if (status === 'saved') setSaveError('');
  }, () => revokedAlbumsRef.current);
  const canOrganize = initial.canOrganize;
  const canDeleteFolders = canOrganize && initial.canDeleteFolders === true;
  const canEditFolder = (group) => Boolean(canOrganize && group && (canDeleteFolders || group.canEdit === true ||
  group.canEdit === undefined && Number(group.createdBy) === Number(userId)));
  const [organizing, setOrganizing] = React.useState(null);
  const [checked, setChecked] = React.useState([]);
  const [organizingNewFolder, setOrganizingNewFolder] = React.useState('');
  const [organizingRoot, setOrganizingRoot] = React.useState(false);
  const [organizingBusy, setOrganizingBusy] = React.useState(false);
  const [organizingError, setOrganizingError] = React.useState('');
  const [albumMovePicker, setAlbumMovePicker] = React.useState(null);
  const [albumMoveBusy, setAlbumMoveBusy] = React.useState(false);
  const [albumMoveError, setAlbumMoveError] = React.useState('');
  const [placingFolder, setPlacingFolder] = React.useState(null);
  const [placingBusy, setPlacingBusy] = React.useState(false);
  const [placingError, setPlacingError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [pinsModal, setPinsModal] = React.useState(false);
  const [orderDialogs, setOrderDialogs] = React.useState(null);
  const [orderDialogsError, setOrderDialogsError] = React.useState(false);
  const orderDialogOpen = pinsModal || Boolean(orderModal);
  React.useEffect(() => {
    if (!orderDialogOpen || orderDialogs) return undefined;
    let active = true;
    setOrderDialogsError(false);
    import(/* webpackChunkName: "album-order-dialogs" */ './folders/AlbumOrderDialogs').then(
      ({ PinChoices, OrderList }) => { if (active) setOrderDialogs({ PinChoices, OrderList }); },
      () => { if (active) setOrderDialogsError(true); },
    );
    return () => { active = false; };
  }, [orderDialogOpen, orderDialogs]);
  const [appearance, setAppearance] = React.useState(null);
  const [colorsByUser, setColorsByUser] = React.useState({ [userId]: initial.preferences.colors });
  const [selectingAlbums, setSelectingAlbums] = React.useState(false);
  const [selectedAlbumIds, setSelectedAlbumIds] = React.useState([]);
  const [selectedFolderIds, setSelectedFolderIds] = React.useState([]);
  const [gridPage, setGridPage] = useNavigationState('desktopPage', 1);
  const [deletingSelection, setDeletingSelection] = React.useState(null);
  const [deletingBusy, setDeletingBusy] = React.useState(false);
  const [deletingError, setDeletingError] = React.useState('');
  const deletingRef = React.useRef(false);
  const sharePanelId = React.useId();
  const [collectionToolsOpen, setCollectionToolsOpen] = React.useState(false);
  const [creatingInGroup, setCreatingInGroup] = React.useState(null);
  const [creationOpen, setCreationOpen] = React.useState(false);
  const [uploadSummary, setUploadSummary] = React.useState(null);
  const albumRead = React.useRef({ albums:initial.albums, generation:0 });
  if (albumRead.current.albums !== initial.albums) {
    albumRead.current = { albums:initial.albums, generation:albumRead.current.generation + 1 };
  }
  const albumReadGeneration = albumRead.current.generation;
  const creationOriginRef = React.useRef(null);
  const pendingCreatedFolderRef = React.useRef(null);
  React.useEffect(() => {
    if (creationOpen || !creatingInGroup) return undefined;
    const timer = setTimeout(() => {setCreatingInGroup(null);pendingCreatedFolderRef.current = null;}, 240);
    return () => clearTimeout(timer);
  }, [creationOpen, creatingInGroup]);
  const [editingAlbum, setEditingAlbum] = React.useState(null);
  const [addingAlbums, setAddingAlbums] = React.useState(false);
  const [addAlbumIds, setAddAlbumIds] = React.useState([]);
  const [addQuery, setAddQuery] = React.useState('');
  const [addLimit, setAddLimit] = React.useState(60);
  const [removingAlbums, setRemovingAlbums] = React.useState(false);
  const canCreateAlbum = canOrganize && canAny('projects.create');
  const canEditAlbum = canOrganize && canAny('projects.update');
  const canEditAlbumInfo = (album) => Boolean(canEditAlbum && album?.canEdit === true);
  const scopeHeaders = initial.scope ? workspaceHeaders(initial.scope.unitId) : undefined;
  const mountedRef = React.useRef(true);
  React.useEffect(() => {mountedRef.current = true;return () => {mountedRef.current = false;};}, []);
  const savedGroups = React.useMemo(() => groupsWithAlbumIds(groups, albums), [groups, albums]);
  const snapshotRef = React.useRef(null);
  snapshotRef.current = {
    groups: savedGroups,
    preferences: { pins, recentItems, colors: colorsByUser[userId] || {}, sharedFolderLocations,
      ...(sharedRootAlbums.length ? { sharedRootAlbums } : {}), ...(sharedRootFolders.length ? { sharedRootFolders } : {}) }
  };
  React.useEffect(() => {
    if (deletingRef.current) return undefined;
    const timer = setTimeout(() => {
      if (!deletingRef.current && !creatingFolderWriteRef.current && !savingAlbumMoveRef.current) saverRef.current.save(snapshotRef.current);
    }, 300);
    return () => clearTimeout(timer);
  }, [groups, placedAlbums, pins, recentItems, colorsByUser, sharedFolderLocations, sharedRootAlbums, sharedRootFolders, deletingBusy]);
  React.useEffect(() => () => {
    if (!creatingFolderWriteRef.current && !savingAlbumMoveRef.current) saverRef.current.save(snapshotRef.current);
  }, []);
  const setOpened = (album, photo) => {
    if (!album) return;
    const inDesktop = albums.some(item => item.id === Number(album.id));
    const inReceived = initial.sharedAlbums?.some(item => item.id === Number(album.id) && !item.viaFolderOnly);
    const rootView = inDesktop ? 'all' : inReceived ? 'shared' : null;
    onOpen(album.id, photo, rootView ? {
      groups: savedGroups, rootView, unitId: initial.scope.unitId, desktopSort: timeSort,
      albumPreview: { id: album.id, title: album.name, description: album.description, originLabel: album.originLabel,
        count: album.count, createdAt: album.createdAt, updatedAt: album.updatedAt, coverSrc: desktopAlbumCover(album) },
    } : null);
  };
  const [directoryOpen, setDirectoryOpen] = React.useState(false);
  const narrowDirectory = useMaxWidth(760);
  const directoryScrollTop = React.useRef(0);
  const restoreDirectoryScroll = React.useCallback(node => {
    if (!node) return undefined;
    node.scrollTop = directoryScrollTop.current;
    return () => {
      if (node.clientHeight) directoryScrollTop.current = node.scrollTop;
    };
  }, []);
  const [draggedAlbumId, setDraggedAlbumId] = React.useState(null);
  const [dropTargetId, setDropTargetId] = React.useState(null);
  const [pendingDrop, setPendingDrop] = React.useState(null);
  const draggedAlbumRef = React.useRef(null);
  const draggedAlbumSourceRef = React.useRef(null);
  const dropTargetRef = React.useRef(null);
  const { source: sortSource, finish: finishSort, clearTarget: clearSortTarget,
    handleProps, rowProps, listProps } = useAlbumOrderDrag();
  const endAlbumDrag = React.useCallback(() => {
    finishSort();
    draggedFolderRef.current = null;setDraggedFolderId(null);
    draggedAlbumRef.current = null;draggedAlbumSourceRef.current = null;dropTargetRef.current = null;
    setDraggedAlbumId(null);setDropTargetId(null);
  }, [finishSort]);
  React.useEffect(() => {
    if (draggedAlbumId === null && draggedFolderId === null && !sortSource) return undefined;
    const escape = (event) => {if (event.key === 'Escape') endAlbumDrag();};
    document.addEventListener('dragend', endAlbumDrag);
    window.addEventListener('blur', endAlbumDrag);
    window.addEventListener('resize', endAlbumDrag);
    window.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('dragend', endAlbumDrag);
      window.removeEventListener('blur', endAlbumDrag);
      window.removeEventListener('resize', endAlbumDrag);
      window.removeEventListener('keydown', escape);
    };
  }, [draggedAlbumId, draggedFolderId, sortSource, endAlbumDrag]);
  React.useEffect(() => {setAppearance(null);}, [userId]);
  React.useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has('variant')) {url.searchParams.delete('variant');navigate(url, { replace: true });}
  }, []);
  React.useEffect(() => {
    if (!notice || (notice.undo && albumMoveBusy)) return undefined;
    const timer = setTimeout(() => setNotice(''), notice.undo ? 8000 : 2400);
    return () => clearTimeout(timer);
  }, [notice, albumMoveBusy]);

  const { year: searchYear, text: searchTextInName } = albumSearch(query);
  const displayGroups = React.useMemo(() => groups.map((group) => ({ ...group,
    sharing: initial.sharingStatuses ? initial.sharingStatuses.folders?.[group.id] || null : undefined })), [groups, initial.sharingStatuses]);
  const enrichedAlbums = React.useMemo(() => {
    const latest = new Map([...(initial.sharedAlbums || []), ...initial.albums].map(album => [Number(album.id), album]));
    return albums.map(album => {
      const refreshed = latest.get(Number(album.id));
      const refreshedFields = refreshed && album.uploadReadGeneration !== albumReadGeneration &&
        !(Date.parse(album.updatedAt) > Date.parse(refreshed.updatedAt)) ? {
        coverThumbUrl: refreshed.coverThumbUrl, coverUrl: refreshed.coverUrl, image: desktopAlbumCover(refreshed),
        previewImages: refreshed.previewImages, count: refreshed.count ?? album.count, updatedAt: refreshed.updatedAt ?? album.updatedAt,
        ...(refreshed.eventDate !== undefined ? { eventDate: refreshed.eventDate } : {}),
        ...(refreshed.year !== undefined ? { year: refreshed.year } : {}),
      } : {};
      return {
        ...album, ...refreshedFields,
        ...(uploadSummary?.id === album.id ? {
          count: uploadSummary.calibrated ? uploadSummary.count
            : Math.max(refreshedFields.count ?? album.count ?? 0, uploadSummary.count),
          image: uploadSummary.calibrated ? resolveAssetUrl(uploadSummary.thumbUrl || album.image)
            : refreshedFields.image || album.image || resolveAssetUrl(uploadSummary.thumbUrl),
        } : {}),
        sharing: initial.sharingStatuses ? initial.sharingStatuses.albums?.[album.id] || null : undefined
      };
    });
  }, [albums, initial.albums, initial.sharedAlbums, initial.sharingStatuses, uploadSummary, albumReadGeneration]);
  const sortKey = sort?.key === 'eventDate' ? 'eventDate' : 'createdAt';
  const sortOrder = sort?.order === 'asc' ? 'asc' : 'desc';
  const filtered = React.useMemo(() => {
    const sharedRoots = new Set(sharedRootAlbums);
    const matches = enrichedAlbums.filter(album => (!searchYear || album.year === searchYear)
      && (!searchTextInName || album.name.includes(searchTextInName))
      && (!album.isShared || album.groups.length || sharedRoots.has(Number(album.id)))
      && (view !== 'unfiled' || !album.groups.length));
    if (timeSort !== 'default') return sortByEventTime(matches, timeSort);
    // The default list sort falls back to creation time for a missing event date.
    return sortByEventTime(matches, sortOrder, album => Date.parse(album[sortKey] || album.createdAt) || 0);
  }, [enrichedAlbums, sharedRootAlbums, searchYear, searchTextInName, view, sortKey, sortOrder, timeSort]);
  const sortFolders = (items) => sortByEventTime(items, timeSort,
    (group) => folderLatestEventTime(group, enrichedAlbums, groups));
  const workspaceSearchAvailable = !unavailableFolder && view !== 'shared';
  React.useEffect(() => {
    onSearchScopeChange?.(currentGroup ? { folderId: currentGroup.id, name: currentGroup.name }
      : workspaceSearchAvailable ? { folderId: 'all', name: workspaceName } : null);
    return () => onSearchScopeChange?.(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the current folder identity sets the scope
  }, [currentGroup?.id, currentGroup?.name, workspaceSearchAvailable, workspaceName, onSearchScopeChange]);
  const currentPath = folderPath(currentGroup, groups);
  const childGroups = currentGroup ? sortFolders(childFolders(currentGroup.id, groups)) : [];
  const collectionAlbums = currentGroup ? directFolderAlbums(currentGroup, filtered) : [];
  const home = !currentGroup && view === 'all' && !query;
  const { mainRef, setJumpRequest } = useDesktopSectionJump(home);
  const libraryGroups = home ? sortFolders(childFolders(null, groups)) : [];
  const receivedAlbums = (initial.sharedAlbums || []).filter((album) => !album.viaFolderOnly);
  const receivedFolders = initial.sharedFolders || [];
  const { byParent: sharesByParent, placements, copies } = React.useMemo(
    () => workspaceShares(initial.sharedFolders || [], groups, sharedFolderLocations),
    [initial.sharedFolders, groups, sharedFolderLocations]);
  const sharedFolderPlacement = id => placements.get(id);
  const pinnableAlbums = [...new Map([
  ...receivedAlbums.map((album) => ({ ...album, groups: [], isShared: true, image: resolveAssetUrl(album.image) })), ...enrichedAlbums].
  map((album) => [Number(album.id), album])).values()];
  const pinnedAlbums = pinnableAlbums.filter((album) => pins.includes(`album:${album.id}`));
  const locatedSharedFolders = currentGroup && !selectingAlbums ? sharesByParent.get(currentGroup.id) || [] : [];
  const pinnedGroups = groups.filter((group) => pins.includes(`group:${group.id}`));
  const rootPlacedAlbums = React.useMemo(() =>
    sortByEventTime(enrichedAlbums.filter(album => !album.groups.length), timeSort), [enrichedAlbums, timeSort]);
  const gridAlbums = home ? rootPlacedAlbums : currentGroup ? collectionAlbums : filtered;
  const pageAlbums = columnBrowsing ? gridAlbums : gridAlbums.slice(0, gridPage * 24);
  const visibleGridAlbums = !columnBrowsing && !sharedView && !query && (home || currentGroup || !unfiledCollapsed) ? pageAlbums : [];
  const visibleAlbumItems = home
    ? [...new Map([...pinnedAlbums, ...visibleGridAlbums].map(album => [album.id, album])).values()]
    : columnBrowsing ? currentGroup ? directFolderAlbums(currentGroup, enrichedAlbums) : pageAlbums : visibleGridAlbums;
  const visibleFolderItems = home ? [...new Map([...libraryGroups, ...pinnedGroups].map((group) => [group.id, group])).values()] : currentGroup ? childGroups : [];
  const showSharedChildren = Boolean(currentGroup && sharesByParent.has(currentGroup.id));
  React.useEffect(() => {
    if (!currentGroup) return;
    const path = folderPath(currentGroup, groups);
    const expanded = showSharedChildren ? path : path.slice(0, -1);
    setExpandedFolders(old => [...new Set([...old, ...expanded.map(group => group.id)])]);
  }, [currentGroup, groups, showSharedChildren]);
  const selectedAlbumSet = new Set(selectedAlbumIds);
  const selectedAlbums = visibleAlbumItems.filter((album) => selectedAlbumSet.has(album.id));
  const selectedFolderSet = new Set(selectedFolderIds);
  const selectedFolders = visibleFolderItems.filter((group) => selectedFolderSet.has(group.id));
  const selectedCount = selectedAlbums.length + selectedFolders.length;
  const selectableCount = visibleAlbumItems.length + visibleFolderItems.length;
  const canDeleteAlbum = (album) => canDeleteFolders && canAny('projects.delete') && !album.isShared;
  const canDeleteSelection = selectedCount > 0 && canDeleteFolders && selectedAlbums.every(canDeleteAlbum);
  const visibleAlbumKey = visibleAlbumItems.map((album) => album.id).join(',');
  const visibleFolderKey = visibleFolderItems.map((group) => group.id).join(',');
  React.useEffect(() => {
    setSelectedAlbumIds((old) => old.filter((id) => visibleAlbumItems.some((album) => album.id === id)));
    setSelectedFolderIds((old) => old.filter((id) => visibleFolderItems.some((group) => group.id === id)));
    // 用派生 key 作为依赖是刻意的：数组每次渲染都是新引用，直接依赖会无限重跑。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleAlbumKey, visibleFolderKey]);
  const manualCollection = currentGroup && currentGroup.kind !== 'smart';
  React.useEffect(() => {
    setSelectingAlbums(false);setSelectedAlbumIds([]);setSelectedFolderIds([]);setCollectionToolsOpen(false);
    setAddingAlbums(false);setRemovingAlbums(false);
  }, [selected, view, query, folderStyle]);
  const toggleAlbumSelection = (id) => setSelectedAlbumIds((old) => old.includes(id) ? old.filter((value) => value !== id) : [...old, id]);
  const toggleFolderSelection = (id) => setSelectedFolderIds((old) => old.includes(id) ? old.filter((value) => value !== id) : [...old, id]);
  const editCollection = () => {
    if (!canEditFolder(currentGroup)) return;
    setCollectionToolsOpen(false);setEditingGroup(currentGroup);setGroupName(currentGroup.name);setNewGroup(true);
  };
  const openAddAlbums = () => {
    if (!canEditFolder(currentGroup)) return;
    setCollectionToolsOpen(false);setAddAlbumIds([]);setAddQuery('');setAddLimit(60);setAddingAlbums(true);
  };
  const addExistingAlbums = () => {
    if (!manualCollection || !canEditFolder(currentGroup) || !addAlbumIds.length) return;
    const ids = new Set(addAlbumIds);
    setAlbums((old) => old.map((album) => ids.has(album.id) ? { ...album, groups: [...new Set([...album.groups, currentGroup.id])] } : album));
    setAddingAlbums(false);setNotice(`已加入 ${ids.size} 个相册，原有归属保留`);
  };
  const saveAlbumMemberships = async (updateAlbums, nextSharedRoots) => {
    if (savingAlbumMoveRef.current || !saverRef.current.canRetry()) return false;
    const current = snapshotRef.current;
    const next = { ...current, groups: groupsWithAlbumIds(groups, updateAlbums(albums)),
      preferences: nextSharedRoots === undefined ? current.preferences :
        { ...current.preferences, sharedRootAlbums: nextSharedRoots } };
    savingAlbumMoveRef.current = true;
    setAlbumMoveBusy(true);
    setAlbumMoveError('');
    const saved = await saverRef.current.save(next);
    savingAlbumMoveRef.current = false;
    if (!mountedRef.current) return false;
    setAlbumMoveBusy(false);
    if (saved) {
      setAlbums(updateAlbums);
      if (nextSharedRoots !== undefined) setSharedRootAlbums(nextSharedRoots);
    }
    return saved;
  };
  const removeSelectedAlbums = async () => {
    if (!manualCollection || !canEditFolder(currentGroup) || !selectedAlbums.length) return;
    const folderId = currentGroup.id;
    const ids = new Set(selectedAlbums.map(album => album.id));
    const removed = albums.filter(album => ids.has(album.id) && album.groups.includes(folderId));
    if (!removed.length) return;
    const removedIds = new Set(removed.map(album => album.id));
    const saved = await saveAlbumMemberships(items => items.flatMap(album => {
      if (!removedIds.has(album.id)) return [album];
      const memberships = album.groups.filter(id => id !== folderId);
      return !album.isShared || memberships.length || sharedRootAlbums.includes(album.id)
        ? [{ ...album, groups: memberships }] : [];
    }));
    if (!mountedRef.current) return;
    if (!saved) {setAlbumMoveError('移出未保存，请重试或重新加载。');return;}
    setRemovingAlbums(false);
    setSelectedAlbumIds([]);
    setNotice({ text: `已移出 ${removed.length} 个相册，照片保留`, undo: { folderId, albums: removed } });
  };
  const undoAlbumRemoval = async ({ folderId, albums: removed }) => {
    if (!editableManualFolder(folderId)) return;
    const currentIds = new Set(albums.map(album => album.id));
    const restored = removed.filter(album => currentIds.has(album.id) ||
      (album.isShared && sharedAlbumIds.has(Number(album.id))));
    if (!restored.length) return;
    const ids = new Set(restored.map(album => album.id));
    const saved = await saveAlbumMemberships(items => {
      const existing = new Set(items.map(album => album.id));
      return [
        ...items.map(album => ids.has(album.id)
          ? { ...album, groups: [...new Set([...album.groups, folderId])] } : album),
        ...restored.filter(album => album.isShared && !existing.has(album.id))
          .map(album => ({ ...album, groups: [folderId] })),
      ];
    });
    if (saved) setNotice('已撤销移出');
  };
  const createInCollection = async (payload, { headers, isCurrent }) => {
    const groupId = creatingInGroup.id;
    if (!canCreateAlbum) throw new Error('没有新建相册的权限');
    if ((headers['x-mamage-unit-id'] || 'legacy') !== scopeHeaders?.['x-mamage-unit-id']) {
      throw Object.assign(new Error('工作区已切换，请重新打开新建相册'), { code:'UPLOAD_SCOPE_CHANGED',
        userMessage:'工作区已切换，请重新打开新建相册' });
    }
    const group = folderById(groupId, groups);
    if (groupId && (!canEditFolder(group) || group?.kind === 'smart')) throw new Error('不能在这个文件夹内新建相册');
    if (!(await saverRef.current.save(snapshotRef.current))) throw new Error('桌面尚未保存，请重试保存或重新加载后再新建');
    if (!isCurrent() || !mountedRef.current) return null;
    const created = await createProject(payload, { headers });
    if (!created?.id || !mountedRef.current || !isCurrent()) return created;
    // Merge into the latest snapshot so unrelated changes made during creation are preserved.
    const latest = snapshotRef.current;
    const target = latest.groups.find((group) => group.id === groupId && group.kind !== 'smart');
    const date = created.eventDate || payload.eventDate || created.createdAt || new Date().toISOString();
    const album = { ...created, id: Number(created.id), name: created.projectName || created.name || created.title || payload.title,
      description: created.description ?? payload.description ?? '', eventDate: created.eventDate || payload.eventDate,
      count: Number(created.photoCount || 0), createdAt: created.createdAt || new Date().toISOString(), year: eventDateKey(date).slice(0, 4),
      image: null, groups: target ? [groupId] : [] };
    setAlbums((old) => [...old.filter((item) => item.id !== album.id), album]);
    if (!target) {if (groupId) setNotice('相册已创建，原文件夹已变更，请重新归类');return created;}
    const next = { ...latest, groups: latest.groups.map((group) => group.id === groupId ?
      { ...group, projectIds: [...new Set([...(group.projectIds || []), album.id])] } : group) };
    snapshotRef.current = next;
    const saved = await saverRef.current.save(next);
    if (!saved && mountedRef.current && isCurrent()) setSaveError('相册已创建，但未能加入文件夹。请重新加载后将它整理进来，不要重复创建。');
    return created;
  };
  const availableToAdd = manualCollection ? enrichedAlbums.filter((album) => !album.groups.includes(currentGroup.id) && (
  !addQuery.trim() || album.name.toLowerCase().includes(addQuery.trim().toLowerCase()))) : [];
  const selectLocation = (folder, viewName = 'all') => {
    navigateDesktop(albumLibraryLocation(window.location.href, { folderId: folder,
      view: DESKTOP_VIEWS.has(viewName) ? viewName : undefined }));
    setDirectoryOpen(false);setJumpRequest(null);setActiveSection('desktop');
  };
  const selectGroup = (id) => selectLocation(id);
  const selectView = (id) => selectLocation('all', id);
  const jumpToSection = (id) => {
    selectLocation('all');
    setActiveSection(id);setJumpRequest({ id });
  };
  const addSharedAlbum = (album) => {
    if (!canOrganize) return;
    const existing = albums.find((item) => item.id === album.id);
    const currentGroups = existing?.groups || album.groups || [];
    setOrganizing({ ...album, isShared: true, groups: currentGroups });
    setChecked(currentGroups);setOrganizingNewFolder('');setOrganizingError('');
    // 已经在根级（没有任何文件夹）的共享相册，默认把「放在第一级」勾上。
    setOrganizingRoot(Boolean(existing?.isShared) && currentGroups.length === 0);
  };
  const saveOrganization = async () => {
    if (!organizing || !canOrganize || organizingBusy || !saverRef.current.canRetry()) return;
    if (!sharedAlbumIds.has(Number(organizing.id))) {setOrganizing(null);return;}
    const name = organizingRoot ? '' : organizingNewFolder.trim();
    const id = name ? `group-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` : null;
    const targets = organizingRoot ? [] : [...new Set([...checked, ...(id ? [id] : [])])];
    const existing = albums.find((album) => album.id === organizing.id);
    if (!existing && !targets.length && !organizingRoot) return;
    const nextGroups = id ? [...groups, { ...COLORS[groups.length % COLORS.length], id, name, parentId: null, kind: 'manual',
      createdBy: Number(userId), canEdit: true, layout: 'mosaic', symbol: 'grid', projectIds: [] }] : groups;
    const placed = { ...(existing || organizing), image: organizing.image ? resolveAssetUrl(organizing.image) : null, groups: targets };
    const nextAlbums = [...placedAlbums.filter((album) => album.id !== placed.id),
    ...(organizingRoot || targets.length ? [placed] : [])];
    // 共享相册放到第一级要单独记一份，否则刷新后没有落点。
    const nextRootAlbums = organizingRoot ? [...new Set([...sharedRootAlbums, Number(placed.id)])] :
      sharedRootAlbums.filter((id) => Number(id) !== Number(placed.id));
    const next = { ...snapshotRef.current, groups: groupsWithAlbumIds(nextGroups, nextAlbums) };
    next.preferences = { ...next.preferences, sharedRootAlbums: nextRootAlbums };
    setOrganizingBusy(true);setOrganizingError('');
    savingAlbumMoveRef.current = true;
    const saved = await saverRef.current.save(next);
    savingAlbumMoveRef.current = false;
    if (!mountedRef.current) return;
    setOrganizingBusy(false);
    if (!saved) {setOrganizingError('位置保存失败，请重试或重新加载');return;}
    setSharedRootAlbums(nextRootAlbums);setGroups(nextGroups);setAlbums(nextAlbums);
    setOrganizing(null);
    setNotice(organizingRoot ? '已放到小组空间顶层' : targets.length ? '已添加到文件夹' : '已从小组空间移除，仍可在共享中打开');
  };
  const savedSharedIds = albums.filter(album => album.isShared && (album.groups.length || sharedRootAlbums.includes(album.id))).map(album => album.id);
  const placeSharedFolder = (folder) => {
    setPlacingFolder({ folder, targetId: sharedFolderPlacement(folder.id) });
    setPlacingError('');
  };
  const saveSharedFolderLocation = async () => {
    if (!placingFolder || placingBusy || !saverRef.current.canRetry()) return;
    const { folder, targetId } = placingFolder;
    const atRoot = targetId === null;
    const intoFolder = targetId != null;
    if (!receivedFolders.some((item) => item.id === folder.id) ||
    intoFolder && !groups.some((group) => group.kind !== 'smart' && group.id === targetId)) {
      setPlacingError('共享或目标文件夹已不可用');return;
    }
    if (sharedFolderPlacement(folder.id) === targetId) return;
    const locations = { ...sharedFolderLocations };
    if (atRoot) delete locations[folder.id];
    else locations[folder.id] = targetId ?? null;
    const nextRootFolders = atRoot ? [...new Set([...sharedRootFolders, Number(folder.id)])] :
    sharedRootFolders.filter((id) => Number(id) !== Number(folder.id));
    const next = { ...snapshotRef.current, preferences: { ...snapshotRef.current.preferences, sharedFolderLocations: locations,
        sharedRootFolders: nextRootFolders } };
    setPlacingBusy(true);setPlacingError('');
    savingAlbumMoveRef.current = true;
    const saved = await saverRef.current.save(next);
    savingAlbumMoveRef.current = false;
    if (!mountedRef.current) return;
    setPlacingBusy(false);
    if (!saved) {
      setPlacingError('位置保存失败，请重试或重新加载');return;
    }
    setSharedFolderLocations(locations);setSharedRootFolders(nextRootFolders);
    if (intoFolder) setExpandedFolders(old => [...new Set([...old, ...folderPath(folderById(targetId, groups), groups).map(group => group.id)])]);
    setPlacingFolder(null);
    setNotice(atRoot ? '已放到小组空间顶层' : intoFolder ? '已放入文件夹' : '已从目录移除，仍可在共享中打开');
  };
  const draggedAlbum = albums.find((album) => album.id === draggedAlbumId);
  const draggedFolder = folderById(draggedFolderId, groups);
  const movingFolder = folderById(pendingFolderMove?.sourceId, groups);
  const moveDestination = folderById(pendingFolderMove?.targetId, groups);
  const activeFolderTarget = folderById(dropTargetId, groups);
  const activeMoveIssue = draggedFolder && dropTargetId !== null ? folderMoveIssue(draggedFolder.id, activeFolderTarget?.id || null, groups) : '';
  const movePathLabel = (target) => ['小组空间', ...folderPath(target, groups).map((group) => group.name)].join(' / ');
  const limitTarget = folderById(folderDepthLimit?.targetId, groups);
  const limitTargetDepth = folderDepthLimit ? folderPath(limitTarget, groups).length : 0;
  const limitResultDepth = limitTargetDepth + (folderDepthLimit?.sourceId ? folderBranchHeight(folderDepthLimit.sourceId, groups) : 1);
  const showFolderIssue = (issue, targetId, sourceId = null) => {
    if (issue !== FOLDER_DEPTH_LIMIT_MESSAGE) {setNotice(issue);return;}
    setNewGroup(false);setMovePicker(null);setDirectoryOpen(false);
    setFolderDepthLimit({ targetId, sourceId });
  };
  const requestFolderMove = (sourceId, targetId = null) => {
    if (!canEditFolder(folderById(sourceId, groups))) return;
    const issue = folderMoveIssue(sourceId, targetId, groups);
    if (issue) {showFolderIssue(issue, targetId, sourceId);return;}
    setDirectoryOpen(false);setMovePicker(null);setPendingFolderMove({ sourceId, targetId });
  };
  const confirmFolderMove = () => {
    if (!canEditFolder(movingFolder)) return;
    const issue = folderMoveIssue(pendingFolderMove?.sourceId, pendingFolderMove?.targetId, groups);
    if (issue) {setPendingFolderMove(null);showFolderIssue(issue, pendingFolderMove?.targetId, pendingFolderMove?.sourceId);return;}
    setGroups((old) => old.map((group) => group.id === movingFolder.id ? { ...group, parentId: pendingFolderMove.targetId } : group));
    setExpandedFolders((old) => [...new Set([...old, ...folderPath(moveDestination, groups).map((group) => group.id)])]);
    setPendingFolderMove(null);setNotice(`已将「${movingFolder.name}」移到${moveDestination ? `「${moveDestination.name}」` : '顶层'}`);
  };
  const dropAlbum = albums.find((album) => album.id === pendingDrop?.albumId);
  const dropGroup = folderById(pendingDrop?.groupId, groups);
  const pickedAlbum = albums.find(album => album.id === albumMovePicker?.albumId);
  const pinOptions = [...groups.map((group) => ({ key: `group:${group.id}`, name: group.name, type: group.kind === 'smart' ? '智能文件夹' : '文件夹' })),
  ...pinnableAlbums.map((album) => ({ key: `album:${album.id}`, name: album.name, type: album.isShared ? '共享相册' : '相册' })),
  ...receivedFolders.map((folder) => ({ key: `shared-folder:${folder.id}`, name: folder.albumName, type: '共享文件夹' }))];
  const pinOptionsByKey = new Map(pinOptions.map(item => [item.key, item]));
  const visiblePins = pins.filter((key) => pinOptionsByKey.has(key));
  const orderLists = { pins: visiblePins, collections: childFolders(currentGroup?.id, groups) };
  const orderSetters = { pins: next => setPins(old => replaceOrderedItems(old, next)),
    collections: next => setGroups(old => replaceOrderedItems(old, next)) };
  const orderNames = { pins: '我的置顶', collections: '文件夹' };
  const reorder = (list, sourceId, targetId, position) => {
    const next = reorderItems(orderLists[list], sourceId, targetId, position);
    if (next === orderLists[list]) return;
    orderSetters[list](next);setNotice(`已调整${orderNames[list]}顺序`);
  };
  const moveOne = (list, id, direction) => {
    const items = orderLists[list];
    const index = items.findIndex((item) => orderKey(item) === id);
    const target = items[index + direction];
    if (index >= 0 && target) reorder(list, id, orderKey(target), direction < 0 ? 'before' : 'after');
  };
  const clearGroupTarget = () => {
    if (dropTargetRef.current !== null) {dropTargetRef.current = null;setDropTargetId(null);}
  };
  const editableManualFolder = id => {
    const folder = folderById(id, groups);
    return folder?.kind !== 'smart' && canEditFolder(folder);
  };
  const canLeaveAlbumFolder = (album, sourceId) => Boolean(album && canOrganize && (sourceId
    ? album.groups.includes(sourceId) && editableManualFolder(sourceId) : album.groups.every(editableManualFolder)));
  const albumMembershipAfterMove = (album, sourceId, targetId) => {
    if (!canLeaveAlbumFolder(album, sourceId) || targetId && !editableManualFolder(targetId)) return null;
    const leaving = sourceId && targetId ? [sourceId] : album.groups;
    if (leaving.some(id => id !== targetId && !editableManualFolder(id))) return null;
    const next = [...new Set([...album.groups.filter(id => !leaving.includes(id)), ...(targetId ? [targetId] : [])])];
    return next.length === album.groups.length && next.every(id => album.groups.includes(id)) ? null : next;
  };
  const canMoveAlbum = (album, sourceId = null) => canLeaveAlbumFolder(album, sourceId) &&
    (Boolean(albumMembershipAfterMove(album, sourceId, null)) ||
      groups.some(group => albumMembershipAfterMove(album, sourceId, group.id)));
  const openAlbumMove = (album, sourceId = null) => {
    if (!canMoveAlbum(album, sourceId)) return;
    setAlbumMoveError('');
    setAlbumMovePicker({ albumId: album.id, sourceId });
  };
  const requestAlbumMove = (album, sourceId, groupId) => {
    if (!albumMembershipAfterMove(album, sourceId, groupId)) return;
    setDirectoryOpen(false);setAlbumMovePicker(null);setAlbumMoveError('');
    setPendingDrop({ albumId: album.id, sourceId, groupId });
  };
  const getAlbumDragProps = (album, sourceId = null) => ({
    draggable: true,
    'data-album-id': album.id,
    'data-album-dragging': draggedAlbumId === album.id,
    onDragStart: (event) => {
      event.stopPropagation();
      event.dataTransfer.setData(ALBUM_DRAG_TYPE, String(album.id));
      event.dataTransfer.setData('text/plain', album.name);
      draggedAlbumSourceRef.current = sourceId && album.groups.includes(sourceId) && editableManualFolder(sourceId) ? sourceId : null;
      event.dataTransfer.effectAllowed = 'move';
      draggedAlbumRef.current = album.id;setDraggedAlbumId(album.id);
    },
    onDragEnd: endAlbumDrag
  });
  const isAlbumDrag = (event) => draggedAlbumRef.current !== null && Array.from(event.dataTransfer.types).includes(ALBUM_DRAG_TYPE);
  const isFolderDrag = (event) => draggedFolderRef.current !== null && Array.from(event.dataTransfer.types).includes(FOLDER_DRAG_TYPE);
  const getFolderDragProps = (group) => !canEditFolder(group) ? {} : {
    draggable: true,
    'data-folder-dragging': draggedFolderId === group.id,
    onDragStart: (event) => {
      event.stopPropagation();
      event.dataTransfer.setData(FOLDER_DRAG_TYPE, group.id);
      event.dataTransfer.setData('text/plain', group.name);
      event.dataTransfer.effectAllowed = 'move';
      draggedFolderRef.current = group.id;setDraggedFolderId(group.id);
    },
    onDragEnd: endAlbumDrag
  };
  const hoverGroup = (event, group) => {
    const folderDrag = isFolderDrag(event);
    if (!folderDrag && group && (!canEditFolder(group) || group.kind === 'smart')) {event.dataTransfer.dropEffect = 'none';return;}
    if (!folderDrag && !isAlbumDrag(event)) return;
    const albumSource = draggedAlbumSourceRef.current;
    event.preventDefault();event.stopPropagation();
    clearSortTarget();
    const issue = folderDrag ? folderMoveIssue(draggedFolderRef.current, group?.id || null, groups) :
      !albumMembershipAfterMove(draggedAlbum, albumSource, group?.id || null);
    event.dataTransfer.dropEffect = issue ? 'none' : 'move';
    const id = group?.id || ROOT_DROP_ID;
    if (dropTargetRef.current !== id) {dropTargetRef.current = id;setDropTargetId(id);}
  };
  const getGroupDropProps = (group) => !canOrganize ? {} : {
    'data-collection-id': group?.id,
    'data-folder-drop': dropTargetId === (group?.id || ROOT_DROP_ID) && draggedFolder ? folderMoveIssue(draggedFolder.id, group?.id || null, groups) ? 'blocked' : 'ready' : undefined,
    onDragEnter: (event) => hoverGroup(event, group),
    onDragOver: (event) => hoverGroup(event, group),
    onDragLeave: (event) => {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      if (dropTargetRef.current === (group?.id || ROOT_DROP_ID)) {dropTargetRef.current = null;setDropTargetId(null);}
    },
    onDrop: (event) => {
      if (isFolderDrag(event)) {
        event.preventDefault();event.stopPropagation();
        const sourceId = draggedFolderRef.current;
        const matchesSource = event.dataTransfer.getData(FOLDER_DRAG_TYPE) === sourceId;
        endAlbumDrag();
        if (matchesSource) requestFolderMove(sourceId, group?.id || null);
        return;
      }
      if (!isAlbumDrag(event) || group && !editableManualFolder(group.id)) return;
      const sourceId = draggedAlbumSourceRef.current;
      event.preventDefault();event.stopPropagation();
      const albumId = draggedAlbumRef.current;
      const matchesSource = event.dataTransfer.getData(ALBUM_DRAG_TYPE) === String(albumId);
      endAlbumDrag();
      if (!matchesSource) return;
      requestAlbumMove(albums.find(album => album.id === albumId), sourceId, group?.id || null);
    }
  };
  const getSortDragProps = (list, id, album) =>
    handleProps(list, id, album && getAlbumDragProps(album), endAlbumDrag, moveOne);
  const getSortDropProps = (list, id, group) =>
    rowProps(list, id, group && getGroupDropProps(group));
  const getSortListProps = list => listProps(list, {
    folderDrop(event, groupId) {
      if (!canOrganize || !isAlbumDrag(event)) return null;
      const group = folderById(groupId, groups);
      return group && getGroupDropProps(group);
    },
    clearFolder: clearGroupTarget, onEnd: endAlbumDrag, reorder
  });
  const confirmAlbumMove = async (album, sourceId, targetId) => {
    if (targetId === undefined || savingAlbumMoveRef.current || !saverRef.current.canRetry()) return;
    const nextMemberships = albumMembershipAfterMove(album, sourceId, targetId);
    if (!nextMemberships) return;
    const nextSharedRoots = !album.isShared ? undefined : targetId
      ? sharedRootAlbums.filter(id => Number(id) !== album.id)
      : [...new Set([...sharedRootAlbums, album.id])];
    const saved = await saveAlbumMemberships(
      items => items.map(item => item.id === album.id ? { ...item, groups: nextMemberships } : item), nextSharedRoots);
    if (!mountedRef.current) return;
    if (!saved) {setAlbumMoveError('移动未保存，请重试或重新加载。');return;}
    setAlbumMovePicker(null);setPendingDrop(null);
    const target = folderById(targetId, groups);
    setNotice(`已移到${target ? `「${target.name}」` : '小组空间顶层'}`);
  };
  const myColors = colorsByUser[userId] || {};
  const editAppearance = (group) => setAppearance({ groupId: group.id, userId, color: myColors[group.id] || DEFAULT_COLLECTION_COLOR });
  const appearanceGroup = appearance?.userId === userId ? folderById(appearance.groupId, groups) : null;
  const saveAppearance = () => {
    if (!appearanceGroup) return;
    setColorsByUser((old) => {
      const colors = { ...old[userId] };
      if (appearance.color === DEFAULT_COLLECTION_COLOR) delete colors[appearance.groupId];else
      colors[appearance.groupId] = appearance.color;
      return { ...old, [userId]: colors };
    });
    setAppearance(null);setNotice('已更新我的文件夹外观');
  };
  const togglePin = (key) => setPins((old) => old.includes(key) ? old.filter((item) => item !== key) : [...old, key]);
  const search = async (text) => {
    const submission = ++searchSubmissionRef.current;
    const location = selected;
    if (!text.trim()) {setQuery('');return;}
    // Folder membership may have just changed; search the saved server snapshot.
    if (currentGroup && !(await saverRef.current.save(snapshotRef.current))) return;
    if (!mountedRef.current || submission !== searchSubmissionRef.current || locationRef.current !== location) return;
    setQuery(text.trim());setSearchRun((value) => value + 1);
  };
  const searchRef = React.useRef(search);
  searchRef.current = search;
  React.useEffect(() => {
    if (searchRequest && searchRequest.folderId === selected) void searchRef.current(searchRequest.q);
  }, [searchRequest, selected]);
  const beginCreation = (parentId = null, initialType = 'album') => {
    if (!canOrganize) return;
    const parent = folderById(parentId, groups);
    if (parentId && !parent) return;
    if (initialType === 'folder' && folderPath(parent, groups).length >= MAX_FOLDER_DEPTH) {showFolderIssue(FOLDER_DEPTH_LIMIT_MESSAGE, parentId);return;}
    pendingCreatedFolderRef.current = null;
    setDirectoryOpen(false);setCollectionToolsOpen(false);
    setCreatingInGroup({ id: parentId, name: parent?.name || '小组空间', initialType,
      allowAlbum: canCreateAlbum && (!parent || canEditFolder(parent)) && parent?.kind !== 'smart' });
    setCreationOpen(true);
  };
  const beginCreateGroup = (parentId = null) => beginCreation(parentId, 'folder');
  const createFolderInCollection = async ({ name }) => {
    const parentId = creatingInGroup?.id || null;
    const latest = snapshotRef.current;
    const parent = folderById(parentId, latest.groups);
    const failure = userMessage => Object.assign(new Error(userMessage), { userMessage });
    if (!canOrganize) throw failure('没有新建文件夹的权限');
    if (parentId && !parent) throw failure('原文件夹已变更，请重新选择位置');
    if (folderPath(parent, latest.groups).length >= MAX_FOLDER_DEPTH) throw failure(FOLDER_DEPTH_LIMIT_MESSAGE);
    const trimmed = String(name || '').trim();
    if (!trimmed || trimmed.length > 80) throw failure('文件夹名称需为 1 至 80 个字符');
    // Reuse the pending ID after a failed save so retry cannot create a duplicate.
    const id = pendingCreatedFolderRef.current || `group-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    pendingCreatedFolderRef.current = id;
    const existing = folderById(id, latest.groups);
    const folder = { ...(existing || { id, parentId, createdBy: Number(userId), canEdit: true,
        ...COLORS[latest.groups.length % COLORS.length], layout: 'mosaic', symbol: 'grid', projectIds: [] }), name: trimmed };
    const nextGroups = existing ? latest.groups.map((group) => group.id === id ? folder : group) : [...latest.groups, folder];
    const next = { ...latest, groups: nextGroups };
    // Publish only after the save receipt. A cancelled draft must not join a later autosave.
    creatingFolderWriteRef.current = true;
    try {
      if (!(await saverRef.current.save(next))) {
        throw failure(saverRef.current.canRetry()
          ? '文件夹尚未保存，名称已保留。请再次点击「创建文件夹」重试。'
          : '文件夹尚未保存，名称已保留。请复制名称，重新加载小组空间后再操作。');
      }
      if (mountedRef.current) {
        snapshotRef.current = next;
        setGroups(nextGroups);
        pendingCreatedFolderRef.current = null;
        selectGroup(id);
      }
      return folder;
    } finally {
      creatingFolderWriteRef.current = false;
    }
  };
  const createGroup = () => {
    if (!groupName.trim() || !canEditFolder(editingGroup)) return;
    setGroups((old) => old.map((group) => group.id === editingGroup.id ? { ...group, name: groupName.trim() } : group));
    setNewGroup(false);setEditingGroup(null);
  };
  const requestSelectionDelete = () => {
    if (!canDeleteSelection || deletingRef.current) return;
    setDeletingError('');
    if (selectedFolders.length === 1 && !selectedAlbums.length) {setDeletingGroup(selectedFolders[0]);return;}
    setDeletingSelection({ albums: selectedAlbums.map((album) => ({ id: album.id, name: album.name })),
      folders: selectedFolders.map((group) => ({ id: group.id, name: group.name })) });
  };
  const requestAlbumDelete = (album) => {
    if (!canDeleteAlbum(album) || deletingRef.current) return;
    setDeletingError('');
    setDeletingSelection({ albums: [{ id: album.id, name: album.name }], folders: [] });
  };
  const persistDeletion = async (albumIds, folderIds) => {
    const deletedAlbums = new Set(albumIds),deletedFolders = new Set(folderIds);
    const latest = snapshotRef.current;
    const albumGroups = latest.groups.map((group) => ({ ...group,
      projectIds: (group.projectIds || []).filter((id) => !deletedAlbums.has(id)) }));
    const albumPreferences = { ...latest.preferences,
      pins: latest.preferences.pins.filter((key) => !(key.startsWith('album:') && deletedAlbums.has(Number(key.slice(6))))),
      recentItems: (latest.preferences.recentItems || []).filter((item) => !deletedAlbums.has(item.id)) };
    const albumSnapshot = { groups: albumGroups, preferences: albumPreferences };
    // Successful DELETEs cannot be rolled back, even if the desktop save fails.
    if (deletedAlbums.size) {
      snapshotRef.current = albumSnapshot;
      setGroups(albumGroups);setPins(albumPreferences.pins);setRecentItems(albumPreferences.recentItems);
      setAlbums((old) => old.filter((album) => !deletedAlbums.has(album.id)));
      setSelectedAlbumIds((old) => old.filter((id) => !deletedAlbums.has(id)));
    }
    const nextGroups = removeDesktopFolders(albumGroups, folderIds);
    const preferences = { ...albumPreferences,
      pins: albumPreferences.pins.filter((key) => !(key.startsWith('group:') && deletedFolders.has(key.slice(6)))),
      sharedFolderLocations: Object.fromEntries(Object.entries(albumPreferences.sharedFolderLocations).filter(([, id]) => !deletedFolders.has(id)))
    };
    const next = { groups: nextGroups, preferences };
    const saved = await saverRef.current.save(next);
    if (!saved || !deletedFolders.size) return saved;
    // Folder removal and selection changes are committed only after persistence.
    snapshotRef.current = next;
    setGroups(nextGroups);setPins(preferences.pins);setRecentItems(preferences.recentItems);
    setSharedFolderLocations(preferences.sharedFolderLocations);
    setAlbums((old) => old.
    map((album) => ({ ...album, groups: album.groups.filter((id) => !deletedFolders.has(id)) })).
    filter((album) => !album.isShared || album.groups.length));
    setSelectedFolderIds((old) => old.filter((id) => !deletedFolders.has(id)));
    if (deletedFolders.has(selected)) selectGroup('all');
    return true;
  };
  const confirmSelectionDelete = async (selection = deletingSelection) => {
    if (!selection || deletingRef.current || !canDeleteFolders) return;
    const candidates = selection.albums.map((item) => albums.find((album) => album.id === item.id));
    if (candidates.some((album) => !album || !canDeleteAlbum(album))) {setDeletingError('所选内容不可删除，请重新选择');return;}
    deletingRef.current = true;setDeletingBusy(true);setDeletingError('');
    const removed = [];
    let deletionApplied = false;
    try {
      if (!(await saverRef.current.save(snapshotRef.current))) throw new Error('请先重试保存或重新加载，再删除所选内容');
      for (const album of candidates) {
        await deleteProject(album.id, { headers: scopeHeaders });
        removed.push(album.id);
      }
      deletionApplied = true;
      const saved = await persistDeletion(removed, selection.folders.map((group) => group.id));
      if (!saved) throw new Error('删除结果尚未完全保存，请重试保存或重新加载；已删除的相册不会重复删除');
      setDeletingSelection(null);setDeletingGroup(null);setNotice('已删除所选内容');
    } catch (error) {
      if (removed.length) {
        // A partial album failure must not delete any selected folder.
        if (!deletionApplied) await persistDeletion(removed, []);
        setDeletingSelection((old) => old && { ...old, albums: old.albums.filter((album) => !removed.includes(album.id)) });
      }
      if (mountedRef.current) setDeletingError(error?.message || '删除失败，请重试');
    } finally {deletingRef.current = false;if (mountedRef.current) setDeletingBusy(false);}
  };
  const gridFilterKey = JSON.stringify([sort?.key, sort?.order, timeSort]);
  const gridFilterRef = React.useRef({ entryKey: route.entry.key, filter: gridFilterKey });
  React.useEffect(() => {
    // 恢复进来的历史条目自己持有分页位置；只有本条目内改了筛选才回到第一页。
    if (gridFilterRef.current.entryKey === route.entry.key && gridFilterRef.current.filter !== gridFilterKey) setGridPage(1);
    gridFilterRef.current = { entryKey: route.entry.key, filter: gridFilterKey };
  }, [route.entry.key, gridFilterKey, setGridPage]);
  const liveImportStatuses = useProjectImportStatuses(visibleGridAlbums,
    { userId, unitId: initial.scope?.unitId });
  const shareAlbum = onShare ? (album) => onShare({ id: album.id, title: album.name, unitId: initial.scope.unitId }) : undefined;
  const shareFolder = onShare ? async (group) => {
    if (!(await saverRef.current.save(snapshotRef.current))) return;
    onShare({ id: group.id, title: group.name, kind: 'folder', unitId: initial.scope.unitId });
  } : undefined;
  const grid = () => gridAlbums.length ? <div className="acp-albums">{pageAlbums.map((album) => <AlbumCard key={album.id} album={album} groups={currentGroup ? [] : groups} onShare={shareAlbum}
    onOpen={setOpened}
    onMove={canMoveAlbum(album, manualCollection ? currentGroup.id : null) ? item => openAlbumMove(item, manualCollection ? currentGroup.id : null) : undefined}
    pinned={pins.includes(`album:${album.id}`)} onPin={togglePin}
    dragProps={selectingAlbums ? { 'data-album-id': album.id } : getAlbumDragProps(album, manualCollection ? currentGroup.id : null)}
    selecting={selectingAlbums} selected={selectedAlbumSet.has(album.id)} onToggle={toggleAlbumSelection}
    onDelete={canDeleteAlbum(album) ? requestAlbumDelete : undefined}
    importStatus={liveImportStatuses[album.id]} previewScope={initial.scope} />)}{pageAlbums.length < gridAlbums.length && <div className="desktop-load-more"><Button onClick={() => setGridPage((page) => page + 1)}>加载更多</Button></div>}</div> : <p className="acp-empty">这里还没有相册</p>;
  const collection = (group) => <CollectionCard key={group.id} sharedChildCount={sharesByParent.get(group.id)?.length} group={folderById(group.id, displayGroups) || group} groups={displayGroups} albums={enrichedAlbums} onSelect={selectGroup} onOpen={setOpened}
  selecting={selectingAlbums} selected={selectedFolderSet.has(group.id)} onToggle={toggleFolderSelection}
  onShare={group.kind === 'smart' ? undefined : shareFolder}
  onMove={canEditFolder(group) ? (group) => setMovePicker({ sourceId: group.id }) : undefined}
  getFolderDragProps={getFolderDragProps} folderColors={myColors}
  onManage={canEditFolder(group) ? (group) => {setEditingGroup(group);setGroupName(group.name);setNewGroup(true);} : undefined}
  pinned={pins.includes(`group:${group.id}`)} onPin={togglePin} onAppearance={editAppearance} surfaceColor={myColors[group.id] || DEFAULT_COLLECTION_COLOR}
  getAlbumDragProps={selectingAlbums ? undefined : album => getAlbumDragProps(album, group.id)} dropProps={selectingAlbums ? {} : getSortDropProps('collections', group.id, group)}
  sortDragProps={selectingAlbums ? {} : getFolderDragProps(group)} dropActive={dropTargetId === group.id} isAlbumDragging={selectingAlbums || draggedAlbumId !== null || draggedFolderId !== null || Boolean(sortSource)}
  dropMessage={draggedFolder ? folderMoveIssue(draggedFolder.id, group.id, groups) || `松手移入「${group.name}」`
    : albumMembershipAfterMove(draggedAlbum, draggedAlbumSourceRef.current, group.id) ? `移到「${group.name}」` : '无法移到此文件夹'} />;
  const sharedCollection = folder => {
    const copy = copies.get(folder.id);
    const pinKey = copy ? 'group:' + copy.id : 'shared-folder:' + folder.id;
    const move = copy ? () => setMovePicker({ sourceId: copy.id }) : () => placeSharedFolder(folder);
    return <CollectionCard key={'shared-folder:' + folder.id}
    group={{ id: pinKey, name: folder.albumName, sharing: receivedFolderSharing(folder), shareMeta: sharedView ? shareSource(folder) : '' }}
    summary={sharedFolderSummary(folder)}
    onSelect={() => copy ? selectGroup(copy.id) : onOpenSharedFolder?.(folder.id)}
    pinned={pins.includes(pinKey)} onPin={() => togglePin(pinKey)}
    onMove={!copy || canEditFolder(copy) ? move : undefined}
    moveLabel={copy || placements.has(folder.id) ? '移动到…' : '添加到小组空间…'} />;
  };
  const visibleRootShares = home && !selectingAlbums ? sharesByParent.get(null) || [] : [];
  const hasSubfolders = childGroups.length + locatedSharedFolders.length > 0;
  const rootFolderCount = libraryGroups.length + visibleRootShares.length;
  React.useEffect(() => {
    if (activeSection === 'pins' && !visiblePins.length) {
      setActiveSection('desktop');setJumpRequest(null);
    }
  }, [activeSection, visiblePins.length, setJumpRequest]);
  const receivedCount = receivedAlbums.length + receivedFolders.length;
  const directory = <AlbumDirectory onOpenShares={() => selectView('shared')} scrollRef={restoreDirectoryScroll}
  sharesByParent={sharesByParent} onOpenSharedFolder={id => {setDirectoryOpen(false);onOpenSharedFolder?.(id);}}
  sharesCount={receivedCount} groups={groups} albums={albums} showPins={visiblePins.length > 0} selected={selected} view={view} isDesktop={home} activeSection={activeSection}
  onView={selectView} onJump={jumpToSection} onSelect={selectGroup} workspaceName={workspaceName} organizationName={organizationName} canOrganize={canOrganize}
  onCreate={() => beginCreateGroup(null)} getGroupDropProps={getGroupDropProps} dropTargetId={dropTargetId}
  getFolderDragProps={getFolderDragProps} expandedFolders={expandedFolders} onToggleFolder={(id) => setExpandedFolders((old) => old.includes(id) ? old.filter((value) => value !== id) : [...old, id])}
  desktopExpanded={desktopExpanded} onToggleDesktop={() => setDesktopExpanded((value) => !value)} />;
  const searchText = query.toLowerCase();
  const searchFolders = query ? groups.filter((group) => group.name.toLowerCase().includes(searchText) && (
  !currentGroup || group.id !== currentGroup.id && folderPath(group, groups).some((parent) => parent.id === currentGroup.id))) : [];
  const searchShares = query ? receivedFolders.filter(folder => placements.has(folder.id) &&
    folder.albumName?.toLowerCase().includes(searchText) && (!currentGroup ||
      folderPath(folderById(placements.get(folder.id), groups), groups).some(parent => parent.id === currentGroup.id))) : [];
  const searchAlbums = query && currentGroup ? treeAlbums(currentGroup, filtered, groups) : filtered;
  const resourcePath = path => {
    const scopeIndex = currentGroup ? path.findIndex(group => group.id === currentGroup.id) : -1;
    if (scopeIndex >= 0) return path.slice(scopeIndex + 1).map(group => group.name).join(' / ') || '本层';
    return ['小组空间', ...path.map(group => group.name)].join(' / ');
  };
  const photoResults = query ? <ScopedPhotoSearch key={`${selected}-${query}-${searchRun}`} query={query}
  folder={currentGroup} scopeName={workspaceName} unitId={initial.scope?.unitId} onOpen={setOpened}>
    {(searchFolders.length > 0 || searchShares.length > 0 || searchAlbums.length > 0) && <section className="acp-resource-results" aria-label="匹配的相册与文件夹">
      <h2>相册与文件夹</h2>
      <div className="scoped-search-resources">
        {searchFolders.map(group => <ResourceResult key={`folder:${group.id}`} Icon={IconGridView} kind="文件夹" name={group.name}
          location={resourcePath(folderPath(group, groups).slice(0, -1))} onOpen={() => selectGroup(group.id)} />)}
        {searchShares.map(folder => <ResourceResult key={'shared-folder:' + folder.id} Icon={IconShare} kind="共享文件夹"
          name={folder.albumName} location={resourcePath(folderPath(folderById(placements.get(folder.id), groups), groups))}
          onOpen={() => onOpenSharedFolder?.(folder.id)} />)}
        {searchAlbums.map(album => {
          const paths = album.groups.map(id => folderPath(folderById(id, groups), groups));
          const locations = currentGroup ? paths.filter(path => path.some(group => group.id === currentGroup.id)) : paths;
          return <ResourceResult key={`album:${album.id}`} Icon={IconSimilarStack} kind="相册" name={album.name}
            location={locations.length ? locations.map(resourcePath).join('；') : '小组空间'} onOpen={() => setOpened(album)} />;
        })}
      </div>
    </section>}
  </ScopedPhotoSearch> : null;
  const [shareTab, setShareTab] = useNavigationState('shareTab', 'received');
  const [sentShares, refreshSent] = useShareRecords(sharedView && !sharingOpen ? sentRecords : null,
    `${userId}/${initial.scope?.organizationId}/${initial.scope?.unitId}`);
  const sentAlbums = React.useMemo(() => aggregateSentAlbums(sentShares?.albums), [sentShares]);
  const sentCount = sentShares && !sentShares.failed.length ? sentAlbums.length + sentShares.folders.length : null;
  const shareCount = shareTab === 'sent' ? sentCount : receivedCount;
  const dockInactive = Boolean(creatingInGroup || addingAlbums || editingAlbum || deletingGroup || deletingSelection ||
  newGroup || directoryOpen || removingAlbums || appearance || pinsModal || orderModal ||
  organizing || albumMovePicker || placingFolder || movePicker || pendingDrop || pendingFolderMove || folderDepthLimit || sharingOpen);
  const canCreateHere = canOrganize;
  const deletingOneAlbum = deletingSelection?.albums.length === 1 && !deletingSelection.folders.length;

  if (unavailableFolder) return <section className="album-desktop">
    <div className="desktop-save-error" role="alert"><span>文件夹已移除或无权访问</span>
      <Button onClick={() => selectGroup('all')}>返回小组空间</Button>
    </div>
  </section>;

  const selectionActions = [];
  if (selectingAlbums && selectableCount > 0) {
    const allSelected = selectedCount === selectableCount;
    selectionActions.push({ key: 'all', label: allSelected ? '取消全选' : '全选', compactLabel: allSelected ? '清除' : undefined, onClick: () => {
      setSelectedAlbumIds(allSelected ? [] : visibleAlbumItems.map(album => album.id));
      setSelectedFolderIds(allSelected ? [] : visibleFolderItems.map(group => group.id));
    } });
    if (selectedCount > 0) {
      const keys = [...selectedAlbums.map(album => `album:${album.id}`), ...selectedFolders.map(group => `group:${group.id}`)];
      const allPinned = keys.every(key => pins.includes(key));
      selectionActions.push({ key: 'pin', label: allPinned ? '取消置顶' : '置顶', icon: <IconStar fill={allPinned ? 'currentColor' : 'none'} aria-hidden="true" />,
        onClick: () => setPins(old => keys.every(key => old.includes(key)) ? old.filter(key => !keys.includes(key)) : [...new Set([...old, ...keys])]) });
      if (canEditAlbum && selectedCount === 1 && selectedAlbums.length === 1 && canEditAlbumInfo(selectedAlbums[0])) {
        selectionActions.push({ key: 'edit', label: '编辑', icon: <IconEditStroked aria-hidden="true" />,
          onClick: () => setEditingAlbum(selectedAlbums[0]) });
      }
      if (canEditFolder(currentGroup) && manualCollection && selectedAlbums.length && !selectedFolders.length) {
        selectionActions.push({ key: 'remove', label: '移出', ariaLabel: '移出文件夹', icon: <IconClose aria-hidden="true" />,
          onClick: () => {setAlbumMoveError('');setRemovingAlbums(true);} });
      }
      if (canDeleteSelection) {
        selectionActions.push({ key: 'delete', label: '删除', ariaLabel: '删除所选内容', icon: <IconTrash aria-hidden="true" />,
          onClick: requestSelectionDelete, disabled: deletingBusy, danger: true });
      }
    }
  }

  return <div className={`album-desktop acp-page acp-smart-page acp-layout-sidebar acp-refined acp-folders has-collection-toolbar${columnBrowsing ? ' acp-column-mode' : ''}${draggedFolderId ? ' is-dragging-folder' : ''}${draggedAlbumId !== null ? ' is-dragging-album' : ''}${sortSource ? ' is-sorting' : ''}`}>
    <div className="acp-workspace">
      {!columnBrowsing && !narrowDirectory && <aside className="acp-sidebar">
        {!directoryOpen && <div className="acp-sidebar-directory" data-glass="readable">{directory}</div>}
      </aside>}
      <main className={home ? "acp-main is-workspace-home" : "acp-main"} ref={mainRef} id="desktop" data-desktop-section="desktop">
        {!columnBrowsing && <>
          {currentGroup && <FolderBreadcrumb path={currentPath} ancestorsOnly onSelect={selectGroup} getDropProps={getGroupDropProps}
            className="acp-folder-breadcrumb acp-library-path" />}
          <div className={`acp-page-heading${currentGroup ? ' acp-current-folder-heading' : sharedView ? ' acp-shared-heading' : ''}`}><div className="acp-folder-heading-copy">{!currentGroup && <div className="acp-breadcrumb">{workspaceName} <span>/</span> 素材库</div>}
          <h1 {...(currentGroup ? { ...getGroupDropProps(currentGroup), 'aria-current': 'location' } : {})}>{sharedView && !query ? '共享' : currentGroup?.name || (query ? '搜索结果' : view === 'unfiled' ? '未归类' : '小组空间')}<span>{sharedView && !query ?
                  (shareCount == null ? '' : shareCount + ' 项') :
                  currentGroup ? `${directFolderAlbums(currentGroup, albums).length} 个相册` : `${view === 'unfiled' ? filtered.length : albums.length} 个相册`}</span></h1></div>
          <div className="acp-heading-actions">{home && receivedCount > 0 && <button type="button" className="acp-shared-entry" onClick={() => selectView('shared')}>查看共享</button>}{!sharedView && <GalleryGlassSelect className="acp-time-sort" ariaLabel="按活动日期排序" placeholder="按活动日期排序" value={timeSort} options={TIME_SORT_OPTIONS} onChange={setTimeSort} />}{currentGroup && <CardActionMenu name={currentGroup.name} subject="文件夹" triggerLabel="文件夹功能"
            triggerClass="acp-heading-menu" open={collectionToolsOpen} setOpen={setCollectionToolsOpen} actions={[
              shareFolder && currentGroup.kind !== 'smart' && { label: '共享文件夹', Icon: IconShare, select: () => shareFolder(currentGroup) },
              canEditFolder(currentGroup) && manualCollection && { label: '添加已有相册', Icon: IconSimilarStack, select: openAddAlbums },
              canEditAlbum && { label: '编辑所选相册', Icon: IconEditStroked,
                disabled: selectedAlbums.length !== 1 || !canEditAlbumInfo(selectedAlbums[0]), select: () => setEditingAlbum(selectedAlbums[0]) },
              canEditFolder(currentGroup) && { label: '编辑文件夹', Icon: IconListView, select: editCollection },
              { label: '我的外观', Icon: IconSliders, select: () => editAppearance(currentGroup) },
              { label: pins.includes(`group:${currentGroup.id}`) ? '取消置顶文件夹' : '置顶文件夹', Icon: IconStar,
                checked: pins.includes(`group:${currentGroup.id}`), select: () => togglePin(`group:${currentGroup.id}`) },
            ]} />}<button className="acp-icon desktop-directory-trigger" title="相册目录" aria-label="打开相册目录" onClick={() => setDirectoryOpen(true)}><IconListView /></button></div></div>
        {currentGroup && <AlbumSharingStatus folderId={currentGroup.id} unitId={initial.scope.unitId} suspended={sharingOpen}
          knownSharing={initial.sharingStatuses ? initial.sharingStatuses.folders?.[currentGroup.id] || null : undefined} />}
        </>}
        {saveError && <div className="desktop-save-error" role="alert">{saveError}{saverRef.current.canRetry() && <Button onClick={() => saverRef.current.save(snapshotRef.current)}>重试保存</Button>}<Button onClick={onReload}>重新加载</Button></div>}
        <span className="desktop-save-status" role="status">{saveStatus === 'saving' ? '正在保存…' : saveStatus === 'error' ? '未保存' : ''}</span>
        <div className="acp-content" key={columnBrowsing ? 'columns' : `${selected}-${view}`}>
          {columnBrowsing ? <FolderColumns footer={footer} groups={displayGroups} albums={enrichedAlbums} sharedAlbums={initial.sharedAlbums} savedSharedIds={savedSharedIds}
          creationInDock selecting={selectingAlbums} selectedAlbumIds={selectedAlbums.map((album) => album.id)} selectedFolderIds={selectedFolders.map((group) => group.id)}
          selectableAlbumIds={visibleAlbumItems.map((album) => album.id)} selectableFolderIds={visibleFolderItems.map((group) => group.id)}
          onToggleAlbum={toggleAlbumSelection} onToggleFolder={toggleFolderSelection}
          sharedFolders={receivedFolders} sharesByParent={sharesByParent} onPlaceSharedFolder={placeSharedFolder}
          onOpenSharedFolder={onOpenSharedFolder} onShareAlbum={shareAlbum} onShareFolder={shareFolder}
          onAddSharedAlbum={canOrganize ? addSharedAlbum : undefined} path={currentPath} onSelect={selectGroup} onOpen={setOpened}
          onCreate={beginCreateGroup} onCreateAlbum={canCreateAlbum ? (parent) => beginCreation(parent?.id || null) : undefined}
          onPin={togglePin} pins={visiblePins} onAppearance={editAppearance} onMove={(group) => setMovePicker({ sourceId: group.id })}
          onEditFolder={(group) => {if (!canEditFolder(group)) return;setEditingGroup(group);setGroupName(group.name);setNewGroup(true);}} onEditAlbum={canEditAlbum ? (album) => {if (canEditAlbumInfo(album)) setEditingAlbum(album);} : undefined}
          onMoveAlbum={openAlbumMove} canMoveAlbum={canMoveAlbum} onOrder={() => setOrderModal('collections')} colors={myColors} getFolderDragProps={getFolderDragProps}
          getAlbumDragProps={getAlbumDragProps} getGroupDropProps={getGroupDropProps} dropTargetId={dropTargetId} maxDepth={MAX_FOLDER_DEPTH}
          query={query} searchResults={photoResults}
          searchAlbums={filtered} view={view} onView={selectView} onManagePins={() => setPinsModal(true)} workspaceName={workspaceName} canOrganize={canOrganize}
          canEditFolder={canEditFolder} canEditAlbum={canEditAlbumInfo} canReorderFolders={canDeleteFolders}
          canDeleteAlbum={canDeleteAlbum} onDeleteAlbum={requestAlbumDelete} /> : query ? photoResults : sharedView ? <>
            <div className="shared-tabs" role="tablist" aria-label="共享方向" data-glass-host=""
              onKeyDown={event => {
                if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                event.preventDefault();
                const tabs = [...event.currentTarget.querySelectorAll('[role="tab"]')];
                const current = tabs.indexOf(event.target);
                const step = event.key === 'ArrowRight' ? 1 : -1;
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
                  : (current + step + tabs.length) % tabs.length;
                tabs[next].focus();
                setShareTab(tabs[next].dataset.glassOption);
              }}>
              <GlassLens value={shareTab} />
              {[
                { id: 'received', label: '分享给我的', count: receivedCount },
                { id: 'sent', label: '我分享的', count: sentCount },
              ].map(tab => {
                const active = shareTab === tab.id;
                return <button key={tab.id} type="button" role="tab" id={`${sharePanelId}-${tab.id}`}
                  aria-selected={active} aria-controls={sharePanelId} tabIndex={active ? 0 : -1}
                  data-glass-option={tab.id} className={active ? 'is-active' : ''} onClick={() => setShareTab(tab.id)}>
                  {active && <span aria-hidden="true" data-glass-highlight="" />}
                  <span>{tab.label}</span>{tab.count != null && <small>{tab.count}</small>}
                </button>;
              })}
            </div>
            {shareTab === 'received' ? <div className="shared-received-block" role="tabpanel" id={sharePanelId}
              aria-labelledby={`${sharePanelId}-received`}>
              {receivedAlbums.length > 0 ? <section className="acp-section" id="shared-incoming-albums">
                <div className="acp-section-heading"><h2>相册 <small>{receivedAlbums.length}</small></h2></div>
                <div className="acp-section-content"><div className="acp-albums">
                  {receivedAlbums.map((album) => {
                    const placed = enrichedAlbums.find(item => item.id === album.id);
                    return <AlbumCard key={album.id} album={placed || { ...album, groups: [], isShared: true }} groups={[]} onOpen={setOpened}
                    onPin={togglePin} pinned={pins.includes('album:' + album.id)}
                    onPlace={canOrganize && (!placed || placed.isShared) ? addSharedAlbum : undefined}
                    placed={Boolean(placed)} onMove={placed && !placed.isShared && canMoveAlbum(placed) ? openAlbumMove : undefined}
                    previewScope={initial.scope} shareMeta={shareSource(album)} />;
                  })}
                </div></div>
              </section> : null}
              {receivedFolders.length > 0 ? <section className="acp-collections-section" id="shared-incoming-folders">
                <div className="acp-section-heading"><h2>文件夹 <small>{receivedFolders.length}</small></h2></div>
                <div className="acp-all-collections">{receivedFolders.map(sharedCollection)}</div>
              </section> : null}
              {!receivedCount ?
              <p className="acp-empty">还没有人分享给你</p> : null}
            </div> : <div className="shared-sent-block" role="tabpanel" id={sharePanelId} aria-labelledby={`${sharePanelId}-sent`}>
              {sentShares?.folders.length ? <div className="acp-all-collections">{sentShares.folders.map((folder) => {
                  const sharedGroup = { shareMeta: '分享给 ' + (folder.targetUserName || folder.targetUnitName || '其他小组'), id: `sent-folder-${folder.id}`, name: folder.albumName, parentId: null };
                  const original = folderById(String(folder.folderId), displayGroups);
                  return <div className="shared-folder-slot" key={folder.id}><CollectionCard group={sharedGroup}
                    summary={sharedFolderSummary(folder)}
                    pinned={Boolean(original && pins.includes(`group:${original.id}`))}
                    onPin={original ? () => togglePin(`group:${original.id}`) : undefined}
                    onSelect={() => original ? selectGroup(original.id) : setNotice('源文件夹已移除或当前账号无法查看')}
                    onMove={original && canEditFolder(original) ? () => setMovePicker({ sourceId: original.id }) : undefined}
                    moveLabel="移动到…" /></div>;
                })}</div> : null}
              {sentShares?.albums.length ? <div className="acp-section-content"><div className="acp-albums">
                {sentAlbums.map((item) => {
                    const owned = enrichedAlbums.find((album) => Number(album.id) === Number(item.album.id));
                    return <AlbumCard key={item.album.id} album={owned || item.album} groups={owned ? groups : []}
                    onOpen={setOpened} shareMeta={item.meta} onPin={owned ? togglePin : undefined}
                    pinned={pins.includes(`album:${item.album.id}`)}
                    onMove={owned && canOrganize ? openAlbumMove : undefined} previewScope={initial.scope} />;
                  })}
              </div></div> : null}
              <ShareRecordStatus records={sentShares} onRetry={refreshSent} desktop
                emptyText={sentCount === 0 && '你还没有把文件分享给其他小组'} />
            </div>}
          </> : home ? <>
            {visiblePins.length > 0 && <section className="acp-pins-section" id="desktop-pins" data-desktop-section="pins"><span className="acp-section-spotlight" aria-hidden="true" /><div className="acp-section-heading"><div className="acp-section-name"><h2>我的置顶</h2><span className="acp-personal-label">仅自己可见</span></div></div>
              <div {...selectingAlbums ? {} : getSortListProps('pins')} className="acp-shortcuts-grid acp-pins-grid">{visiblePins.map((key) => {
                  const [type, id] = key.split(':');
                  if (type === 'group') {const group = folderById(id, displayGroups);return group ? <AlbumShortcut key={key} sharedChildCount={sharesByParent.get(group.id)?.length} onUnpin={() => togglePin(key)} onManagePins={() => setPinsModal(true)} group={group} groups={displayGroups} albums={enrichedAlbums} onSelect={selectGroup}
                    selecting={selectingAlbums} selected={selectedFolderSet.has(id)} onToggle={() => toggleFolderSelection(id)}
                    sortDragProps={selectingAlbums ? {} : getSortDragProps('pins', key)} sortDropProps={selectingAlbums ? {} : getSortDropProps('pins', key, group)} dropTargetId={dropTargetId} /> : null;}
                  if (type === 'shared-folder') {
                    const folder = receivedFolders.find((item) => String(item.id) === id);
                    if (!folder || selectingAlbums) return null;
                    const group = { id: key, name: folder.albumName, layout: 'stack', sharing: receivedFolderSharing(folder) };
                    return <AlbumShortcut key={key} onUnpin={() => togglePin(key)} onManagePins={() => setPinsModal(true)} group={group} summary={sharedFolderSummary(folder)}
                    onSelect={() => onOpenSharedFolder?.(folder.id)}
                    sortDragProps={getSortDragProps('pins', key)} sortDropProps={getSortDropProps('pins', key)} />;
                  }
                  const album = pinnableAlbums.find((item) => String(item.id) === id);
                  return album ? <AlbumShortcut key={key} onUnpin={() => togglePin(key)} onManagePins={() => setPinsModal(true)} album={album} albums={enrichedAlbums} onOpen={setOpened}
                  onMove={canOrganize && albums.some(item => item.id === album.id) ? () => openAlbumMove(album) : undefined}
                  selecting={selectingAlbums} selected={selectedAlbumSet.has(album.id)} onToggle={() => toggleAlbumSelection(album.id)}
                  sortDragProps={selectingAlbums ? {} : getSortDragProps('pins', key, album)} sortDropProps={selectingAlbums ? {} : getSortDropProps('pins', key)} /> : null;
                })}</div></section>}
            <NewShares albums={receivedAlbums.filter(album => !savedSharedIds.includes(album.id))} userId={userId} onOpenAlbum={setOpened} />
            {rootPlacedAlbums.length ? <section className="acp-section" id="desktop-root-albums">
              <div className="acp-section-heading"><h2>本层相册 <small>{rootPlacedAlbums.length}</small></h2></div>
              <div className="acp-section-content">{grid()}</div>
            </section> : null}
            <section className="acp-collections-section" id="collections" data-desktop-section="collections" aria-label="文件夹">
              <span className="acp-section-spotlight" aria-hidden="true" /><div className="acp-section-heading"><h2>文件夹</h2>
                <div className="acp-section-controls"><span className="acp-caption">{rootFolderCount} 个</span>{canDeleteFolders && libraryGroups.length > 0 && <button className="acp-icon" title="调整文件夹顺序" aria-label="调整文件夹顺序" onClick={() => setOrderModal('collections')}><IconSliders /></button>}</div>
              </div><div {...canOrganize && !query ? getSortListProps('collections') : {}} className="acp-all-collections">{libraryGroups.map(collection)}{visibleRootShares.map(sharedCollection)}</div>
              {!rootFolderCount && <p className="acp-empty">{query ? '没有匹配的文件夹' : `还没有文件夹${canOrganize ? '，可以从左侧目录新建' : ''}`}</p>}
            </section>

          </> : currentGroup ? <>
            {hasSubfolders && <section className="acp-collections-section acp-subfolders" aria-label="子文件夹">
              <div className="acp-section-heading"><h2>子文件夹 <small>{childGroups.length + locatedSharedFolders.length}</small></h2>
                {canDeleteFolders && childGroups.length > 0 && <button className="acp-icon" title="调整子文件夹顺序" onClick={() => setOrderModal('collections')}><IconSliders /></button>}
              </div>
              <div className="acp-all-collections">{childGroups.map(collection)}{locatedSharedFolders.map(sharedCollection)}</div>
            </section>}
            <section className="acp-folder-albums" aria-label="本层相册">
              {hasSubfolders && <div className="acp-section-heading"><h2>本层相册</h2></div>}
              {grid()}
            </section>
          </> : <section className="acp-section">
            <div className="acp-section-heading"><button className="acp-section-toggle" onClick={() => setUnfiledCollapsed(value => !value)}
              aria-expanded={!unfiledCollapsed}><IconChevronRight className={unfiledCollapsed ? '' : 'is-expanded'} /><h2>未归类</h2><span>{filtered.length}</span></button></div>
            {!unfiledCollapsed && <div className="acp-section-content">{grid()}</div>}
          </section>}
        </div>
        <span className="acp-section-spotlight" aria-hidden="true" />
      </main>
    </div>
    {!query && !sharedView && <AlbumActionBar label={currentGroup ? '文件夹底部操作' : '小组空间底部操作'} variant="workspace"
    selecting={selectingAlbums} selectedCount={selectedCount} inactive={dockInactive}
    onSelect={() => {setSelectingAlbums((value) => !value);setSelectedAlbumIds([]);setSelectedFolderIds([]);setCollectionToolsOpen(false);}}
    selectionActions={selectionActions} primaryLabel="新建相册或文件夹" primaryHint="新建" primaryDisabled={!canCreateHere}
    primaryProps={{ ref: creationOriginRef, onClick: () => beginCreation(currentGroup?.id || null) }} />}
    {creatingInGroup && <React.Suspense fallback={null}><CreateAlbumModal visible={creationOpen}
      onClose={() => {setCreationOpen(false);setUploadSummary(null);}} createProject={createInCollection}
      createFolder={createFolderInCollection} parentName={creatingInGroup.name} allowAlbum={creatingInGroup.allowAlbum}
      initialType={creatingInGroup.initialType} presentation="dock" originRef={creationOriginRef}
      onUploadReceipts={setUploadSummary}
      onCreated={(created, { uploadSummary: fallback } = {}) => {
        if (!created?.id) return;
        const generation = albumRead.current.generation;
        setAlbums((old) => old.map((album) => album.id === Number(created.id) ? { ...album,
          name: created.projectName || created.name || created.title || album.name,
          count: fallback ? Math.max(album.count, fallback.count)
            : Number(created.photoCount ?? created.photos?.length ?? album.count),
          image: resolveAssetUrl(created.coverThumbUrl || created.photos?.[0]?.thumbUrl || fallback?.thumbUrl || album.image),
          uploadReadGeneration:generation } : album));
      }} /></React.Suspense>}
    {editingAlbum && <React.Suspense fallback={null}><EditAlbumModal key={editingAlbum.id} album={editingAlbum} headers={scopeHeaders}
      onClose={() => setEditingAlbum(null)} onSaved={(updated) => {
        setAlbums((old) => old.map((album) => album.id === updated.id ? { ...album, name: updated.name, title: updated.title,
          description: updated.description, eventDate: updated.eventDate, year: updated.year, updatedAt: updated.updatedAt } : album));
        setEditingAlbum(null);setNotice('相册已保存');
      }} /></React.Suspense>}
    <MotionModal title={`添加到「${currentGroup?.name || ''}」`} visible={Boolean(addingAlbums && manualCollection)} onCancel={() => setAddingAlbums(false)} width={560}
      onOk={addExistingAlbums} okText={`确认加入 ${addAlbumIds.length || ''}`.trim()} okButtonProps={{ disabled: !addAlbumIds.length }}>
      <div className="collection-add-albums">
        <Input prefix={<IconSearch />} aria-label="查找已有相册" placeholder="搜索相册" value={addQuery} onChange={(value) => {setAddQuery(value);setAddLimit(60);}} />
        <div className="collection-album-picker">{availableToAdd.slice(0, addLimit).map((album) => <label key={album.id}>
          <input type="checkbox" aria-label={`添加相册 ${album.name}`} checked={addAlbumIds.includes(album.id)} onChange={() => setAddAlbumIds((old) => old.includes(album.id) ? old.filter((id) => id !== album.id) : [...old, album.id])} />
          {album.image ? <img src={album.image} alt="" loading="lazy" decoding="async" /> : <IconSimilarStack />}
          <span><strong>{album.name}</strong><small>{album.groups.length ? groups.filter((group) => album.groups.includes(group.id)).map((group) => group.name).join('、') : '未归类'}</small></span>
        </label>)}{!availableToAdd.length && <p className="acp-empty">没有可添加的相册</p>}
          {availableToAdd.length > addLimit && <Button onClick={() => setAddLimit((value) => value + 60)}>加载更多</Button>}</div>
      </div>
    </MotionModal>
    <MotionModal title="移出文件夹" visible={Boolean(removingAlbums && manualCollection)}
      onCancel={() => {if (!savingAlbumMoveRef.current) setRemovingAlbums(false);}} width={460} lockWhilePending lockBackground
      onOk={removeSelectedAlbums} okText="确认移出" okButtonProps={{ loading: albumMoveBusy,
        disabled: !selectedAlbums.length || !canEditFolder(currentGroup) || !saverRef.current.canRetry() }}>
      <div className="mamage-confirm-content">将所选 {selectedAlbums.length} 个相册移出「{currentGroup?.name}」？相册、照片和其他归属都会保留。</div>
      {albumMoveError && <p role="alert">{saveError || albumMoveError}</p>}
    </MotionModal>
    {draggedFolder && <div className="acp-folder-drag-feedback">
      <div role="status"><GroupSymbol group={draggedFolder} /><span><strong>{draggedFolder.name}</strong><small>{dropTargetId !== null ? activeMoveIssue || `松手移到${activeFolderTarget ? `「${activeFolderTarget.name}」` : '顶层'}` : '选择目标文件夹'}</small></span></div>
      <div {...getGroupDropProps(null)} className="acp-folder-root-drop"><IconGridView /><span>移到顶层</span><IconChevronRight /></div>
    </div>}
    {draggedAlbum && albumMembershipAfterMove(draggedAlbum, draggedAlbumSourceRef.current, null) &&
      <div className="acp-folder-drag-feedback">
        <div {...getGroupDropProps(null)} className="acp-folder-root-drop"><IconGridView /><span>移到顶层</span><IconChevronRight /></div>
      </div>}
    <MotionModal title="已达文件夹嵌套上限" visible={Boolean(folderDepthLimit)} onCancel={() => setFolderDepthLimit(null)} width={460} footer={null}>
      {folderDepthLimit && <div className="acp-folder-limit">
        <div className="acp-folder-limit-summary"><IconSimilarStack /><div><strong>{FOLDER_DEPTH_LIMIT_MESSAGE}</strong>
          <span>{folderDepthLimit.sourceId ? `移动后最深会到第 ${limitResultDepth} 级，无法移入此位置。` : `当前已是第 ${limitTargetDepth} 级，无法继续新建子文件夹。`}</span></div></div>
        <div className="acp-create-folder-path"><small>{folderDepthLimit.sourceId ? '目标位置' : '当前位置'}</small><span>{movePathLabel(limitTarget)}</span></div>
        <p>{folderDepthLimit.sourceId ? '请选择更浅的目标文件夹；移动时会连同全部子文件夹一起计算层级。' : '可以继续在本层整理相册，或返回上一级新建文件夹。'}</p>
        <div className="acp-drop-confirm-actions">
          {!folderDepthLimit.sourceId && <Button onClick={() => {setFolderDepthLimit(null);selectGroup(limitTarget?.parentId || 'all');}}>返回上一级</Button>}
          <Button type="primary" onClick={() => setFolderDepthLimit(null)}>知道了</Button>
        </div>
      </div>}
    </MotionModal>
    <MotionModal title="选择目标文件夹" visible={Boolean(movePicker)} onCancel={() => setMovePicker(null)} width={520} footer={null}>
      {movePicker && <div className="acp-folder-move-picker">{[null, ...groups].map((group) => {
          const issue = folderMoveIssue(movePicker.sourceId, group?.id || null, groups);
          return <button type="button" key={group?.id || ROOT_DROP_ID} disabled={Boolean(issue)} title={issue || movePathLabel(group)}
          onClick={() => requestFolderMove(movePicker.sourceId, group?.id || null)}>
          {group ? <GroupSymbol group={group} /> : <IconGridView />}<span><strong>{group?.name || '小组空间（顶层）'}</strong><small>{issue || movePathLabel(group)}</small></span><IconChevronRight />
        </button>;
        })}</div>}
    </MotionModal>
    <MotionModal title="确认移动文件夹" visible={Boolean(movingFolder)} onCancel={() => setPendingFolderMove(null)} width={540} className="acp-drop-modal"
      onOk={confirmFolderMove} okText="确认移动">
      {movingFolder && <div className="acp-drop-confirm acp-folder-move-confirm">
        <div className="acp-folder-move-summary"><span><GroupSymbol group={movingFolder} /></span><div><small>文件夹</small><strong>{movingFolder.name}</strong><small>{groups.filter((group) => folderPath(group, groups).some((item) => item.id === movingFolder.id) && group.id !== movingFolder.id).length} 个子文件夹 · {treeAlbums(movingFolder, albums, groups).length} 个相册</small></div></div>
        <dl className="acp-folder-move-paths"><div><dt>原位置</dt><dd>{movePathLabel(folderById(movingFolder.parentId, groups))}</dd></div><div><dt>移动到</dt><dd>{movePathLabel(moveDestination)}</dd></div></dl>
        <p>子文件夹和相册一起移动，不复制照片，不改变原有分享与置顶。</p>
      </div>}
    </MotionModal>
    {notice && <div className="acp-toast" role="status">{notice.text || notice}
      {notice.undo && <Button type="tertiary" loading={albumMoveBusy}
        disabled={!editableManualFolder(notice.undo.folderId) || !saverRef.current.canRetry()}
        onClick={() => undoAlbumRemoval(notice.undo)}>撤销</Button>}
    </div>}
    <MotionModal title="相册目录" visible={directoryOpen} onCancel={() => setDirectoryOpen(false)} width={320}
      className="acp-directory-modal" footer={null}>{directoryOpen && directory}</MotionModal>
    <MotionModal title="移动相册到…" visible={Boolean(pickedAlbum)} onCancel={() => {if (!albumMoveBusy) setAlbumMovePicker(null);}}
      closable={!albumMoveBusy} lockWhilePending width={460} okText="移动"
      onOk={() => confirmAlbumMove(pickedAlbum, albumMovePicker?.sourceId, albumMovePicker?.targetId)}
      okButtonProps={{ loading: albumMoveBusy, disabled: albumMovePicker?.targetId === undefined || !saverRef.current.canRetry() ||
        !albumMembershipAfterMove(pickedAlbum, albumMovePicker.sourceId, albumMovePicker.targetId) }}>
      {pickedAlbum && <MoveFolderDirectory key={pickedAlbum.id} groups={groups} albums={albums}
        originId={albumMovePicker.sourceId} targetId={albumMovePicker.targetId}
        canSelect={targetId => !albumMoveBusy && Boolean(albumMembershipAfterMove(pickedAlbum, albumMovePicker.sourceId, targetId))}
        onSelect={targetId => {
          setAlbumMoveError('');
          setAlbumMovePicker(current => ({ ...current, targetId }));
        }} />}
      {pickedAlbum && albumMoveError && <p role="alert">{albumMoveError}</p>}
    </MotionModal>
    <MotionModal title="确认移动相册" visible={Boolean(dropAlbum)} onCancel={() => {if (!albumMoveBusy) setPendingDrop(null);}}
      closable={!albumMoveBusy} width={520} className="acp-drop-modal" okText="确认移动"
      onOk={() => confirmAlbumMove(dropAlbum, pendingDrop?.sourceId, pendingDrop?.groupId)}
      okButtonProps={{ loading: albumMoveBusy, disabled: !albumMembershipAfterMove(dropAlbum, pendingDrop?.sourceId, pendingDrop?.groupId) || !saverRef.current.canRetry() }}>
      {dropAlbum && <div className="acp-drop-confirm">
        <div className="acp-drop-summary">{dropAlbum.image ? <img src={dropAlbum.image} alt="" /> : <IconSimilarStack />}<div><span>相册</span><strong>{dropAlbum.name}</strong><small>{dropAlbum.count} 张照片</small></div></div>
        <div className="acp-drop-destination">{dropGroup ? <GroupSymbol group={dropGroup} /> : <IconGridView />}<div>
          <span>移动到</span><strong>{dropGroup?.name || '小组空间顶层'}</strong></div></div>
        <p>{!dropGroup ? '相册将从现有文件夹移出，并出现在小组空间顶层。'
          : pendingDrop.sourceId ? `相册将从「${folderById(pendingDrop.sourceId, groups)?.name || '原文件夹'}」移出。`
            : '相册将放入目标文件夹。'}</p>
        {albumMoveError && <p role="alert">{albumMoveError}</p>}
      </div>}
    </MotionModal>
    <MotionModal title="编辑文件夹" visible={newGroup} onCancel={() => setNewGroup(false)} width={460} footer={<>
      <Button type="tertiary" onClick={() => setNewGroup(false)}>取消</Button>
      <Button type="primary" htmlType="submit" form="acp-edit-folder-form" disabled={!groupName.trim()}>{editingGroup ? '保存名称' : '创建文件夹'}</Button>
    </>}>
      <form id="acp-edit-folder-form" className="acp-form" onSubmit={(event) => {event.preventDefault();createGroup();}}>
        <label>名称<Input autoFocus value={groupName} onChange={setGroupName} placeholder="例如：2026 迎新季" maxLength={30} /></label>
        {editingGroup && canDeleteFolders && <div><Button size="small" onClick={() => {setNewGroup(false);setDeletingGroup(editingGroup);}}>删除文件夹</Button></div>}
      </form>
    </MotionModal>
    <MotionModal title="删除文件夹" visible={canDeleteFolders && Boolean(deletingGroup)} onCancel={() => {if (!deletingBusy) {setDeletingGroup(null);setDeletingError('');}}} closable={!deletingBusy} width={460}
      onOk={() => confirmSelectionDelete({ albums: [], folders: [deletingGroup] })} okText="确认删除文件夹"
      okButtonProps={{ type: 'danger', loading: deletingBusy, disabled: !deletingGroup }}>
      <div className="acp-form"><p>删除「{deletingGroup?.name}」仅移除归类，不会删除相册或照片，子文件夹将移到上一级。</p>
        {deletingError && <p role="alert">{deletingError}</p>}</div>
    </MotionModal>
    <MotionModal title={deletingSelection?.albums.length ? '确认删除相册' : '删除文件夹'} visible={canDeleteFolders && Boolean(deletingSelection)}
    onCancel={() => {if (!deletingBusy) {setDeletingSelection(null);setDeletingError('');}}} closable={!deletingBusy} width={520}
    onOk={() => confirmSelectionDelete()} okText={deletingOneAlbum ? '确认删除相册' : '确认删除所选内容'}
    okButtonProps={{ type: 'danger', loading: deletingBusy, disabled: !deletingSelection?.albums.length && !deletingSelection?.folders.length }}>
      {deletingSelection && <div className="acp-form">
        {deletingSelection.albums.length > 0 && <><p>删除后将不可恢复，且可能同时删除关联照片。确定要删除所选 {deletingSelection.albums.length} 个相册吗？</p><ul>{deletingSelection.albums.map((album) => <li key={album.id}>{album.name}</li>)}</ul></>}
        {deletingSelection.folders.length > 0 && <><p>以下 {deletingSelection.folders.length} 个文件夹仅移除归类，不会删除其中未选中的相册或照片，子文件夹将移到上一级。</p><ul>{deletingSelection.folders.map((group) => <li key={group.id}>{group.name}</li>)}</ul></>}
        {deletingError && <p role="alert">{deletingError}</p>}
      </div>}
    </MotionModal>
    <MotionModal title={savedSharedIds.includes(organizing?.id) ? '更改相册位置' : '添加到小组空间'} visible={Boolean(organizing)}
      onCancel={() => {if (!organizingBusy) setOrganizing(null);}} width={460} footer={null}>
      <div className="acp-form"><strong>{organizing?.name}</strong>
        <div className="shared-folder-context">可放在顶层，也可以勾选多个文件夹。原相册和访问权限不变。</div>
        <Checkbox size="sm" label="小组空间（顶层）" checked={organizingRoot}
          disabled={organizingBusy || groups.some(group => checked.includes(group.id) && !canEditFolder(group))}
          onChange={value => {setOrganizingRoot(value);if (value) {setChecked([]);setOrganizingNewFolder('');}}} />
        <div className="acp-checks shared-album-choices">{groups.filter(group => group.kind !== 'smart').map(group =>
          <Checkbox key={group.id} size="sm" label={folderPath(group, groups).map(item => item.name).join(' / ')}
            disabled={organizingBusy || !canEditFolder(group)} checked={checked.includes(group.id)} onChange={value => {
              if (value) setOrganizingRoot(false);
              setChecked(old => value ? [...old, group.id] : old.filter(id => id !== group.id));
            }} />)}</div>
        <label className="shared-folder-new">新建文件夹<Input aria-label="新建目标文件夹名称" value={organizingNewFolder} disabled={organizingBusy}
          onChange={value => {setOrganizingNewFolder(value);if (value.trim()) setOrganizingRoot(false);}} maxLength={30} placeholder="文件夹名称（可选）" /></label>
        {organizing && savedSharedIds.includes(organizing.id) && !organizingRoot && !checked.length && !organizingNewFolder.trim() &&
          <p>保存后将从小组空间移除相册入口，仍可在共享中打开。</p>}
        {organizingError && <p className="shared-folder-error" role="alert">{organizingError}</p>}
        <Button type="primary" onClick={saveOrganization} disabled={organizingBusy || !saverRef.current.canRetry() ||
        !organizingRoot && !albums.some((album) => album.id === organizing?.id) && !checked.length && !organizingNewFolder.trim()}>{organizingBusy ? '保存中…' : '保存'}</Button></div>
    </MotionModal>
    <MotionModal title="移动到…" visible={Boolean(placingFolder)} onCancel={() => {if (!placingBusy) setPlacingFolder(null);}}
    closable={!placingBusy} width={460} onOk={saveSharedFolderLocation} okText="保存"
    okButtonProps={{ loading: placingBusy, disabled: !placingFolder || !saverRef.current?.canRetry() || placingFolder.targetId === sharedFolderPlacement(placingFolder.folder.id) }}>
      {placingFolder && <div className="acp-form">
        <strong>{placingFolder.folder.albumName}</strong>
        <div className="shared-folder-context">只更改你在小组空间看到的位置，不移动原文件夹。</div>
        <MoveFolderDirectory groups={groups} albums={albums} originId={sharedFolderPlacement(placingFolder.folder.id)}
          targetId={placingFolder.targetId} canSelect={id => !placingBusy && (!id || folderById(id, groups)?.kind !== 'smart')}
          onSelect={targetId => setPlacingFolder(current => ({ ...current, targetId }))} />
        <button type="button" className="shared-remove-location" disabled={placingBusy} aria-pressed={placingFolder.targetId === undefined}
          onClick={() => setPlacingFolder(current => ({ ...current, targetId: undefined }))}>
          从目录移除，保留在共享中
        </button>
        {placingError && <p className="shared-folder-error" role="alert">{placingError}</p>}
      </div>}
    </MotionModal>
    <MotionModal title="我的置顶" visible={pinsModal} onCancel={() => setPinsModal(false)} width={580} footer={null}>
      {orderDialogs ? <orderDialogs.PinChoices options={pinOptionsByKey} pins={visiblePins}
        onToggle={togglePin} onMove={(key, step) => moveOne('pins', key, step)} /> : <OrderDialogStatus failed={orderDialogsError} />}
    </MotionModal>
    <MotionModal title="调整文件夹顺序" visible={Boolean(orderModal)} onCancel={() => setOrderModal(null)}
      width={480} className="acp-order-modal" footer={null}>
      {orderDialogs ? <orderDialogs.OrderList items={orderLists.collections}
        onMove={(id, step) => moveOne('collections', id, step)} /> : <OrderDialogStatus failed={orderDialogsError} />}
    </MotionModal>
    <MotionModal title="我的文件夹外观" visible={Boolean(appearanceGroup)} onCancel={() => setAppearance(null)} width={540} footer={null}>
      {appearanceGroup && <div className="acp-appearance-form"><div className="acp-appearance-heading"><strong>{appearanceGroup.name}</strong><span>仅自己可见</span></div>
        <div className="acp-appearance-colors"><div className="acp-color-options" role="radiogroup" aria-label="容器底色">{COLLECTION_COLORS.map((color) => <button key={color.color} role="radio" aria-checked={appearance.color === color.color} aria-label={color.name} title={color.name} style={{ background: color.color }} onClick={() => setAppearance((old) => ({ ...old, color: color.color }))} />)}</div>
          <label className="acp-custom-color"><input type="color" aria-label="自定义底色" value={appearance.color} onChange={(event) => setAppearance((old) => ({ ...old, color: event.target.value }))} /><span>自定义</span></label></div>
        <div className="acp-appearance-preview"><CollectionCard group={appearanceGroup} groups={groups} albums={albums} surfaceColor={appearance.color} preview /></div>
        <div className="acp-appearance-actions"><Button onClick={() => setAppearance((old) => ({ ...old, color: DEFAULT_COLLECTION_COLOR }))} disabled={appearance.color === DEFAULT_COLLECTION_COLOR}>恢复默认</Button><Button type="primary" onClick={saveAppearance}>保存外观</Button></div></div>}
    </MotionModal>
  </div>;
}

function OrderDialogStatus({ failed }) {
  return failed ? <p role="alert">管理工具加载失败，请关闭后重试</p> : <p role="status">正在加载管理工具…</p>;
}

function SharedFolderRoute({ shareId, onOpen, onBack, folderStyle, previewScope }) {
  const [view, setView] = React.useState(null);
  const [data, setData] = React.useState(null);
  const [error, setError] = React.useState('');
  React.useEffect(() => {
    let active = true, pending;
    const headers = workspaceHeaders(previewScope.unitId);
    const load = async () => {
      pending?.abort();
      pending = new AbortController();
      const { signal } = pending;
      try {
        const result = await getFolderShare(shareId, { headers, signal });
        if (!signal.aborted) { setData(result); setError(''); }
      } catch (err) {
        if (!signal.aborted) {
          setData(null);
          setError(err.status === 404 ? '共享已失效，或你没有访问权限' : '共享文件夹加载失败，请重试');
        }
      }
    };
    const visible = () => { if (!document.hidden) void load(); };
    void load();
    import(/* webpackChunkName: "shared-folder-view" */ './SharedFolderView').then(
      ({ default: View }) => { if (active) setView({ View }); },
      () => { if (active) setView({ failed: true }); },
    );
    const timer = setInterval(visible, 30000);
    document.addEventListener('visibilitychange', visible);
    return () => {
      active = false;
      pending?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [shareId, previewScope.unitId]);

  if (error || view?.failed) return <div className="desktop-load-state" role="alert">
    <p>{error || '共享文件夹加载失败，请重试'}</p><Button onClick={onBack}>返回小组空间</Button>
  </div>;
  if (!data || !view) return <div className="desktop-load-state" role="status">正在加载共享文件夹…</div>;
  return <view.View data={data} shareId={shareId} onOpen={onOpen} onBack={onBack} folderStyle={folderStyle} previewScope={previewScope} />;
}

export default function AlbumDesktop({ currentUser, workspaceInfo, workspaceId = workspaceInfo?.activeUnitId ?? currentUser?.activeUnitId,
  onOpen, onShare, sharingOpen, sort, folderStyle = 'glass', footer, onSearchScopeChange, searchRequest }) {
  const route = useNavigation();
  const unitId = workspaceId === undefined ? undefined : Number(workspaceId) || null;
  const [reload, setReload] = React.useState(0);
  const sharedFolderId = new URL(route.url, window.location.origin).searchParams.get('sharedFolder');
  const userId = currentUser?.id;
  const organizationId = currentUser?.organization_id ?? currentUser?.organizationId;
  const scope = React.useMemo(() => ({ userId, organizationId, unitId }), [userId, organizationId, unitId]);
  const openSharedFolder = (id) => navigate(albumLibraryLocation(window.location.href, { shareId: id }));
  const closeSharedFolder = () => {
    goBack(withoutParams(window.location.href, ['sharedFolder', 'sharedPath']));
  };

  if (unitId === undefined || !userId) return <DesktopSkeleton />;
  if (sharedFolderId) return <SharedFolderRoute key={JSON.stringify([sharedFolderId, scope])} shareId={sharedFolderId}
    onOpen={onOpen} onBack={closeSharedFolder} folderStyle={folderStyle} previewScope={scope} />;

  const workspaceName = workspaceInfo?.units?.find((unit) => Number(unit.id) === unitId)?.name || '历史相册';
  // Discard the old snapshot in the same render that changes the workspace.
  return <WorkspaceDesktop key={JSON.stringify([scope, reload])} scope={scope} footer={footer} userId={String(userId)}
    workspaceName={workspaceName} organizationName={currentUser.organizationName || currentUser.organization_name || '当前组织'}
    onOpen={onOpen} onShare={onShare} sharingOpen={sharingOpen} onOpenSharedFolder={openSharedFolder}
    onReload={() => setReload((n) => n + 1)} sort={sort} folderStyle={folderStyle}
    onSearchScopeChange={onSearchScopeChange} searchRequest={searchRequest} />;
}

function WorkspaceDesktop({ scope, sharingOpen, onReload, ...contentProps }) {
  const [initial, setInitial] = React.useState(null);
  const [error, setError] = React.useState('');
  const previousSharingOpen = React.useRef(sharingOpen);
  const load = React.useCallback(async () => {
    const data = await loadAlbumDesktop();
    const actual = data.scope;
    if (!actual || Number(actual.userId) !== Number(scope.userId) ||
      (scope.organizationId != null && Number(actual.organizationId) !== Number(scope.organizationId)) ||
      actual.unitId === undefined || Number(actual.unitId) !== Number(scope.unitId)) {
      throw Object.assign(new Error('相册桌面与当前工作区不一致，请重新加载'), { code: 'DESKTOP_SCOPE_CHANGED' });
    }
    return data;
  }, [scope]);
  React.useEffect(() => {
    let active = true;
    load().then(data => {
      if (active) setInitial(data);
    }).catch(err => {
      if (active) setError(err?.message || '桌面加载失败');
    });
    return () => { active = false; };
  }, [load]);

  const ready = Boolean(initial);
  React.useEffect(() => {
    const sharingClosed = previousSharingOpen.current && !sharingOpen;
    previousSharingOpen.current = sharingOpen;
    if (!ready) return undefined;
    let refreshSequence = 0;
    const refresh = async () => {
      if (sharingOpen || document.hidden) return;
      const requestId = ++refreshSequence;
      try {
        const data = await load();
        if (requestId === refreshSequence) {
          setInitial(old => old && { ...old, albums: data.albums, sharingStatuses: data.sharingStatuses,
            sharedFolders: data.sharedFolders, sharedAlbums: data.sharedAlbums });
        }
      } catch (err) {
        if (requestId !== refreshSequence) return;
        if (err.status === 401 || err.status === 403 || err.code === 'AUTH_SESSION_CHANGED' || err.code === 'DESKTOP_SCOPE_CHANGED') {
          setInitial(null);
          setError(err.message || '无法访问当前工作区');
        }
      }
    };
    if (sharingClosed) void refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      refreshSequence++;
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [load, ready, sharingOpen]);

  if (error) return <div className="desktop-load-state" role="alert"><p>{error}</p><Button onClick={onReload}>重新加载</Button></div>;
  if (!initial) return <DesktopSkeleton />;
  return <DesktopContent {...contentProps} initial={initial} sharingOpen={sharingOpen} onReload={onReload} />;
}
