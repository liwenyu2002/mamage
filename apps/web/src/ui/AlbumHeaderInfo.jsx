import React from 'react';
import { albumLibraryLocation, sharedFolderLocation } from '../utils/albumLibraryLocation';
import { navigate } from '../utils/navigation';
import { fetchHeaderLocation, readHeaderLocation, storeHeaderLocation } from './albumHeaderLocation';
import './albumHeaderInfo.css';

function LocationLink({ href, desktopSort, children }) {
  return <a className="mamage-project-location-link" href={href} onClick={event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(href, { initialViews: desktopSort ? { desktopSort } : {} });
  }}>{children}</a>;
}

export default function AlbumHeaderInfo({ open, mobile, title, meta, description, origin, workspace, workspaceId,
  locationKey, locationCache, url, demo, desktopSort }) {
  const projectId = url.searchParams.get('projectId');
  const shareId = demo ? null : url.searchParams.get('sharedFolder');
  const [failed, setFailed] = React.useState(false);
  const panelRef = React.useRef(null);
  const [location, setLocation] = React.useState(() => readHeaderLocation(locationCache, locationKey));
  const pending = React.useRef(null);
  const route = React.useRef(url);
  route.current = url;
  const load = React.useCallback(() => {
    if (pending.current || demo || !projectId || workspaceId === undefined) return;
    const cached = readHeaderLocation(locationCache, locationKey);
    setLocation(cached);
    if (cached) return;
    const controller = new AbortController();
    pending.current = controller;
    setFailed(false);
    fetchHeaderLocation({ projectId, shareId, workspaceId, signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return;
      setLocation(storeHeaderLocation(locationCache, locationKey, data, route.current));
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    }).finally(() => {
      if (pending.current === controller) pending.current = null;
    });
  }, [demo, projectId, shareId, workspaceId, locationCache, locationKey]);
  React.useEffect(() => {
    if (open) load();
  }, [open, load]);
  React.useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, []);

  const rootView = demo ? 'all' : location?.rootView;
  const workspaceLink = rootView ?
    <LocationLink desktopSort={desktopSort} href={albumLibraryLocation(url, { view: rootView })}>
      {rootView === 'shared' ? '与我共享' : workspace}
    </LocationLink> : workspace;
  const paths = location?.paths || [];
  const showRoot = paths.length === 0 || rootView === 'shared';

  return <div ref={panelRef} className="mamage-project-info-panel" id="mamage-album-header-info" role="region" aria-label="相册信息"
    data-glass={mobile ? undefined : 'readable'} hidden={!mobile && !open}
    aria-hidden={!open} inert={!open ? '' : undefined} tabIndex={open ? 0 : undefined}>
    {!mobile && open && title && <h3 className="mamage-project-info-title">{title}</h3>}
    <div className="mamage-project-info-location">
      <span className="mamage-project-location-label">位置</span>
      <div className="mamage-project-location-paths">
        {showRoot && <div>{shareId ? '共享文件夹' : workspaceLink}</div>}
        {paths.map(({ folders, shareId, rootId }) => <div key={`${shareId || 'local'}:${folders.at(-1).id}`}>
          {shareId ? '共享文件夹' : workspaceLink}
          {folders.map(group => <span className="mamage-project-location-segment" key={group.id}>
            <span aria-hidden="true">{' / '}</span>
            <LocationLink desktopSort={desktopSort} href={shareId ? sharedFolderLocation(url, shareId, group.id, rootId)
              : albumLibraryLocation(url, { folderId: group.id })}>{group.name}</LocationLink>
          </span>)}
        </div>)}
        {!demo && !location && <div className="mamage-project-location-status">
          <span role="status">{failed ? '暂时无法读取位置' : '正在读取位置…'}</span>
          {failed && <button type="button" onClick={() => {
            panelRef.current?.focus({ preventScroll: true });
            load();
          }}>重试</button>}
        </div>}
      </div>
    </div>
    {meta.length > 0 && <div className="mamage-project-info-meta">
      {meta.map(item => <span key={item}>{item}</span>)}
    </div>}
    <div className="mamage-project-info-desc">描述：{description}</div>
    {(origin || location?.origin) && <div className="mamage-project-info-desc">来自：{origin || location.origin}</div>}
  </div>;
}
