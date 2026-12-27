import { CALENDAR_DATE, localMinute } from './utils/projectCalendar';
import { isComposingKey } from './utils/keyboard';
import { bindTabWorkspace } from './services/sessionToken';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import useProjectImportStatuses from './useProjectImportStatuses';
import { setStationUser } from './services/transferStore';
// src/App.jsx
import { MEDIA_STUDIO_PLATFORMS } from './utils/mediaPlatforms';
import React from 'react';
import { flushSync } from 'react-dom';
import useMaxWidth from './useMaxWidth';
import { Typography, Button, Empty, Card, Toast } from './ui';
import ProjectCard from './ProjectCard';
import { pickProjectPreviewSrc } from './utils/projectPreviewPhotos';
import AlbumSharingStatus from './AlbumSharingStatus';
import SearchFeedback, { SearchCriteria, SearchEmpty, SearchFailure, PhotoSearchResult, SearchSkeleton } from './SearchFeedback';
import FolderStyleMenu, { useFolderStyle } from './folders/FolderStyleMenu';
import ProjectLibraryToolbar from './ProjectLibraryToolbar';
import * as authService from './services/authService';
import { clearExplicitLogout } from './services/logoutHold';
import { hasIamHandoff, finishIamLogin, forwardIamRootCallback } from './services/iamLogin';
import { hasOidcHandoff, finishOidcLogin } from './services/oidcLogin';
import { buildAlbumUploadUrl, readAlbumUploadIntent, rememberAlbumUploadIntent, storedAlbumUploadIntent, clearAlbumUploadIntent } from './utils/albumUploadLink';
import PrivacyPage from './PrivacyPage';
import { fetchProjectList, createProject, startProjectGalleryOpening } from './services/projectService';
import usePhotoSearchResults from './usePhotoSearchResults';
import { fetchWorkspaces, setActiveWorkspace } from './services/workspaceService';
import { resolveAssetUrl } from './services/request';
import { canAll, clearPermissions } from './permissions/permissionStore';
import { LiquidGlassDefs } from './liquidGlass';
import HeaderSearch from './HeaderSearch';
import { GlassTabs } from './components/liquid-glass/glass-tabs';
import { GlassLayer, followGlass } from './components/liquid-glass/glass-layer';
import { GlassButton } from './components/liquid-glass/glass-button';
import { Building2, LogOut, UserRound, UsersRound, Wrench } from 'lucide-react';
import { GlassAccountMenu, HeaderDisplaySettings, HeaderNavigationMenu, useViewerAppearance } from './ui/Glass';
import UiZoomControl, { useUiZoom, applyDocumentZoom } from './UiZoomControl';
import { IconChevronLeft, IconChevronRight, IconPlus } from './ui/icons';
import useNavigation, { useNavigationLayer, useNavigationScroll } from './useNavigation';
import { getNavigation, navigate, goBack, navigatePhotoSearch, openMediaRoute, closeMediaRoute } from './utils/navigation';
import AppLoadingState from './ui/AppLoadingState';
import AlbumHeaderInfo from './ui/AlbumHeaderInfo';
import { albumHeaderLocationKey, storeHeaderLocation } from './ui/albumHeaderLocation';
import useMembershipNotifications from './useMembershipNotifications';
import AiNewsWriter from './LazyAiNewsWriter';
import './WorkspaceJoin.css';

const lazyWithPreload = (loader) => {
  const Component = React.lazy(loader);
  Component.preload = loader;
  return Component;
};

const AlbumDesktop = lazyWithPreload(() => import(/* webpackChunkName: "album-desktop" */'./AlbumDesktop'));
const ActivityLookup = lazyWithPreload(() => import(/* webpackChunkName: "activity-lookup" */'./ActivityLookup'));
const RelatedAlbums = lazyWithPreload(() => import(/* webpackChunkName: "related-albums" */'./RelatedAlbums'));
const RelatedReports = lazyWithPreload(() => import(/* webpackChunkName: "related-reports" */'./RelatedReports'));
const MediaStudioNav = lazyWithPreload(() => import(/* webpackChunkName: "media-studio-nav" */'./MediaStudioNav'));
const ProjectDetail = lazyWithPreload(() => import(/* webpackChunkName: "project-detail" */'./ProjectDetail'));
const AuthPage = lazyWithPreload(() => import(/* webpackChunkName: "auth-page" */'./AuthPage'));
const CreateAlbumModal = lazyWithPreload(() => import(/* webpackChunkName: "create-album" */'./CreateAlbumModal'));
const TransferStation = lazyWithPreload(() => import(/* webpackChunkName: "transfer-station" */'./TransferStation'));
const AlbumPhotoTransferDialog = React.lazy(() => import('./AlbumPhotoTransferDialog'));
const BatchVideoDownload = lazyWithPreload(() => import(/* webpackChunkName: "video-download" */'./BatchVideoDownload'));
const PhotoPreviewOverlay = lazyWithPreload(() => import(/* webpackChunkName: "photo-preview" */'./PhotoPreviewOverlay.jsx'));
const Scenery = lazyWithPreload(() => import(/* webpackChunkName: "scenery" */'./Scenery'));
const AccountPage = lazyWithPreload(() => import(/* webpackChunkName: "account-page" */'./AccountPage'));
const GroupRescue = React.lazy(() => import(/* webpackChunkName: "group-rescue" */'./GroupRescue.jsx'));
const WechatComposer = lazyWithPreload(() => import(/* webpackChunkName: "wechat-workspace" */'./WechatWorkspace.jsx'));
const VideoEditor = lazyWithPreload(() => import(/* webpackChunkName: "video-editor" */'./VideoEditor.jsx'));
const WorkspacePanel = lazyWithPreload(() => import(/* webpackChunkName: "workspace-panel" */'./WorkspacePanel.jsx'));
const PersonalWorkspace = lazyWithPreload(() => import(/* webpackChunkName: "personal-workspace" */'./PersonalWorkspace.jsx'));
const CollegeWindow = lazyWithPreload(() => import(/* webpackChunkName: "college-window" */'./CollegeWindow.jsx'));

const PROJECT_PAGE_SIZE = 24;
const SEARCH_SUGGESTIONS = ['拿话筒的人', '迎新活动', '举奖杯的人', '颁奖合影', '穿白衣服的人', '多人合影'];
const SEARCH_SUGGESTION_KEY = 'mamage-search-suggestion:v1';

const DEFAULT_MEDIA_PLATFORM = MEDIA_STUDIO_PLATFORMS[0];
const WECHAT_MONITOR_PATH = DEFAULT_MEDIA_PLATFORM.path + '?view=monitor';

const mediaStudioEditors = { wechat: WechatComposer, writer: AiNewsWriter, video: VideoEditor };
const preloadMediaPlatform = (platform) => mediaStudioEditors[platform.editor]?.preload?.();

function mediaPlatformFromPath(pathname) {
  const path = String(pathname || '').replace(/\/$/, '') || '/';
  const exact = MEDIA_STUDIO_PLATFORMS.find((item) => item.path === path);
  if (exact) return exact;
  if (path === '/function/ai-writer') return MEDIA_STUDIO_PLATFORMS.find((item) => item.key === 'press_release');
  if (path === '/function' || path.startsWith('/function/')) return DEFAULT_MEDIA_PLATFORM;
  return null;
}

function mediaCountLabel(items, total) {
  const count = total || items.length;
  if (count > items.length && items.some(item => item.mediaType === 'video')) return count + ' 项影像';
  if (items.every(item => item.mediaType === 'video')) return count + ' 个视频';
  if (items.some(item => item.mediaType === 'video')) return count + ' 项影像';
  return count + ' 张照片';
}

function LazyPanel({ children, title = '正在加载功能' }) {
  return (
    <React.Suspense
      fallback={
      <div className="mamage-route-loading" role="status" aria-live="polite">
          <AppLoadingState title={title} subtitle="马上打开" compact />
        </div>
      }>
      
      {children}
    </React.Suspense>);

}

function normalizeProjectCards(projectResult) {
  return projectResult.list.map((project) => {
    const id = project?.id ?? project?.projectId ?? project?._id;
    const title = project?.title ?? project?.projectName ?? project?.name ?? 'Untitled Project';
    const subtitle = project?.subtitle ?? project?.tagline ?? project?.category ?? '';
    const description = project?.description ?? project?.intro ?? '';
    const date = project?.date ?? project?.shootDate ?? project?.updatedAt ?? project?.createdAt ?? '';
    const startDate = project?.eventDate ?? project?.startDate ?? project?.date ?? project?.shootDate ?? null;
    const createdAt = project?.createdAt ?? project?.created_at ?? project?.updatedAt ?? null;
    const updatedAt = project?.updatedAt ?? project?.updated_at ?? project?.modifiedAt ?? project?.modified_at ?? null;
    const baseImages = Array.isArray(project?.previewImages) ?
    project.previewImages :
    Array.isArray(project?.images) ?
    project.images :
    [];
    const normalizedImages = baseImages.map(pickProjectPreviewSrc).filter(Boolean).map(resolveAssetUrl);
    const resolvedCover = [project?.coverThumbUrl, project?.coverUrl, project?.cover]
      .map(pickProjectPreviewSrc).map(resolveAssetUrl).find(Boolean) || normalizedImages[0] || null;
    const resolvedThumbnails = [...new Set(normalizedImages)].filter(src => src !== resolvedCover).slice(0, 6);
    const count = project?.photoCount ?? (Array.isArray(project?.photoIds) ? project.photoIds.length : undefined) ?? project?.count ?? normalizedImages.length;
    const shareLineage = Array.isArray(project?.meta?.shareLineage) ? project.meta.shareLineage : [];
    const lastShare = shareLineage[shareLineage.length - 1];
    const originLabel = [lastShare?.organizationName, lastShare?.unitName].filter(Boolean).join(' / ');

    return {
      id,
      title,
      subtitle,
      description,
      originLabel,
      date,
      startDate,
      createdAt,
      updatedAt,
      count,
      images: normalizedImages,
      cover: resolvedCover,
      coverSrc: resolvedCover,
      thumbnails: resolvedThumbnails,
      previewPhotos: baseImages,
      ...(projectResult.compact && {
        previewSeeded: Array.isArray(project?.previewImages), allowLegacyPreviewFallback: false,
        previewVersion: projectResult.version,
      }),
    };
  }).filter((project) => project.id != null);
}

function ProjectCards({ items, previewScope, onOpen, onHoverIntent, demo = false }) {
  const projectImportStatuses = useProjectImportStatuses(items, {
    userId: previewScope?.userId, unitId: previewScope?.unitId, demo,
  });
  return items.map(project => <ProjectCard key={project.id} {...project}
    previewScope={previewScope} importStatus={projectImportStatuses[project.id]} onHoverIntent={onHoverIntent}
    onClick={() => onOpen(project.id)} onPreviewOpen={photo => onOpen(project.id, photo)} />);
}

