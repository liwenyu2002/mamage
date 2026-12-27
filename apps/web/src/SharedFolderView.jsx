import React from 'react';
import { Button } from './ui';
import { IconChevronLeft, IconChevronRight, IconGridView } from './ui/icons';
import { resolveAssetUrl } from './services/request';
import ProjectCard from './ProjectCard';
import { CollectionCard } from './folders/GlassFolders';
import { folderById, sharedFolderPath } from './folders/folderTree';
import CardSharingStatus from './CardSharingStatus';
import SharingStatusLine from './SharingStatusLine';
import useNavigation from './useNavigation';
import { navigate, goBack } from './utils/navigation';
import { sharedFolderLocation } from './utils/albumLibraryLocation';
import './sharedAlbums.css';
import './sharedFolderView.css';
// Match the desktop's FolderColumns import before the album layout styles.
import './folders/folderColumns.css';
import './AlbumDesktop.css';
import './folders/folders.css';

export function FolderShareBrowser({ data, onOpen, onBack, folderStyle = 'glass', initialFolderId, shareId, previewScope }) {
  const route = useNavigation();
  const { share } = data;
  const albums = React.useMemo(() => data.albums.map(album => ({ ...album, image: resolveAssetUrl(album.image) })), [data.albums]);
  const groups = React.useMemo(() => data.groups.map(group => ({ ...group, sharing: {
    direction: 'received', originLabel: share.originLabel, mode: share.mode,
  } })), [data.groups, share.originLabel, share.mode]);
  const selected = new URL(route.url, window.location.origin).searchParams.get('sharedPath') || initialFolderId || share.folderId;
  const location = id => sharedFolderLocation(window.location.href, shareId, id, share.folderId);
  const setSelected = id => navigate(location(id));
  const root = folderById(share.folderId, groups);
  if (!root) return <div className="desktop-load-state" role="alert">文件夹已不存在<Button onClick={onBack}>返回</Button></div>;
  const selectedPath = sharedFolderPath(folderById(selected, groups), groups, root.id);
  const path = selectedPath.length ? selectedPath : [root];
  const current = path.at(-1);
  const children = groups.filter(group => group.parentId === current.id);
  const items = albums.filter(album => current.projectIds.includes(album.id));
  const back = () => {
    if (current.id === root.id) { onBack?.(); return; }
    const parent = location(path.at(-2).id);
    goBack(parent, { acceptPrevious: previous => previous === parent });
  };
  return <section className={`shared-folder-view${folderStyle === 'classic' ? ' is-classic' : ''}`} aria-label="共享文件夹内容">
    <nav className="acp-folder-breadcrumb" aria-label="共享文件夹位置"><button onClick={back}><IconChevronLeft />返回</button>
      {path.map(group => <React.Fragment key={group.id}><IconChevronRight /><button aria-current={group.id === current.id ? 'page' : undefined} onClick={() => setSelected(group.id)}>{group.name}</button></React.Fragment>)}
    </nav>
    <h1>{current.name}</h1>
    <SharingStatusLine label="文件夹共享状态">来自 {share.originLabel || '分享者'} · {share.mode === 'collaborate' ? '共同编辑' : '只读'} · 实时共享</SharingStatusLine>
    {children.length > 0 && <div className={folderStyle === 'classic' ? 'shared-folder-rows' : 'acp-all-collections'}>
      {children.map(group => folderStyle === 'classic' ? <button className="shared-folder-row" key={group.id} onClick={() => setSelected(group.id)}>
        <span className="acp-column-folder-glyph" aria-hidden="true" /><span className="acp-column-row-copy"><strong>{group.name}</strong><CardSharingStatus item={group} type="文件夹" /></span><IconChevronRight />
      </button> : <CollectionCard key={group.id} group={group} groups={groups} albums={albums}
        onSelect={setSelected} onOpen={onOpen} />)}
    </div>}
    {items.length > 0 && <div className="acp-albums">{items.map(album => <ProjectCard key={album.id} {...album} title={album.name}
      cover={album.image} previewScope={previewScope} previewVersion={shareId} previewsOnIntent
      allowLegacyPreviewFallback={false} previewsEnabled={!data.public && Boolean(previewScope)}
      onClick={() => onOpen(album)} onPreviewOpen={photo => onOpen(album, photo)} />)}</div>}
    {!children.length && !items.length && <div className="shared-folder-empty"><IconGridView /><p>这个文件夹暂时没有可查看的内容</p></div>}
  </section>;
}

export default function SharedFolderView({ data, shareId, onOpen, onBack, folderStyle, previewScope }) {
  if (data.copyFolderId) return <div className="desktop-load-state" role="status"><p>{data.share.copyStatus === 'failed' ? '部分相册复制失败，可在分享记录中重试' : data.share.copyStatus === 'ready' ? '独立副本已就绪' : '正在后台复制相册，已完成的部分可先查看'}</p>
    <Button onClick={() => navigate(`/?folder=${encodeURIComponent(data.copyFolderId)}`)}>打开副本文件夹</Button><Button onClick={onBack}>返回</Button></div>;
  return <FolderShareBrowser key={shareId} shareId={shareId} data={data} previewScope={previewScope}
    onOpen={(album, photo) => onOpen(album.id, photo, { groups: data.groups, share: data.share,
      unitId: data.share.targetUnitId })} onBack={onBack} folderStyle={folderStyle} />;
}
