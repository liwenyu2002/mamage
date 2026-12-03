import React from 'react';
import { folderById, folderPath } from '../folders/folderTree';
import { loadAlbumDesktop } from '../services/albumDesktopService';
import { getFolderShare } from '../services/workspaceService';

export default function AlbumHeaderInfo({ open, mobile, meta, description, origin, workspace,
  workspaceId, folderId, shareId, sharedPath }) {
  const [location, setLocation] = React.useState(null);
  const key = JSON.stringify([workspaceId, folderId, shareId, sharedPath]);
  const stored = location?.key === key ? location : null;
  const needsFolder = Boolean(shareId || folderId);

  React.useEffect(() => {
    if (!open || !needsFolder || workspaceId === undefined || stored) return undefined;
    let active = true;
    const request = shareId ? getFolderShare(encodeURIComponent(shareId)) : loadAlbumDesktop();
    request.then(({ groups, share }) => {
      const selected = shareId ? sharedPath || share?.folderId : folderId;
      const names = folderPath(folderById(selected, groups || []), groups || []).map(group => group.name);
      if (active) setLocation({ key, names, origin: share?.originLabel });
    }).catch(() => {
      if (active) setLocation({ key, names: [] });
    });
    return () => { active = false; };
  }, [open, needsFolder, workspaceId, stored, key, shareId, sharedPath, folderId]);

  const path = [shareId ? '共享文件夹' : workspace];
  if (needsFolder) path.push(...(stored?.names.length ? stored.names : [stored ? '文件夹名称暂不可用' : '正在读取文件夹…']));

  return <div className="mamage-project-info-panel" id="mamage-album-header-info" role="region" aria-label="相册信息"
    data-glass={mobile ? undefined : 'readable'} hidden={!mobile && !open}
    aria-hidden={!open} inert={!open ? '' : undefined} tabIndex={open ? 0 : undefined}>
    <div className="mamage-project-info-location">位置 <span>{path.join(' / ')}</span></div>
    {meta.length > 0 && <div className="mamage-project-info-meta">
      {meta.map(item => <span key={item}>{item}</span>)}
    </div>}
    <div className="mamage-project-info-desc">描述：{description}</div>
    {(origin || stored?.origin) && <div className="mamage-project-info-desc">来自：{origin || stored.origin}</div>}
  </div>;
}