function LazySilent({ children }) {
  return (
    <React.Suspense fallback={null}>
      {children}
    </React.Suspense>);

}

const { Text } = Typography;

// IAM 若按站点根回调，先把 ?code&state 转交后端回调路由。
forwardIamRootCallback(window.location);
const iamLoginPending = hasIamHandoff(window.location) ? finishIamLogin() : null;
const oidcLoginPending = hasOidcHandoff(window.location) ? finishOidcLogin() : null;
// 钉钉 OAuth 把 JWT 挂在 fragment 上（不进服务器日志）；模块加载即落地并清理
try {
  const tokenInHash = String(window.location.hash || '').match(/dingtalk_token=([^&]+)/);
  if (tokenInHash) {
    localStorage.setItem('mamage_jwt_token', decodeURIComponent(tokenInHash[1]));
    clearExplicitLogout();
    const pendingUpload = storedAlbumUploadIntent(window.sessionStorage);
    window.history.replaceState({}, '', pendingUpload && window.location.pathname === '/login' ?
    buildAlbumUploadUrl(pendingUpload.projectId, pendingUpload.unitId, window.location.origin) :
    window.location.pathname + window.location.search);
  }
} catch (e) {/* ignore */}

function AppSession() {
  const stationSelectionRef = React.useRef(null);
  const route = useNavigation();
  const contentRef = React.useRef(null);
  useNavigationScroll(contentRef);
  const routeUrl = new URL(route.url, window.location.origin);
  // Read the editor and its tabs from the same history entry, including on Back.
  const groupRescue = /^\/function\/group-rescue\/?$/.test(routeUrl.pathname);
  const activeMediaPlatform = groupRescue ? null : mediaPlatformFromPath(routeUrl.pathname);
  const reviewingAlbumTransfer = Boolean(route.entry.views?.albumTransferReview);
  const routeQuery = routeUrl.searchParams.get('q') || '';
  const isDemoPath = /^\/demo\/?$/i.test(routeUrl.pathname);
  const libraryRoute = routeUrl.pathname === '/' || isDemoPath;
  const listRoute = libraryRoute && !routeUrl.searchParams.get('projectId') && !routeUrl.searchParams.has('sharedFolder');
  const globalQuery = libraryRoute && !routeUrl.searchParams.has('projectId') &&
  !routeUrl.searchParams.has('folder') && !routeUrl.searchParams.has('sharedFolder') ? routeQuery : '';
  const photoSearchMode = Boolean(globalQuery.trim());
  // Global search loads compact, permission-scoped album hits. Keep the
  // public demo on its own catalog instead of loading both result sets.
  const shouldLoadProjectList = listRoute && isDemoPath;
  const displaySettings = useViewerAppearance();

  const [projectResult, setProjectResult] = React.useState(null);
  const [projectPage, setProjectPage] = React.useState(1);
  const [projectHasMore, setProjectHasMore] = React.useState(false);
  const [projectTotal, setProjectTotal] = React.useState(0);
  const [projectQuery, setProjectQuery] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [keyword, setKeyword] = React.useState('');
  const [writingFrom, setWritingFrom] = React.useState(null);
  const [searchSuggestion] = React.useState(() => {
    let previous;
    try {previous = window.sessionStorage.getItem(SEARCH_SUGGESTION_KEY);} catch {/* Storage is optional. */}
    const choices = SEARCH_SUGGESTIONS.filter((value) => value !== previous);
    return choices[Math.floor(Math.random() * choices.length)];
  });
  React.useEffect(() => {
    try {window.sessionStorage.setItem(SEARCH_SUGGESTION_KEY, searchSuggestion);} catch {/* Storage is optional. */}
  }, [searchSuggestion]);
  const [albumUploadIntent, setAlbumUploadIntent] = React.useState(() => {
    const intent = readAlbumUploadIntent(window.location.href);
    try {if (intent) rememberAlbumUploadIntent(window.sessionStorage, intent);} catch {/* Storage is optional. */}
    return intent;
  });
  const [currentProjectId, setCurrentProjectId] = React.useState(null);
  const [openedDesktopAlbum, setOpenedDesktopAlbum] = React.useState(null);
  const [activeProjectHeader, setActiveProjectHeader] = React.useState(null);
  const [pendingOpenPhotoId, setPendingOpenPhotoId] = React.useState(null);
  const [pendingOpenPhotoSrc, setPendingOpenPhotoSrc] = React.useState(null);
  const [selectedNav, setSelectedNav] = React.useState('projects');
  const [createModalEntry, setCreateModalEntry] = React.useState(null);
  const showCreateModal = createModalEntry !== null && createModalEntry === route.entry.key;
  React.useEffect(() => {
    if (createModalEntry !== null && !showCreateModal) setCreateModalEntry(null);
  }, [createModalEntry, showCreateModal]);
  const [currentUser, setCurrentUser] = React.useState(null);
  const collegeScope = `${currentUser?.id}:${currentUser?.activeUnitId}`;
  const collegeWindowDraft = React.useMemo(() => ({ key: collegeScope, current: null }), [collegeScope]);
  const collegeWindowActive = selectedNav === 'college-window' && currentUser?.canManageCollegeWindow;
  const personalOnly = Boolean(currentUser?.needsAssignment);
  const personalView = selectedNav === 'personal' || personalOnly && ['projects', 'scenery', 'function'].includes(selectedNav);
  const [folderStyle, setFolderStyle] = useFolderStyle(currentUser?.id);
  const [workspaceSnapshot, setWorkspaceSnapshot] = React.useState(null);
  const workspaceLoaded = Boolean(currentUser && workspaceSnapshot?.userId === currentUser.id);
  const workspaceData = workspaceLoaded ? workspaceSnapshot.data : null;
  const workspaceInfo = workspaceData?.enabled ? workspaceData : null;
  // /users/me already includes the active unit on current servers. Older responses need the workspace lookup.
  const pageWorkspaceId = workspaceData ? workspaceInfo?.activeUnitId ?? null
    : workspaceLoaded ? currentUser?.activeUnitId ?? null : currentUser?.activeUnitId;
  const stationOrganization = currentUser?.organization_id ?? currentUser?.organizationId;
  React.useLayoutEffect(() => {
    setStationUser(currentUser?.id, { organizationId: stationOrganization, unitId: pageWorkspaceId });
  }, [currentUser?.id, stationOrganization, pageWorkspaceId]);
  const canViewScenery = Boolean(!personalOnly && currentUser?.permissions?.includes('photos.view'));
  const [sceneryPreview, setSceneryPreview] = React.useState(null);
  const [workspaceRevision, setWorkspaceRevision] = React.useState(0);
  const [workspaceSwitching, setWorkspaceSwitching] = React.useState(false);
  const [workspacePanelOpen, setWorkspacePanelOpen] = React.useState(false);
  const [workspacePanelTab, setWorkspacePanelTab] = React.useState(null);
  const [workspacePanelPhotoIds, setWorkspacePanelPhotoIds] = React.useState([]);
  const [albumShareProject, setAlbumShareProject] = React.useState(null);
  const [authLoading, setAuthLoading] = React.useState(() => {
    try {
      return Boolean(iamLoginPending || oidcLoginPending || authService.getToken && authService.getToken());
    } catch (e) {
      return false;
    }
  });
  const isNarrowViewport = useMaxWidth(1024);
  const compactStudio = useMaxWidth(900);
  const [uiZoom, setUiZoom] = useUiZoom();
  const inMainAppView = !authLoading && (currentUser || isDemoPath);
  const effectiveZoom = inMainAppView && !isNarrowViewport && !personalView ? uiZoom : 1;
  const isMobileHeader = useMaxWidth(Math.max(1024, Math.round(1024 * effectiveZoom)));
  const [headerPanel, setHeaderPanel] = React.useState(null);
  const projectInfoOpen = headerPanel === 'title';
  const headerInfoRef = React.useRef(null);
  const [albumLocationCache] = React.useState(() => new Map());
  const headerTitleRef = React.useRef(null);
  const headerAlbumContentRef = React.useRef(null);
  const headerSearchGroupRef = React.useRef(null);
  const headerSearchRef = React.useRef(null);
  const headerSearchSubmitRef = React.useRef(null);
  const focusHeaderSearch = React.useCallback(() => {
    requestAnimationFrame(() => headerSearchRef.current?.focus());
  }, []);
  const resetHeaderPanel = React.useCallback(() => {
    const focused = document.activeElement;
    setHeaderPanel(current => focused === headerSearchRef.current ||
      (current === 'search' && headerSearchGroupRef.current?.contains(focused)) ? 'search' : null);
  }, []);
  React.useEffect(resetHeaderPanel, [resetHeaderPanel, isMobileHeader, currentProjectId]);
  React.useEffect(() => {
    if (!projectInfoOpen) return undefined;
    const outside = event => {
      if (event.type === 'focusin' && event.target instanceof HTMLElement) {
        // A search-result photo can finish locating after the user opens the title.
        const pendingPhoto = new URLSearchParams(window.location.search).get('focusPhotoId');
        if (pendingPhoto && event.target.dataset.photoId === pendingPhoto) return;
      }
      if (!headerInfoRef.current?.contains(event.target) &&
        (!isMobileHeader || !headerSearchGroupRef.current?.contains(event.target))) {
        setHeaderPanel(null);
      }
    };
    const escape = event => {
      if (event.key !== 'Escape' || isComposingKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      setHeaderPanel(null);
      if (headerInfoRef.current?.contains(document.activeElement)) headerTitleRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape, true);
    };
  }, [isMobileHeader, projectInfoOpen]);
  const toggleProjectInfo = () => setHeaderPanel(current => current === 'title' ? null : 'title');
  const [folderSearchScope, setFolderSearchScope] = React.useState(null);
  const [folderSearchRequest, setFolderSearchRequest] = React.useState(null);
  const [mountTransferStation, setMountTransferStation] = React.useState(false);
  const [stationAlbumCopy, setStationAlbumCopy] = React.useState(null);
  const [albumCopyReceipt, setAlbumCopyReceipt] = React.useState(null);
  React.useLayoutEffect(() => {
    if (isDemoPath || !currentUser?.id || pageWorkspaceId === undefined) return undefined;
    return bindTabWorkspace(workspaceHeaders(pageWorkspaceId));
  }, [currentUser?.id, isDemoPath, pageWorkspaceId]);

  const membershipSummary = useMembershipNotifications(isDemoPath ? null : currentUser?.id);
  const visitorId = !isDemoPath && personalOnly ? currentUser?.id : null;
  const accountRefresh = React.useRef(null);
  React.useEffect(() => () => {
    const pending = accountRefresh.current;
    accountRefresh.current = null;
    pending?.abort();
  }, [visitorId]);
  React.useEffect(() => {
    // Each successful summary poll can retry a temporary account refresh failure.
    if (!visitorId || !membershipSummary?.hasMembership || accountRefresh.current) return;
    const controller = new AbortController();
    accountRefresh.current = controller;
    authService.me({ signal: controller.signal }).then(user => {
      if (!controller.signal.aborted && user?.id === visitorId && !user.needsAssignment) {
        setCurrentUser(current => current?.id === visitorId && current.needsAssignment ? user : current);
      }
    }).catch(() => {}).finally(() => {
      if (accountRefresh.current === controller) accountRefresh.current = null;
    });
  }, [membershipSummary, visitorId]);

  // 整体界面缩放：仅在桌面端的主应用视图生效（分享/登录/加载页强制 1，避免它们被缩放却没有控件可复位）。
  // 用 layoutEffect 在绘制前应用，避免刷新时从 100% 跳到已保存缩放的闪烁。
  React.useLayoutEffect(() => {
    applyDocumentZoom(effectiveZoom);
    return () => applyDocumentZoom(1);
  }, [effectiveZoom]);

  const previewScope = React.useMemo(() => !isDemoPath && currentUser?.id && pageWorkspaceId !== undefined
    ? { userId: currentUser.id, organizationId: currentUser.organization_id, unitId: pageWorkspaceId } : undefined,
  [currentUser?.id, currentUser?.organization_id, pageWorkspaceId, isDemoPath]);
  // Demo albums use the public catalog even when account details arrive later.
  const projectListUser = isDemoPath ? null : currentUser;
  const projectListRevision = isDemoPath ? 0 : workspaceRevision;
  const listScope = React.useMemo(() => ({
    demo: isDemoPath, scope: previewScope, user: projectListUser, workspaceRevision: projectListRevision,
  }), [isDemoPath, previewScope, projectListUser, projectListRevision]);
  const projectRequest = React.useRef(null);
  const projectListVersion = React.useRef(0);
  const searchOptions = React.useMemo(() => {
    const q = globalQuery.trim();
    if (!q || (!isDemoPath && (!currentUser?.id || pageWorkspaceId === undefined || personalOnly))) return null;
    return { q, demo: isDemoPath, headers: isDemoPath ? undefined : workspaceHeaders(pageWorkspaceId) };
  }, [globalQuery, currentUser?.id, pageWorkspaceId, personalOnly, isDemoPath]);
  const photoSearch = usePhotoSearchResults(searchOptions);
  const { list: photoSearchResults, loading: photoSearchLoading, error: photoSearchError, hasMore: photoSearchHasMore,
    total: photoSearchTotal, search: photoSearchMeta, phase: photoSearchPhase } = photoSearch;

  const preloadProjectDetail = React.useCallback(() => {
    if (ProjectDetail.preload) ProjectDetail.preload();
  }, []);

  const preloadCreateAlbum = React.useCallback(() => {
    if (CreateAlbumModal.preload) CreateAlbumModal.preload();
  }, []);

  const preloadNavItem = React.useCallback((key) => {
    if (key === 'scenery' && Scenery.preload) Scenery.preload();
    if (key === 'function') {
      MediaStudioNav.preload();
      WechatComposer.preload();
    }
    if (key === 'college-window') CollegeWindow.preload();
  }, []);

  // 相册排序：key=createdAt|eventDate，order=desc|asc；选择记在 localStorage
  const [projectSort, setProjectSort] = React.useState(() => {
    try {
      const saved = JSON.parse(String(localStorage.getItem('mamage_project_sort') || ''));
      if (saved && (saved.key === 'eventDate' || saved.key === 'createdAt') && (
      saved.order === 'asc' || saved.order === 'desc')) return saved;
    } catch (e) {/* ignore */}
    return { key: 'createdAt', order: 'desc' };
  });

  const [projectDateFilter, setProjectDateFilter] = React.useState(() => {
    try {
      const saved = JSON.parse(String(localStorage.getItem('mamage_project_date_filter') || ''));
      if (saved && typeof saved === 'object') {
        return {
          from: CALENDAR_DATE.test(saved.from) ? saved.from : '',
          to: CALENDAR_DATE.test(saved.to) ? saved.to : ''
        };
      }
    } catch (e) {/* ignore */}
    return { from: '', to: '' };
  });

  const projectListWorkspace = isDemoPath ? null : pageWorkspaceId;
  const loadProjects = React.useCallback(async (kw = '', page = 1, pageSize = PROJECT_PAGE_SIZE) => {
    projectRequest.current?.abort();
    const controller = new AbortController();
    projectRequest.current = controller;
    const normalizedKw = String(kw || '').trim();
    const normalizedPage = Number.isFinite(Number(page)) && Number(page) > 0 ? Math.floor(Number(page)) : 1;
    const normalizedPageSize = Number.isFinite(Number(pageSize)) && Number(pageSize) > 0 ? Math.floor(Number(pageSize)) : PROJECT_PAGE_SIZE;
    setProjectQuery(normalizedKw);
    setLoading(true);
    setError(null);
    if (!isDemoPath && (!projectListUser || projectListUser.needsAssignment || projectListWorkspace === undefined)) {
      setProjectResult(null);setProjectHasMore(false);setProjectTotal(0);setLoading(false);
      return;
    }
    try {
      // 后端分页接口：GET /api/projects/list?page=1&pageSize=24&keyword=xxx
      const response = await fetchProjectList({
        page: normalizedPage,
        pageSize: normalizedPageSize,
        keyword: normalizedKw || undefined,
        demo: isDemoPath, compact: true, signal: controller.signal,
        headers: isDemoPath ? undefined : workspaceHeaders(projectListWorkspace),
        sort: projectSort.key,
        order: projectSort.order,
        dateFrom: CALENDAR_DATE.test(projectDateFilter.from) ? projectDateFilter.from : undefined,
        dateTo: CALENDAR_DATE.test(projectDateFilter.to) ? projectDateFilter.to : undefined
      });
      if (controller.signal.aborted) return;

      const list = Array.isArray(response?.list) ? response.list : [];
      setProjectResult({ scope: listScope, list, compact: response?.view === 'compact', version: ++projectListVersion.current });
      setProjectPage(Number(response?.page) > 0 ? Number(response.page) : normalizedPage);
      setProjectHasMore(Boolean(response?.hasMore));
      setProjectTotal(Number(response?.total) || 0);
    } catch (err) {
      if (controller.signal.aborted) return;
      const message = err?.message || '获取项目列表失败';
      console.error('loadProjects error:', err);
      setError({ message, page: normalizedPage });
      setProjectResult(null);
      setProjectHasMore(false);
      setProjectTotal(0);
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [isDemoPath, projectSort, projectDateFilter, projectListUser, projectListWorkspace, listScope]);

  const handleInitialUploadHandled = React.useCallback(() => {
    setAlbumUploadIntent(null);
    try {clearAlbumUploadIntent(window.sessionStorage);} catch {/* Storage is optional. */}
    const url = new URL(window.location.href);
    if (readAlbumUploadIntent(url.href)) {
      url.searchParams.delete('upload');url.searchParams.delete('unitId');
      window.history.replaceState(window.history.state, '', url);
    }
  }, []);

  React.useEffect(() => {
    if (shouldLoadProjectList) loadProjects(globalQuery);
    return () => projectRequest.current?.abort();
  }, [shouldLoadProjectList, globalQuery, loadProjects]);

  React.useEffect(() => {
    setActiveProjectHeader(null);
  }, [currentProjectId]);


  React.useEffect(() => {
    if (!currentUser || isDemoPath) {
      setWorkspaceSnapshot(null);
      return undefined;
    }
    const controller = new AbortController();
    const save = data => {
      if (!controller.signal.aborted) setWorkspaceSnapshot({userId:currentUser.id, data});
    };
    const options = { signal: controller.signal, timeoutMs: 10000 };
    fetchWorkspaces(options).catch(error => {
      // The page's membership may have been removed since /users/me was read.
      if (error.status === 403 && !controller.signal.aborted) return fetchWorkspaces({ ...options, accountWorkspace: true });
      throw error;
    }).then(save, () => save(null));
    return () => controller.abort();
  }, [currentUser, isDemoPath, workspaceRevision]);

  const handleWorkspaceChange = React.useCallback(async raw => {
    setWorkspaceSwitching(true);
    try {
      await setActiveWorkspace(raw === 'legacy' ? null : Number(raw));
      window.location.assign('/');
    } catch (error) {
      Toast.error(error?.message || '切换工作空间失败');
      setWorkspaceSwitching(false);
    }
  }, []);

  React.useEffect(() => {
    if (!currentUser || !albumUploadIntent?.unitId || !workspaceInfo ||
    Number(workspaceInfo.activeUnitId) === Number(albumUploadIntent.unitId)) return undefined;
    if (!workspaceInfo.units?.some((unit) => Number(unit.id) === Number(albumUploadIntent.unitId))) {
      handleInitialUploadHandled();
      Toast.warning('当前账号无权进入该相册所属的小组');
      return undefined;
    }
    let cancelled = false;
    setWorkspaceSwitching(true);
    setActiveWorkspace(Number(albumUploadIntent.unitId)).then(() => {
      if (!cancelled) window.location.replace(buildAlbumUploadUrl(albumUploadIntent.projectId, albumUploadIntent.unitId, window.location.origin));
    }).catch((error) => {
      if (!cancelled) {
        setWorkspaceSwitching(false);handleInitialUploadHandled();
        Toast.error(error?.message || '无法进入上传相册');
      }
    });
    return () => {cancelled = true;};
  }, [currentUser, albumUploadIntent, workspaceInfo, handleInitialUploadHandled]);

  const openAlbumShare = React.useCallback((album) => {
    if (!album?.id || !workspaceInfo?.activeUnitId ||
    Number(album.unitId) !== Number(workspaceInfo.activeUnitId)) {
      Toast.warning('请先切换到所属的工作空间');
      return;
    }
    setWorkspacePanelPhotoIds([]);
    setAlbumShareProject(album);
    setWorkspacePanelOpen(true);
  }, [workspaceInfo]);

  React.useEffect(() => {
    if (typeof window === 'undefined') {
      setMountTransferStation(true);
      return undefined;
    }
    let canceled = false;
    const mount = () => {
      if (!canceled) setMountTransferStation(true);
    };
    const idleId = typeof window.requestIdleCallback === 'function' ?
    window.requestIdleCallback(mount, { timeout: 1600 }) :
    window.setTimeout(mount, 900);
    return () => {
      canceled = true;
      if (typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId);
      } else {
        window.clearTimeout(idleId);
      }
    };
  }, []);

  // load current user on app start (fetch permissions from backend)
  React.useEffect(() => {
    let canceled = false;
    (async () => {
      setAuthLoading(true);
      try {
        await Promise.all([iamLoginPending, oidcLoginPending].filter(Boolean));
        const token = typeof authService.getToken === 'function' ? authService.getToken() : null;
        if (!token) {if (!canceled) setCurrentUser(null);return;}
        const u = await authService.me();
        if (canceled) return;
        // u now includes permissions array from backend: { id, username, role, permissions: [...] }
        setCurrentUser(u);
      } catch (e) {
        if (!canceled && e?.code !== 'AUTH_SESSION_CHANGED') setCurrentUser(null);
      } finally {
        if (!canceled) setAuthLoading(false);
      }
    })();
    return () => {canceled = true;};
  }, []);

  const updateHeaderSearch = React.useCallback((query, scope = 'local') => {
    if (scope === 'global') {
      navigatePhotoSearch(query, { location: isDemoPath ? '/demo' : '/' });
      return;
    }
    const url = new URL(window.location.href);
    const projectId = url.searchParams.get('projectId');
    const folderId = url.searchParams.get('folder');
    if (!projectId && folderSearchScope?.folderId === (folderId || 'all')) {
      // Keep the folder workspace’s save-before-search behavior.
      setFolderSearchRequest({ q: query, folderId: folderSearchScope.folderId });
      return;
    }
    if (query && !projectId && !folderId) {
      url.pathname = isDemoPath ? '/demo' : '/';
      url.searchParams.delete('sharedFolder');
    }
    navigatePhotoSearch(query, { location: url });
  }, [folderSearchScope, isDemoPath]);
  const handleSearchClear = React.useCallback(() => {
    setKeyword('');
    updateHeaderSearch('');
  }, [updateHeaderSearch]);
  const handleSearchSubmit = React.useCallback((scope = 'local') => {
    const trimmed = keyword.trim();
    if (!trimmed && scope !== 'global' && (currentProjectId || folderSearchScope)) handleSearchClear();
    else {
      const submitted = trimmed || searchSuggestion;
      setKeyword(submitted);
      updateHeaderSearch(submitted, scope);
    }
  }, [keyword, currentProjectId, folderSearchScope, handleSearchClear, searchSuggestion, updateHeaderSearch]);

  const closePhotoPreview = React.useCallback(() => closeMediaRoute('previewId'), []);

  const handleSelectProject = React.useCallback((projectId, photo = {}, location) => {
    handleInitialUploadHandled();
    const photoId = photo?.photoId == null ? null : String(photo.photoId).trim() || null;
    try {
      const url = new URL(window.location.href);
      url.pathname = isDemoPath ? '/demo' : '/';
      ['q', 'previewId', 'upload', 'unitId'].forEach((key) => url.searchParams.delete(key));
      url.searchParams.set('projectId', projectId);
      url.searchParams.delete('focusPhotoId');
      if (photoId) url.searchParams.set('photoId', photoId);else
      url.searchParams.delete('photoId');
      const desktopSort = location?.desktopSort;
      const initialViews = desktopSort ? { desktopSort } : {};
      if (location?.activitySectionId) initialViews.activitySection = { projectId, sectionId: location.activitySectionId };
      if (navigate(url, { initialViews })) {
        if (location && location.unitId !== undefined && pageWorkspaceId !== undefined &&
          Number(location.unitId || 0) === Number(pageWorkspaceId || 0)) {
          storeHeaderLocation(albumLocationCache, albumHeaderLocationKey(url, currentUser?.id, pageWorkspaceId), location, url);
          if (location.albumPreview) {
            setOpenedDesktopAlbum({ album: location.albumPreview, scope: previewScope, key: getNavigation().getSnapshot().entry.key });
          }
        }
        setPendingOpenPhotoSrc(photo?.src || null);
      }
    } catch (e) {


      // ignore
    }}, [handleInitialUploadHandled, isDemoPath, currentUser?.id, pageWorkspaceId, albumLocationCache, previewScope]);
  const handleBackToList = React.useCallback(() => {
    handleInitialUploadHandled();
    const url = new URL(window.location.href);
    url.pathname = isDemoPath ? '/demo' : '/';
    ['projectId', 'focusPhotoId', 'photoId', 'q', 'previewId'].forEach((key) => url.searchParams.delete(key));
    goBack(url);
  }, [isDemoPath, handleInitialUploadHandled]);
  const headerReturnRef = React.useRef(null);
  React.useEffect(() => {
    if (!currentProjectId) {
      headerReturnRef.current = null;
      return;
    }
    const previous = route.entry.previous?.url;
    if (previous && !new URL(previous, window.location.origin).searchParams.has('projectId')) {
      headerReturnRef.current = { projectId: currentProjectId, url: previous };
    }
  }, [currentProjectId, route.entry.previous]);
  const handleAlbumHeaderBack = () => {
    handleInitialUploadHandled();
    const url = new URL(window.location.href);
    url.pathname = isDemoPath ? '/demo' : '/';
    ['projectId', 'focusPhotoId', 'photoId', 'q', 'previewId'].forEach(key => url.searchParams.delete(key));
    const parent = headerReturnRef.current;
    goBack(parent?.projectId === currentProjectId ? parent.url : url, {
      acceptPrevious: previous => new URL(previous, url).searchParams.get('projectId') !== currentProjectId,
    });
  };
  const handleGoHome = React.useCallback(() => {
    handleInitialUploadHandled();
    navigate(isDemoPath ? '/demo' : '/');
  }, [isDemoPath, handleInitialUploadHandled]);







  const handleProjectPrevPage = React.useCallback(() => {
    if (loading || projectPage <= 1) return;
    loadProjects(projectQuery, projectPage - 1, PROJECT_PAGE_SIZE);
  }, [loading, projectPage, projectQuery, loadProjects]);

  const handleProjectNextPage = React.useCallback(() => {
    if (loading || !projectHasMore) return;
    loadProjects(projectQuery, projectPage + 1, PROJECT_PAGE_SIZE);
  }, [loading, projectHasMore, projectPage, projectQuery, loadProjects]);

  React.useEffect(() => {
    if (window.location.pathname === '/login' && readAlbumUploadIntent(window.location.href)) {
      navigate('/' + window.location.search, { replace: true });
    }
  }, []);
  React.useEffect(() => {
    const url = new URL(route.url, window.location.origin),params = url.searchParams;
    if (url.pathname.startsWith('/share/')) return;
    const intent = readAlbumUploadIntent(url.href);
    setAlbumUploadIntent(intent);
    if (intent) rememberAlbumUploadIntent(window.sessionStorage, intent);
    if (url.pathname === '/login' && currentUser && !intent) {navigate('/', { replace: true });return;}
    if (currentUser?.needsAssignment && !['/personal', '/account', '/privacy', '/about'].includes(url.pathname)) {
      navigate('/personal', { replace: true });return;
    }
    const page = { '/about': 'about', '/account': 'account', '/privacy': 'privacy', '/scenery': 'scenery', '/personal': 'personal',
      '/college-window': 'college-window' }[url.pathname] || (groupRescue ? 'group-rescue' : null);
    setSelectedNav(page || (activeMediaPlatform ? 'function' : 'projects'));
    const projectId = !page && !activeMediaPlatform ? params.get('projectId') : null;
    setCurrentProjectId(projectId);
    setPendingOpenPhotoId(projectId ? params.get('photoId') : null);
    setKeyword(params.get('q') || '');
    setFolderSearchRequest(null);
    resetHeaderPanel();
  }, [route.url, activeMediaPlatform, groupRescue, currentUser, globalQuery, resetHeaderPanel]);
  const previewId = routeUrl.searchParams.get('previewId');
  const previewPhoto = previewId && (routeUrl.pathname === '/scenery'
    ? canViewScenery && sceneryPreview?.user === currentUser?.id && sceneryPreview?.unit === pageWorkspaceId
      && String(sceneryPreview.photo.id) === previewId ? sceneryPreview.photo : null
    : photoSearchResults.find(photo => String(photo.id) === previewId));
  React.useEffect(() => {
    if (previewPhoto) openMediaRoute(previewPhoto.id, 'previewId');
  }, [previewPhoto]);

  const canUseMediaStudio = Boolean(
    currentUser &&
    Array.isArray(currentUser.permissions) &&
    currentUser.permissions.includes('ai.generate')
  );
  const [reportLookup, showReportLookup, closeReportLookup] = useNavigationLayer('reportLookup', previewScope);
  const openReportLookup = canUseMediaStudio && libraryRoute && !routeUrl.searchParams.has('sharedFolder') &&
    previewScope && !personalView && !workspaceSwitching && !reviewingAlbumTransfer
    ? query => showReportLookup({ query }) : null;

  // Keep the handoff within this visit and workspace. No article text or
  // source links in browser history, and no edits until the writer confirms.
  const openWriting = canUseMediaStudio && previewScope && !personalView && !workspaceSwitching
    ? ({ eventId, id, title, projectId, albums }, key = 'press_release') => {
      const channel = MEDIA_STUDIO_PLATFORMS.find(item => item.key === key);
      if (!eventId || !id || !channel || !navigate(channel.path)) return;
      const matchAlbums = albums?.filter(album => !album.needsReview).map(({ projectId, title }) => ({ projectId, title }));
      setWritingFrom({ key: getNavigation().getSnapshot().entry.key, scope: previewScope,
        intent: { eventId, assetId: id, name: title, projectId, matchAlbums } });
    } : undefined;
  // Drafts travel in memory only. Bind to the new history entry so Back never replays an import.
  const transferManuscript = canUseMediaStudio && previewScope && !workspaceSwitching
    ? (destination, draft) => {
      if (!destination?.path || !navigate(destination.path)) return false;
      setWritingFrom({ key: getNavigation().getSnapshot().entry.key, scope: previewScope, draft });
      return true;
    } : undefined;
  const writingHere = writingFrom && writingFrom.key === route.entry.key && writingFrom.scope === previewScope;
  const manuscriptProps = {
    incoming: writingHere ? writingFrom.draft : null,
    activityIntent: writingHere ? writingFrom.intent : undefined,
    onDismiss: () => setWritingFrom(null),
    onTransfer: transferManuscript,
  };
  React.useEffect(() => {
    if (writingFrom && !writingHere) setWritingFrom(null);
  }, [writingFrom, writingHere]);

  // 无 ai.generate 权限的人直接访问编辑台 URL（如 /wechat）时，弹回项目列表
  React.useEffect(() => {
    if (selectedNav !== 'function') return;
    if (!currentUser) return; // 未登录/加载中：渲染层兜底
    if (canUseMediaStudio) return;
    setSelectedNav('projects');
    setCurrentProjectId(null);
    navigate('/', { replace: true });
  }, [selectedNav, currentUser, canUseMediaStudio]);

  const normalizedProjects = React.useMemo(() => {
    if (!projectResult || projectResult.scope !== listScope) return [];
    return normalizeProjectCards(projectResult);
  }, [projectResult, listScope]);

  const showLibraryCards = isDemoPath && selectedNav === 'projects' && !personalView && !currentProjectId;
  const currentProject = React.useMemo(() => {
    if (!currentProjectId || reviewingAlbumTransfer) return null;
    const sid = String(currentProjectId);
    if (openedDesktopAlbum && openedDesktopAlbum.key === route.entry.key && openedDesktopAlbum.scope === previewScope &&
      String(openedDesktopAlbum.album.id) === sid) return openedDesktopAlbum.album;
    return normalizedProjects.find((project) => String(project.id) === sid) || null;
  }, [normalizedProjects, currentProjectId, reviewingAlbumTransfer, openedDesktopAlbum, route.entry.key, previewScope]);
  const activeWorkspaceUnit = workspaceInfo?.units?.find(unit => Number(unit.id) === Number(workspaceInfo.activeUnitId));
  const activeWorkspaceRole = activeWorkspaceUnit?.role;
  const canShareWorkspace = Boolean(workspaceInfo?.activeUnitId && (
  workspaceInfo.collegeAdmin || ['editor', 'manager'].includes(activeWorkspaceRole)));

  const projectHeader = React.useMemo(() => {
    if (!currentProjectId) return null;
    const fallback = currentProject ? {
      id: currentProject.id,
      title: currentProject.title,
      subtitle: currentProject.subtitle,
      description: currentProject.description,
      originLabel: currentProject.originLabel,
      count: currentProject.count,
      createdText: localMinute(currentProject.createdAt),
      updatedText: localMinute(currentProject.updatedAt),
      coverSrc: currentProject.coverSrc || currentProject.cover || currentProject.thumbnails?.[0] || currentProject.images?.[0] || ''
    } : {};
    return {
      ...fallback,
      ...(activeProjectHeader || {})
    };
  }, [activeProjectHeader, currentProject, currentProjectId]);

  const projectHeaderReady = Boolean(projectHeader && (
  projectHeader.title ||
  projectHeader.description ||
  projectHeader.subtitle ||
  projectHeader.createdText ||
  projectHeader.updatedText ||
  projectHeader.count !== undefined)
  );
  const projectHeaderTitle = currentProjectId ?
  projectHeaderReady ? projectHeader?.title || '未命名相册' : '正在加载相册' :
  'MaMage 图库';
  React.useLayoutEffect(() => {
    const content = headerAlbumContentRef.current;
    if (!isMobileHeader || !currentProjectId || !content) return undefined;
    // Include the wrapped title and any late-arriving folder path in the unfolding surface.
    const measure = () => content.parentElement.style.setProperty('--album-unfold-height', `${content.scrollHeight + 2}px`);
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    followGlass(content.parentElement);
    measure();
    return () => observer.disconnect();
  }, [isMobileHeader, currentProjectId, projectInfoOpen, projectHeaderTitle]);
  const projectHeaderDescription = String(projectHeader?.description || projectHeader?.subtitle || '').trim();
  const projectHeaderOrigin = String(projectHeader?.originLabel || '').trim();
  const projectHeaderDescriptionText = currentProjectId ?
  projectHeaderReady ? projectHeaderDescription || '暂无描述' : '正在同步照片信息' :
  '';
  const projectHeaderMeta = React.useMemo(() => {
    if (!projectHeader) return [];
    if (currentProjectId && !projectHeaderReady) return ['读取照片信息'];
    const items = [];
    const countValue = Number(projectHeader.count);
    if (Number.isFinite(countValue)) {
      items.push(`${countValue} 张照片`);
    } else {
      items.push(`${projectHeader.count || 0} 张照片`);
    }
    items.push(`创建 ${projectHeader.createdText || '-'}`);
    items.push(`更新 ${projectHeader.updatedText || '-'}`);
    return items;
  }, [currentProjectId, projectHeader, projectHeaderReady]);

  const userName = String(currentUser?.name || currentUser?.displayName || '账户').trim() || '账户';
  const workspaceLabel = activeWorkspaceUnit?.name || (workspaceInfo ? '历史相册' : isDemoPath ? 'MaMage 图库' : '相册库');
  const headerLocationKey = albumHeaderLocationKey(routeUrl, currentUser?.id, pageWorkspaceId);
  const albumHeaderInfo = currentProjectId ? <AlbumHeaderInfo
    key={headerLocationKey} open={projectInfoOpen && routeUrl.searchParams.get('projectId') === currentProjectId} mobile={isMobileHeader}
    title={projectHeaderTitle} meta={projectHeaderMeta} description={projectHeaderDescriptionText} origin={projectHeaderOrigin}
    workspace={workspaceLabel} workspaceId={currentUser ? pageWorkspaceId : undefined}
    locationKey={headerLocationKey} locationCache={albumLocationCache} url={routeUrl} demo={isDemoPath} desktopSort={route.entry.views.desktopSort} /> : null;
  const albumMobileHeader = Boolean(currentProjectId && isMobileHeader);
  const changeHeaderMenu = (menu, open) => {
    setHeaderPanel(current => open ? menu : current === menu ? null : current);
  };

  const wechatViewKey = canUseMediaStudio && pageWorkspaceId !== undefined
    ? `mamage.wechat.view:${currentUser.id}:${pageWorkspaceId ?? 'legacy'}` : null;
  const observing = routeUrl.searchParams.get('view') === 'monitor';
  React.useEffect(() => {
    if (!wechatViewKey || activeMediaPlatform?.editor !== 'wechat' || workspaceSwitching) return;
    try {
      if (observing) sessionStorage.setItem(wechatViewKey, 'monitor');
      else sessionStorage.removeItem(wechatViewKey);
    } catch { /* The URL remains authoritative without tab storage. */ }
  }, [wechatViewKey, activeMediaPlatform, observing, workspaceSwitching]);

  const handleNavigateScenery = React.useCallback(() => {
    navigate('/scenery');
  }, []);

  // Only the generic studio entry resumes the last WeChat tab. Explicit links and handoffs keep their target.
  const handleNavigateFunction = React.useCallback(() => {
    let monitor = false;
    try { monitor = wechatViewKey && sessionStorage.getItem(wechatViewKey) === 'monitor'; } catch { /* optional */ }
    navigate(monitor ? WECHAT_MONITOR_PATH : DEFAULT_MEDIA_PLATFORM.path);
  }, [wechatViewKey]);

  const handleNavigatePrivacy = React.useCallback(() => {
    navigate('/privacy');
  }, []);

  const handleNavigateAbout = React.useCallback(() => {
    navigate('/about');
  }, []);

  const handleNavigateAccount = React.useCallback(() => {
    navigate('/account');
  }, []);

  const handleLogout = React.useCallback(async () => {
    try {
      await authService.logout();
      setCurrentUser(null);
      navigate('/login?signed_out=1', { replace: true });
    } catch (e) {
      console.error(e);
    }
  }, []);

  const navItems = React.useMemo(() => [
  ...(!personalOnly ? [{ key: 'projects', label: '项目', onClick: handleGoHome }] : []),
  ...(canViewScenery ? [{ key: 'scenery', label: '风景', onClick: handleNavigateScenery }] : []),
  { key: 'personal', label: '个人工具', onClick: () => navigate('/personal') },
  ...(canUseMediaStudio ? [{ key: 'function', label: '全媒体编辑台', onClick: handleNavigateFunction }] : []),
  ...(currentUser?.canManageCollegeWindow ? [{ key: 'college-window', label: '学院窗', onClick: () => navigate('/college-window') }] : []),
  { key: 'about', label: '关于', onClick: handleNavigateAbout }],
  [personalOnly, canViewScenery, canUseMediaStudio, currentUser?.canManageCollegeWindow, handleGoHome, handleNavigateAbout, handleNavigateFunction, handleNavigateScenery]);

  const selectMainNav = value => navItems.find(item => item.key === value)?.onClick();

  // Reserve the brand, album title and controls. GlassTabs md adds 28px of
  // padding and a 4px gap to each 13px CJK label. Permissions change the tab set.
  const tabsWidth = navItems.reduce((width, item) => width + 32 + item.label.length * 13, 4);
  const narrowAlbumBar = useMaxWidth(Math.round((892 + tabsWidth) * effectiveZoom));
  const foldAlbumNav = Boolean(currentProjectId && !isMobileHeader && narrowAlbumBar);
  React.useEffect(() => {
    if (!foldAlbumNav && !isMobileHeader) {
      setHeaderPanel(current => current === 'navigation' ? null : current);
    }
  }, [foldAlbumNav, isMobileHeader]);

  const navigationMenu = <HeaderNavigationMenu brand={!isMobileHeader} open={headerPanel === 'navigation'}
    onOpenChange={open => changeHeaderMenu('navigation', open)}>
    {navItems.map(item =>
      <button key={item.key} type="button" data-glass-item=""
        className={`mamage-mobile-nav-item${selectedNav === item.key ? ' is-active' : ''}`}
        aria-current={selectedNav === item.key ? 'page' : undefined}
        onPointerEnter={() => preloadNavItem(item.key)}
        onFocus={() => preloadNavItem(item.key)}
        onClick={() => {
          changeHeaderMenu('navigation', false);
          item.onClick();
        }}>
        {item.label}
      </button>)}
  </HeaderNavigationMenu>;

  const handleProjectSortSelect = React.useCallback(({ key, order }) => {
    setProjectSort({ key, order });
    try {localStorage.setItem('mamage_project_sort', JSON.stringify({ key, order }));} catch (e) {/* ignore */}
  }, []);

  // 时间筛选（闭区间）：活动时间优先，没填的相册按创建日期参与筛选
  const persistProjectDateFilter = React.useCallback((next) => {
    try {localStorage.setItem('mamage_project_date_filter', JSON.stringify(next));} catch (e) {/* ignore */}
  }, []);
  const handleProjectDateFilterChange = React.useCallback((patch) => {
    setProjectDateFilter((prev) => {
      const next = { ...prev, ...patch };
      persistProjectDateFilter(next);
      return next;
    });
  }, [persistProjectDateFilter]);

  const projectGrid = showLibraryCards && <>
    <div className="project-grid">
      {loading ? <div className="mamage-grid-state"><AppLoadingState title="正在加载相册" compact /></div>
        : error ? <div className="mamage-grid-state"><SearchFailure error={error}
          onRetry={() => loadProjects(projectQuery, error.page)} /></div>
        : normalizedProjects.length ? <ProjectCards items={normalizedProjects} demo
          onOpen={handleSelectProject} onHoverIntent={preloadProjectDetail} />
        : <div className="mamage-grid-state"><Empty description="暂无相册" /></div>}
    </div>
    {!loading && !error && (projectPage > 1 || projectHasMore) && <nav className="app-project-pager" aria-label="相册分页">
      <Button size="small" disabled={projectPage <= 1} onClick={handleProjectPrevPage}>上一页</Button>
      <Text type="tertiary">第 {projectPage} 页{projectTotal > 0 && ` / 共 ${Math.ceil(projectTotal / PROJECT_PAGE_SIZE)} 页（共 ${projectTotal} 个相册）`}</Text>
      <Button size="small" disabled={!projectHasMore} onClick={handleProjectNextPage}>下一页</Button>
    </nav>}
  </>;

  const handleInitialPhotoOpened = React.useCallback((photoId) => {
    setPendingOpenPhotoSrc(null);
  }, []);


  const projectToolbar = <ProjectLibraryToolbar sort={projectSort} dateFilter={projectDateFilter}
  onSortChange={handleProjectSortSelect} onDateFilterChange={handleProjectDateFilterChange} />;

  const uploadWorkspacePending = Boolean(albumUploadIntent?.unitId &&
  Number(workspaceInfo?.activeUnitId) !== Number(albumUploadIntent.unitId));
  const galleryOpening = React.useRef(null);
  const galleryOpeningChecked = React.useRef(false);
  const galleryUnit = workspaceHeaders(workspaceInfo?.activeUnitId === undefined
    ? currentUser?.activeUnitId : workspaceInfo.activeUnitId)['x-mamage-unit-id'];
  const openingKey = !authLoading && currentUser?.id && !personalView && currentProjectId &&
    !isDemoPath && pageWorkspaceId !== undefined && !uploadWorkspacePending && !reviewingAlbumTransfer &&
    routeUrl.pathname === '/' && routeUrl.searchParams.get('projectId') === String(currentProjectId)
    ? JSON.stringify([currentProjectId, currentUser.id, stationOrganization, pageWorkspaceId, galleryUnit]) : null;
  const openingBlocked = Boolean(routeQuery.trim() || albumUploadIntent || routeUrl.searchParams.has('upload'));
  React.useLayoutEffect(() => () => {
    galleryOpening.current?.cancel();
    galleryOpening.current = null;
    galleryOpeningChecked.current = false;
  }, [openingKey]);
  // Start alongside the lazy detail without changing its Suspense boundary.
  React.useLayoutEffect(() => {
    if (workspaceSwitching) galleryOpening.current?.cancel();
    if (!openingKey || galleryOpeningChecked.current) return;
    galleryOpeningChecked.current = true;
    if (!openingBlocked && !workspaceSwitching) {
      galleryOpening.current = startProjectGalleryOpening(currentProjectId, galleryUnit);
    }
  }, [openingKey, openingBlocked, workspaceSwitching, currentProjectId, galleryUnit]);

  if (authLoading) {
    return (
      <div style={{ width: '100%', height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <AppLoadingState title="正在检查登录状态" subtitle="马上进入图库" />
      </div>);

  }

  if (!currentUser && !isDemoPath) {
    // 隐私说明对未登录访客开放（合规惯例），从登录页可直达
    if (selectedNav === 'privacy') {
      return (
        <div style={{ minHeight: '100vh', padding: '32px 16px' }}>
          <LazyPanel title="正在打开隐私说明">
            <PrivacyPage
              onBack={() => {
                setSelectedNav('projects');
                navigate('/login');
              }} />
            
          </LazyPanel>
        </div>);

    }
    return (
      <LazyPanel title="正在打开登录页">
        <AuthPage onAuthenticated={async () => {
          try {
            const user = await authService.me();
            if (!user) throw Error('登录状态未能确认，请重试');
            setCurrentUser(user);
          } catch (error) {Toast.error(error?.message || '登录状态未能确认，请重试');}
        }} />
      </LazyPanel>);

  }

  const columnWorkspace = !personalView && folderStyle === 'classic' && !currentProjectId && selectedNav === 'projects' && !photoSearchMode && currentUser && !isDemoPath;
  const workspaceHasCreateDock = selectedNav === 'projects' && !photoSearchMode && Boolean(currentUser);
  const showCreateAlbum = !personalView && !isDemoPath && !currentProjectId && !workspaceHasCreateDock && canAll('projects.create');
  const appFooter = <footer className="mamage-footer" style={{ textAlign: 'center' }}>
    MaMage 校园图库 © {new Date().getFullYear()} ·{' '}
    <button type="button" onClick={handleNavigatePrivacy}
    style={{ border: 'none', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer', textDecoration: 'underline' }}>
      隐私说明
    </button>
  </footer>;

  return (
    <div className="mamage-shell" style={{ '--glass-blur': `${displaySettings.appearance.blur}px` }}>
      <LiquidGlassDefs />
      <div className="mamage-dynamic-backdrop" aria-hidden="true" />
      <header className={`mamage-header${currentProjectId ? ' is-project-detail' : ''}${isMobileHeader ? ' is-mobile-header' : ' is-desktop-header'}`}
      data-title-open={isMobileHeader && projectInfoOpen} data-search-open={isMobileHeader && headerPanel === 'search'}
      data-nav-folded={foldAlbumNav} data-header-panel={headerPanel || 'idle'}>
        <div className={`mamage-topbar${currentProjectId ? ' is-project-detail' : ''}`} data-create-visible={showCreateAlbum}>
          <div className="mamage-nav-brand-slot" ref={albumMobileHeader ? headerInfoRef : undefined}>
            {isMobileHeader ? <div className="mamage-nav-brand-group mamage-header-glass" data-glass-host={albumMobileHeader ? '' : undefined}
              data-album-header-surface={albumMobileHeader ? '' : undefined}
              data-open={albumMobileHeader && projectInfoOpen}>
              {albumMobileHeader && <GlassLayer swell={false}
                tint={albumMobileHeader && projectInfoOpen ? .88 : .65} />}
              <div className="mamage-nav-brand-content" ref={headerAlbumContentRef}>
                <div className="mamage-brand-area">
                  {isMobileHeader && (currentProjectId ? <button type="button"
                    className="mamage-menu-trigger is-back" aria-label="返回上一页" onClick={handleAlbumHeaderBack}>
                    <IconChevronLeft />
                  </button> : navigationMenu)}
                  <button type="button"
                    ref={albumMobileHeader ? headerTitleRef : undefined}
                    onClick={albumMobileHeader ? toggleProjectInfo : handleBackToList}
                    className={`mamage-brand-button${albumMobileHeader ? ' is-project-title' : ''}`}
                    title={albumMobileHeader ? '查看相册信息' : currentProjectId ? '返回项目列表' : '返回首页'}
                    aria-expanded={albumMobileHeader ? projectInfoOpen : undefined}
                    aria-controls={albumMobileHeader ? 'mamage-album-header-info' : undefined}>
                    {albumMobileHeader ? <>
                      <span className="mamage-project-title-text">{projectHeaderTitle}</span>
                      <IconChevronRight className="mamage-album-info-chevron" aria-hidden="true" />
                    </> : <span className="mamage-brand-name">{isMobileHeader ? 'MaMage 图库' : 'MaMage'}</span>}
                  </button>
                </div>
                {albumMobileHeader ? albumHeaderInfo : null}
              </div>
            </div> : foldAlbumNav ? navigationMenu :
              <GlassButton material="clear" pull={false} className="mamage-brand-button mamage-nav-home mamage-header-glass"
                title="返回工作台首页" onClick={handleGoHome}>MaMage</GlassButton>}
          </div>

          {currentProjectId && !isMobileHeader &&
            <div className="mamage-desktop-project-notch mamage-header-glass" data-glass-host="" ref={headerInfoRef}>
              <GlassLayer swell={false} />
              <button type="button" className="mamage-menu-trigger is-back" aria-label="返回上一页"
                title="返回上一页" onClick={handleAlbumHeaderBack}><IconChevronLeft /></button>
              <button type="button" className="mamage-desktop-project-title" ref={headerTitleRef}
                title={projectHeaderTitle} aria-controls="mamage-album-header-info" aria-expanded={projectInfoOpen}
                onClick={toggleProjectInfo}>
                <span className="mamage-project-title-text">{projectHeaderTitle}</span>
                <IconChevronRight className="mamage-album-info-chevron" aria-hidden="true" />
              </button>
              {projectHeaderMeta.length > 0 ? <span className="mamage-notch-meta">{projectHeaderMeta[0]}</span> : null}
              {albumHeaderInfo}
            </div>}

          {!isMobileHeader && !foldAlbumNav &&
            <nav className="mamage-nav-links" aria-label="主导航">
              <GlassTabs aria-label="站点页面" className="mamage-nav-tabs"
                value={navItems.some(item => item.key === selectedNav) ? selectedNav : null}
                options={navItems.map(item => ({ value: item.key, label: item.label, 'aria-current': 'page' }))}
                onValueChange={selectMainNav} onReselect={selectMainNav} onItemIntent={preloadNavItem} />
            </nav>}

          <div className="mamage-nav-actions">
            <HeaderSearch groupRef={headerSearchGroupRef} inputRef={headerSearchRef} submitRef={headerSearchSubmitRef}
              keyword={keyword} onChange={setKeyword} onSearch={handleSearchSubmit} suggestion={searchSuggestion}
              onReportSearch={openReportLookup}
              scope={currentProjectId ? { type: 'album', key: currentProjectId, name: projectHeaderTitle }
                : folderSearchScope ? { type: folderSearchScope.folderId === 'all' ? 'workspace' : 'folder',
                  key: folderSearchScope.folderId, name: folderSearchScope.name } : null}
              defaultScope={folderSearchScope?.folderId === 'all' && !routeUrl.searchParams.has('folder') ? 'global' : 'local'}
              location={route.url} mobile={isMobileHeader} active={headerPanel === 'search'}
              revealOnSubmit={Boolean(isMobileHeader && headerPanel && headerPanel !== 'search')}
              personal={personalView} keepFocusOnClear={Boolean(currentProjectId)}
              onActiveChange={(open, focus) => {
                if (!open) setHeaderPanel(current => current === 'search' ? null : current);
                else if (focus) {
                  if (isMobileHeader) flushSync(() => setHeaderPanel('search'));
                  headerSearchRef.current?.focus({ preventScroll: true });
                } else if (isMobileHeader) setHeaderPanel('search');
              }}
              onClear={handleSearchClear} />

            {showCreateAlbum ?
            <GlassButton material="clear" pull={false}
              className="mamage-create-album"
              aria-label="新建相册" title="新建相册"
              onPointerEnter={preloadCreateAlbum}
              onFocus={preloadCreateAlbum}
              onClick={() => setCreateModalEntry(route.entry.key)}>
              
                  <span className="mamage-label-full">新建相册</span>
                  <span className="mamage-label-short">新建</span>
                  <IconPlus className="mamage-create-album-icon" />
                </GlassButton> :
            null}

            <div className={`mamage-account-group${membershipSummary?.total > 0 ? ' has-membership-notification' : ''}`}>
            <HeaderDisplaySettings appearance={displaySettings.appearance} onChange={displaySettings.update}
              open={headerPanel === 'settings'}
              onOpenChange={open => changeHeaderMenu('settings', open)} />
            {currentUser ?
              <GlassAccountMenu label={`${userName}，账户菜单${membershipSummary?.total ? `，${membershipSummary.total} 条组织通知` : ''}`} compactContent={albumMobileHeader ?
                <span className="mamage-album-avatar" aria-hidden="true">{Array.from(userName)[0]}</span> :
                isMobileHeader ? Array.from(userName)[0] : undefined}
              open={headerPanel === 'account'}
              onOpenChange={open => changeHeaderMenu('account', open)}
              workspace={workspaceInfo && !personalOnly ? {
                value: workspaceInfo.activeUnitId || 'legacy',
                onChange: handleWorkspaceChange,
                disabled: workspaceSwitching,
                options: [{ value: 'legacy', label: '历史相册' },
                  ...workspaceInfo.units.map(unit => ({ value: unit.id, label: unit.name }))],
              } : null}
              triggerContent={<>
                  <span className="mamage-user-name">{userName}</span>
                  {workspaceInfo ? <span className="mamage-user-email">
                    {personalView || personalOnly ? '个人工具' : workspaceLabel}
                  </span> : null}
                  <IconChevronRight className="mamage-user-chevron" />
                </>}>
                  {!personalOnly && <>
                    {workspaceInfo?.activeUnitId && <button type="button" data-account-action onClick={() => {
                      setAlbumShareProject(null);
                      setWorkspacePanelPhotoIds([]);
                      setWorkspacePanelOpen(true);
                    }}><Building2 aria-hidden="true" /><span>工作空间管理</span></button>}
                    <FolderStyleMenu value={folderStyle} onChange={setFolderStyle} />
                  </>}
                  <div className="mamage-account-actions">
                    {!personalView && <button type="button" data-account-action onClick={() => navigate('/personal')}>
                      <Wrench aria-hidden="true" /><span>个人工具</span>
                    </button>}
                    <button type="button" data-account-action onClick={handleNavigateAccount}>
                      <UserRound aria-hidden="true" /><span>账户信息</span>
                      {membershipSummary?.unreadCount > 0 && <span className="membership-menu-count"
                        aria-hidden="true">{membershipSummary.unreadCount}</span>}
                    </button>
                    {(currentUser?.canManageUserAccess || membershipSummary?.canReview || workspaceInfo?.access?.canManageMembers) &&
                      <button type="button" data-account-action onClick={() => {
                        if (!currentUser?.canManageUserAccess && workspaceInfo?.activeUnitId && workspaceInfo?.access?.canManageMembers) {
                          setAlbumShareProject(null);
                          setWorkspacePanelPhotoIds([]);
                          setWorkspacePanelTab('members');
                          setWorkspacePanelOpen(true);
                        } else navigate('/account#membership-requests');
                      }}>
                        <UsersRound aria-hidden="true" /><span>{currentUser?.canManageUserAccess ? '用户与权限' : '成员管理'}</span>
                        {membershipSummary?.pendingCount > 0 && <span className="membership-menu-count"
                          aria-hidden="true">{membershipSummary.pendingCount}</span>}
                      </button>}
                  </div>
                  <button type="button" data-account-action className="mamage-account-logout" onClick={handleLogout}>
                    <LogOut aria-hidden="true" /><span>退出账号</span>
                  </button>
              </GlassAccountMenu> :

              <button
                type="button"
                className="mamage-action-button is-secondary mamage-header-login"
                aria-label="管理员登录"
                onClick={() => {
                  try {
                    navigate('/login');
                    window.location.reload();
                  } catch (e) {
                    window.location.href = '/login';
                  }
                }}>
                
                {albumMobileHeader ? '登录' : '管理员登录'}
              </button>
              }
            </div>
          </div>
        </div>
      </header>

      <main ref={contentRef} className="mamage-content" style={{ padding: 'clamp(10px, 2.5vw, 24px)' }}>
        <div className="project-page">
          {currentProjectId && !isDemoPath ? <AlbumSharingStatus
            projectId={currentProjectId} unitId={workspaceInfo?.activeUnitId} suspended={workspacePanelOpen} /> : null}
          {personalView ? <LazyPanel title="正在打开个人工具"><PersonalWorkspace /></LazyPanel> : currentProjectId ?
          <LazyPanel title="正在加载相册">
              {uploadWorkspacePending || (!isDemoPath && pageWorkspaceId === undefined) ? <AppLoadingState title="正在打开相册" /> : <ProjectDetail
              key={`project-${currentProjectId}:${isDemoPath ? 'demo' : pageWorkspaceId ?? 'legacy'}${reviewingAlbumTransfer ? `:${route.entry.key}` : ''}`}
              galleryOpening={galleryOpening}
              projectId={currentProjectId}
              stationSelectionRef={stationSelectionRef}
              compactHeader={albumMobileHeader}
              initialProject={currentProject || null}
              currentUser={currentUser}
              onBack={handleBackToList}
              readOnly={isDemoPath}
              initialOpenPhotoId={pendingOpenPhotoId}
              initialOpenPhotoSrc={pendingOpenPhotoSrc}
              initialOpenUpload={Boolean(albumUploadIntent && String(albumUploadIntent.projectId) === String(currentProjectId))}
              onInitialUploadHandled={handleInitialUploadHandled}
              onInitialOpenPhotoHandled={handleInitialPhotoOpened}
              onProjectHeaderChange={setActiveProjectHeader}
              onFocusHeaderSearch={isMobileHeader ? focusHeaderSearch : undefined}
              onShareAlbum={!isDemoPath && canShareWorkspace ? openAlbumShare : null}
              reportScope={previewScope} onWriteReport={openWriting}
              shareUnitId={workspaceInfo?.activeUnitId}
              albumCopyReceipt={albumCopyReceipt} />
            }
            </LazyPanel> :

          selectedNav === 'projects' ?
          photoSearchMode ?
          <section className="app-search-page" aria-labelledby="global-search-title">
            <header className="app-search-page__header activity-lookup-header">
              <h1 id="global-search-title">{`“${globalQuery}”的搜索结果`}</h1>
              <div className="activity-lookup-actions">
                {openReportLookup && <Button size="small" aria-haspopup="dialog"
                  onClick={() => openReportLookup(globalQuery.trim())}>按报道找相册</Button>}
                <Button size="small" onClick={handleSearchClear}>清空搜索</Button>
              </div>
            </header>

            <div className="app-search-related">
              {searchOptions && previewScope && !workspaceSwitching && !photoSearch.unconfirmed && <LazySilent>
                <RelatedAlbums key={JSON.stringify([previewScope, workspaceRevision, globalQuery])}
                  query={searchOptions.q} scope={previewScope} onOpenAlbum={id => handleSelectProject(id)}
                  renderPreviews={list => <ProjectCards items={normalizeProjectCards({ list })} previewScope={previewScope}
                    onOpen={handleSelectProject} onHoverIntent={preloadProjectDetail} />} />
              </LazySilent>}
              {openReportLookup && !photoSearch.unconfirmed && <LazySilent>
                <RelatedReports key={JSON.stringify([previewScope, globalQuery])} query={globalQuery.trim()} scope={previewScope} onWrite={openWriting}
                  onOpenPhoto={id => openMediaRoute(id, 'previewId')}
                  onOpenAlbum={(projectId, activitySectionId) => handleSelectProject(projectId, null, { activitySectionId })} />
              </LazySilent>}
            </div>
            {!photoSearchLoading && <SearchCriteria search={photoSearchMeta} query={globalQuery} />}
            <SearchFeedback search={photoSearchMeta} loading={photoSearchLoading}
              phase={photoSearchPhase} found={photoSearchResults.length} displayedTotal={photoSearchResults.length}
              onRefresh={photoSearch.refresh}
              unconfirmed={photoSearch.unconfirmed} onUnconfirmed={() => photoSearch.setUnconfirmed(true)}
              onRelated={() => photoSearch.setRelated(true)}
              onStrict={() => photoSearch.setRelated(false)} />
            <SearchFailure error={photoSearchError} onRetry={photoSearch.retry} />

            {photoSearchLoading && !photoSearchResults.length && <SearchSkeleton count={4} />}
            {!photoSearchLoading && !photoSearchError && !photoSearchResults.length &&
              <SearchEmpty search={photoSearchMeta} unconfirmed={photoSearch.unconfirmed} />}

            {photoSearchResults.length > 0 && <section aria-labelledby={photoSearch.unconfirmed ? undefined : 'search-photos-title'}
              aria-label={photoSearch.unconfirmed ? '未确认照片列表' : undefined}>
              {!photoSearch.unconfirmed && <h2 id="search-photos-title">找到 {mediaCountLabel(photoSearchResults, photoSearchTotal)}</h2>}
              <div className="app-photo-search-grid">
                {photoSearchResults.map((photo, index) => <PhotoSearchResult key={photo.id ?? index}
                  photo={photo} index={index} demo={isDemoPath} workspaceId={pageWorkspaceId} onPreview={photo => openMediaRoute(photo.id, 'previewId')}
                  onAlbum={url => { handleInitialUploadHandled(); navigate(url); }} />)}
              </div>
              {photoSearchHasMore && <div className="app-search-page__more">
                <Button loading={photoSearchLoading} onClick={photoSearch.loadMore}>加载更多</Button>
              </div>}
            </section>}

            {isDemoPath && !photoSearch.unconfirmed && (error || normalizedProjects.length > 0 || (loading && !photoSearchLoading)) && <section
              className="app-search-project-results" aria-labelledby="search-albums-title">
              <h2 id="search-albums-title">相册结果</h2>
              {loading ? <SearchSkeleton count={4} /> : projectGrid}
            </section>}
          </section> :
          currentUser && !isDemoPath ?
          <LazyPanel title="正在加载我的桌面"><AlbumDesktop folderStyle={folderStyle} footer={appFooter} currentUser={currentUser} workspaceInfo={workspaceInfo} workspaceId={pageWorkspaceId}
            onOpen={handleSelectProject} onShare={canShareWorkspace ? openAlbumShare : undefined} sharingOpen={workspacePanelOpen}
            sort={projectSort}
            onSearchScopeChange={setFolderSearchScope} searchRequest={folderSearchRequest} /></LazyPanel> :

          <>
                  {projectToolbar}
                  {projectGrid}
                </> :

          selectedNav === 'scenery' ?
          canViewScenery ? <LazyPanel title="正在加载风景页">
            <Scenery key={`${currentUser.id}:${pageWorkspaceId || 'legacy'}`} unitId={pageWorkspaceId}
              onPreview={photo => {
                setSceneryPreview({ photo, user: currentUser.id, unit: pageWorkspaceId });
                openMediaRoute(photo.id, 'previewId');
              }} />
          </LazyPanel> : <Empty description="当前账号无权查看风景照片" /> :
          selectedNav === 'account' ?
          <LazyPanel title="正在加载账户页">
                <AccountPage currentUser={currentUser} membershipSummary={membershipSummary} onUpdated={setCurrentUser}
                onWorkspaceChanged={(unit) => {
                  if (Number(unit.organizationId) === Number(currentUser?.organization_id)) setWorkspaceRevision(value => value + 1);
                }} />
              </LazyPanel> :
          selectedNav === 'college-window' ?
          currentUser?.canManageCollegeWindow ?
          <LazyPanel title="正在加载学院窗">
            <CollegeWindow key={collegeWindowDraft.key} unitId={currentUser.activeUnitId} draft={collegeWindowDraft} />
          </LazyPanel> :
          <Empty description="当前账号或工作空间无权管理学院窗" /> :
          selectedNav === 'group-rescue' ?
          currentUser?.permissions?.includes('photos.edit') && currentUser.permissions.includes('photos.view') ?
          <LazyPanel title="正在加载合影救场">
            <GroupRescue key={`${currentUser.id}:${pageWorkspaceId || 'legacy'}`}
              resultPhotoId={routeUrl.searchParams.get('resultPhotoId')}
              canRun={workspaceLoaded && !workspaceInfo && currentUser.access?.photoReadScope !== 'own'} />
          </LazyPanel> :
          <Empty description="当前账号无权查看合影救场结果" /> :
          selectedNav === 'function' ?
          !activeMediaPlatform ? null : canUseMediaStudio ?
          <section className="media-studio-shell" aria-label="全媒体编辑台">
                <LazySilent>
                  <MediaStudioNav platforms={MEDIA_STUDIO_PLATFORMS} active={activeMediaPlatform} monitorPath={WECHAT_MONITOR_PATH}
                    onSelect={preloadMediaPlatform} onPreload={preloadMediaPlatform} />
                </LazySilent>
                <div className="media-studio-workspace">
                  {pageWorkspaceId === undefined ? <AppLoadingState title="正在打开工作空间" compact /> : activeMediaPlatform.editor === 'wechat' ?
              <LazyPanel title="正在加载推文编辑台">
                      <WechatComposer key={`${currentUser?.id}:${pageWorkspaceId || 'legacy'}`}
                currentUser={currentUser} workspaceId={pageWorkspaceId} {...manuscriptProps} />
                    </LazyPanel> :
              activeMediaPlatform.editor === 'video' ?
              <LazyPanel title="正在加载视频剪辑工作台">
                      <VideoEditor key={`${currentUser.id}:${pageWorkspaceId || 'legacy'}`} userId={currentUser.id} workspaceId={pageWorkspaceId}
                       incoming={manuscriptProps.incoming} activityIntent={manuscriptProps.activityIntent}
                       onDismiss={manuscriptProps.onDismiss} />
                    </LazyPanel> :

              <LazyPanel title={`正在加载${activeMediaPlatform.label}编辑台`}>
                      <AiNewsWriter key={`${currentUser?.id}:${pageWorkspaceId || 'legacy'}`}
                currentUser={currentUser} workspaceId={pageWorkspaceId}
                initialChannelKey={activeMediaPlatform.key} {...manuscriptProps} />
                    </LazyPanel>
              }
                </div>
              </section> :

          <div style={{ padding: 24, maxWidth: 560, margin: '0 auto' }}>
                  <Card title="无访问权限">
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      <Text>全媒体编辑台仅对管理员开放。</Text>
                      <div>
                        <Button
                    theme="solid"
                    type="primary"
                    onClick={() => {
                      setSelectedNav('projects');
                      setCurrentProjectId(null);
                      navigate('/', { replace: true });
                    }}>
                    
                          回到相册
                        </Button>
                      </div>
                    </div>
                  </Card>
                </div> :

          selectedNav === 'privacy' ?
          <LazyPanel title="正在打开隐私说明">
                <PrivacyPage onBack={handleBackToList} />
              </LazyPanel> :
          selectedNav === 'about' ?
          <div style={{ padding: 24, maxWidth: 720, margin: '0 auto' }}>
                <Card title="关于 MaMage" bordered>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10, lineHeight: 1.7 }}>
                    <Text>MaMage 是一套面向校园活动的照片/视频图库：按相册与活动环节组织媒体，支持批量上传、AI 智能打标与选片、人脸识别、时间轴浏览、跨相册中转与限时分享。</Text>
                <div style={{ display: 'flex', gap: 10, marginTop: 4 }}>
                  <button
                    type="button"
                    className="privacy-back-btn"
                    onClick={handleNavigatePrivacy}>
                    
                    隐私说明 →
                  </button>
                </div>
                <Text></Text>
                    <Text type="tertiary" size="small">照片存储于对象存储并经私有代理签名访问；AI 能力由本地视觉模型驱动。</Text>
                    <Text type="tertiary" size="small">© 2026 MaMage 校园图库</Text>
                  </div>
                </Card>
              </div> :

          <div style={{ padding: 24 }}><Text>该页面暂未实现</Text></div>

          }
        </div>
      </main>

      {previewPhoto && <LazySilent>
        <PhotoPreviewOverlay key={previewPhoto.id} visible
          mediaType={previewPhoto.mediaType} src={previewPhoto.thumbUrl} originalSrc={previewPhoto.url}
          videoSrc={previewPhoto.mediaType === 'video' ? previewPhoto.playbackUrl || previewPhoto.url : null}
          title={previewPhoto.title || previewPhoto.projectName}
          metadata={previewPhoto} tagLimit={20} showEvidence={!isDemoPath}
          onClose={closePhotoPreview} />
      </LazySilent>}

      {!currentProjectId && !columnWorkspace ? appFooter : null}
      {mountTransferStation ?
      <React.Suspense fallback={null}><BatchVideoDownload /></React.Suspense> :
      null}
      {mountTransferStation ?
      <LazySilent>
          <TransferStation key={`${currentUser?.id}:${stationOrganization}:${pageWorkspaceId}`} workspaceId={pageWorkspaceId}
          allowPermanentPublicShare={workspaceData?.enabled === false} stationSelectionRef={stationSelectionRef} compactStudio={selectedNav === 'function' && canUseMediaStudio && compactStudio} hideLauncher={selectedNav === 'account' || personalView || (selectedNav === 'function' && !canUseMediaStudio && compactStudio) || (selectedNav === 'college-window' && (!collegeWindowActive || isNarrowViewport))}
          enableDraftPhotoDrag={collegeWindowActive || (selectedNav === 'function' && canUseMediaStudio && activeMediaPlatform?.editor !== 'video')}
          albumCopyPending={Boolean(stationAlbumCopy)}
          albumCopyReceipt={albumCopyReceipt && albumCopyReceipt.userId === currentUser?.id &&
            (albumCopyReceipt.unitId ?? null) === pageWorkspaceId ? albumCopyReceipt : null}
          onDismissAlbumCopyReceipt={() => setAlbumCopyReceipt(null)}
          onCopyAlbumPhotos={!isDemoPath && canAll('upload.photo') ? selection => setStationAlbumCopy({
            ...selection, unitId: pageWorkspaceId ?? null
          }) : null}
          onInternalShare={(photoIds) => {
          if (!workspaceInfo?.activeUnitId) return Toast.warning('请先切换到部门工作空间');
          setAlbumShareProject(null);
          setWorkspacePanelPhotoIds(photoIds);
          setWorkspacePanelOpen(true);
        }} />
        </LazySilent> :
      null}
      {stationAlbumCopy && <LazySilent><AlbumPhotoTransferDialog {...stationAlbumCopy}
        onClose={() => setStationAlbumCopy(null)}
        onComplete={receipt => setAlbumCopyReceipt({ ...receipt, userId: currentUser?.id })} /></LazySilent>}
      {openReportLookup && reportLookup &&
        <LazyPanel title="正在打开活动检索">
          <ActivityLookup initialQuery={reportLookup.query} scope={previewScope} onWrite={openWriting}
            onSearch={query => { reportLookup.query = query; }} onClose={closeReportLookup}
            onOpenAlbum={(projectId, activitySectionId) => handleSelectProject(projectId, null, { activitySectionId })} />
        </LazyPanel>}
      {workspacePanelOpen ?
      <LazySilent>
          <WorkspacePanel visible={workspacePanelOpen} workspaceInfo={workspaceInfo}
        initialTab={workspacePanelTab}
        initialProjectId={albumShareProject?.id || (workspacePanelPhotoIds.length ? null : currentProjectId)}
        albumShareProject={albumShareProject?.kind === 'folder' ? null : albumShareProject}
        folderShareFolder={albumShareProject?.kind === 'folder' ? albumShareProject : null}
        initialPhotoIds={workspacePanelPhotoIds}
        onOpenProject={handleSelectProject}
        onClose={() => {setWorkspacePanelOpen(false);setWorkspacePanelTab(null);setAlbumShareProject(null);}} />
        </LazySilent> :
      null}
      {showCreateModal ?
      <LazySilent>
          <CreateAlbumModal
          visible={showCreateModal}
          onClose={() => setCreateModalEntry(null)}
          createProject={createProject}
          onCreated={(project, options) => {
            setCreateModalEntry(null);
            if (options?.openAlbum && project?.id) handleSelectProject(project.id);
            else if (shouldLoadProjectList) loadProjects(projectQuery, projectPage);
          }} />
        
        </LazySilent> :
      null}
      {!isNarrowViewport && !personalView ?
      <UiZoomControl value={uiZoom} onChange={setUiZoom} /> :
      null}
    </div>);

}

export default function App() {
  const [session, setSession] = React.useState(0);
  React.useEffect(() => {
    const onStorage = event => {
      if (event.storageArea !== window.localStorage || (event.key !== authService.TOKEN_KEY && event.key !== null)) return;
      clearPermissions();
      setStationUser(null);
      delete window.__MAMAGE_POST_LOGS;
      setSession(previous => previous + 1);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  return <AppSession key={session} />;
}
