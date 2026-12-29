import React from 'react';
import { Button } from './ui';
import AppLoadingState from './ui/AppLoadingState';
import useDeferredComponent from './ui/useDeferredComponent';
import { workspaceHeaders } from './utils/workspaceHeaders.mjs';
import { getFolderShare } from './services/workspaceService';
import { loadAlbumDesktop } from './services/albumDesktopService';
import useNavigation from './useNavigation';
import { navigate, goBack, withoutParams } from './utils/navigation';
import { albumLibraryLocation } from './utils/albumLibraryLocation';

// Keep data fetching outside the lazy view. Shared links need neither the
// private desktop catalog nor its editing tools.
const loadDesktop = desktopLoader(() => import(/* webpackChunkName: "album-desktop" */ './AlbumDesktop'));
const loadShared = desktopLoader(() => import(/* webpackChunkName: "shared-folder-view" */ './SharedFolderView'));

function desktopLoader(load) {
  // Retry one interrupted chunk, never a module execution error or an API request.
  return () => load().catch(error => {
    if (error?.name === 'ChunkLoadError' || error?.code === 'CSS_CHUNK_LOAD_FAILED') return load();
    throw error;
  });
}

function SharedFolderRoute({ shareId, onOpen, onBack, folderStyle, previewScope }) {
  const { Component: View, failed, retry } = useDeferredComponent(loadShared);
  const [data, setData] = React.useState(null);
  const [error, setError] = React.useState('');
  React.useEffect(() => {
    let pending;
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
    const timer = setInterval(visible, 30000);
    document.addEventListener('visibilitychange', visible);
    return () => {
      pending?.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [shareId, previewScope.unitId]);

  if (error || failed) return <div className="desktop-load-state" role="alert">
    <p>{error || '共享文件夹加载失败，请重试'}</p>
    {!error && <Button onClick={retry}>重新加载</Button>}
    <Button onClick={onBack}>返回小组空间</Button>
  </div>;
  if (!data || !View) return <div className="desktop-load-state" role="status">正在加载共享文件夹…</div>;
  return <View data={data} shareId={shareId} onOpen={onOpen} onBack={onBack} folderStyle={folderStyle} previewScope={previewScope} />;
}

export default function AlbumDesktopRoute({ currentUser, workspaceInfo, workspaceId = workspaceInfo?.activeUnitId ?? currentUser?.activeUnitId,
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

  if (unitId === undefined || !userId) return <AppLoadingState title="正在加载我的桌面" compact />;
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
  const { Component: View, failed, retry } = useDeferredComponent(loadDesktop);
  const [initial, setInitial] = React.useState(null);
  const [error, setError] = React.useState('');
  const previousSharingOpen = React.useRef(sharingOpen);
  const load = React.useCallback(async signal => {
    const data = await loadAlbumDesktop(scope, signal);
    const actual = data.scope;
    if (!actual || Number(actual.userId) !== Number(scope.userId) ||
      (scope.organizationId != null && Number(actual.organizationId) !== Number(scope.organizationId)) ||
      actual.unitId === undefined || Number(actual.unitId) !== Number(scope.unitId)) {
      throw Object.assign(new Error('相册桌面与当前工作区不一致，请重新加载'), { code: 'DESKTOP_SCOPE_CHANGED' });
    }
    return data;
  }, [scope]);
  React.useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).then(data => {
      if (!controller.signal.aborted) setInitial(data);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err?.message || '桌面加载失败');
    });
    return () => controller.abort();
  }, [load]);

  const ready = Boolean(initial);
  React.useEffect(() => {
    const sharingClosed = previousSharingOpen.current && !sharingOpen;
    previousSharingOpen.current = sharingOpen;
    if (!ready) return undefined;
    let pending;
    const refresh = async () => {
      if (sharingOpen || document.hidden) return;
      pending?.abort();
      pending = new AbortController();
      const { signal } = pending;
      try {
        const data = await load(signal);
        if (!signal.aborted) {
          setInitial(old => old && { ...old, albums: data.albums, sharingStatuses: data.sharingStatuses,
            sharedFolders: data.sharedFolders, sharedAlbums: data.sharedAlbums });
        }
      } catch (err) {
        if (signal.aborted) return;
        if (err.status === 401 || err.status === 403 || err.code === 'AUTH_SESSION_CHANGED' || err.code === 'DESKTOP_SCOPE_CHANGED') {
          setInitial(null);
          setError(err.message || '无法访问当前工作区');
        }
      }
    };
    if (sharingClosed) void refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      pending?.abort();
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [load, ready, sharingOpen]);

  if (error || failed) return <div className="desktop-load-state" role="alert">
    <p>{error || '相册桌面加载失败，请重试'}</p><Button onClick={error ? onReload : retry}>重新加载</Button>
  </div>;
  if (!View) return <AppLoadingState title="正在加载我的桌面" compact />;
  return <View {...contentProps} initial={initial} sharingOpen={sharingOpen} onReload={onReload} />;
}
