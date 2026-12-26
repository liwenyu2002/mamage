import FolderCoverImage from './FolderCoverImage';
import useFolderCoverFan from './useFolderCoverFan';
import GroupSymbol from './GroupSymbol';
import CardActionMenu from './CardActionMenu';
import { Checkbox } from '../components/liquid-glass/controls/Checkbox';
import React from 'react';
import useAlbumThumbnailVisibility from '../useAlbumThumbnailVisibility';
import { IconPlus, IconChevronRight, IconGridView, IconListView, IconStar, IconSimilarStack, IconSliders, IconGroupRescue, IconShare } from '../ui/icons';
import { childFolders, directFolderAlbums, folderAlbumCount, folderById, folderPath, groupAlbums, folderPreviewItems, ROOT_DROP_ID } from './folderTree';
import CardSharingStatus from '../CardSharingStatus';
import { receivedFolderSharing, sharingStatusText } from '../utils/sharingStatus';
import './directory.css';
const EMPTY = Object.freeze([]);
const DEFAULT_COLLECTION_COLOR = '#ffffff';
const SUPPORTS_CONTAINER_UNITS = typeof CSS !== 'undefined' && CSS.supports('width', '1cqi');

function folderContentsLabel(folderCount, albumCount) {
  return [folderCount ? `${folderCount} 个文件夹` : '', albumCount ? `${albumCount} 个相册` : ''].filter(Boolean).join(' · ') || '空文件夹';
}

const CollectionCaption = React.memo(function CollectionCaption({ group, entry, index, coverCount, albumCount, photoCount, childCount = 0, directAlbumCount, visible }) {
  const item = entry?.item;
  const folder = entry?.kind === 'folder';
  return <span className={`acp-collection-caption${visible ? ' is-visible' : ''}`} aria-hidden={!visible}>
    <span className="acp-collection-stamp"><GroupSymbol group={folder ? item : group} /><span>{entry ? folder ? '子文件夹' : group.name : group.shareMeta || '文件夹'}</span>
      <small>{entry ? `${index + 1} / ${coverCount}` : childCount ? `${childCount + directAlbumCount} 项` : `${albumCount} 册`}</small></span>
    <strong title={item?.name || group.name}>{item?.name || group.name}</strong>
    <span className="acp-collection-meta-line"><span className="acp-collection-meta">{folder ? folderContentsLabel(entry.childCount, entry.albumCount) : item ? `${item.count} 张照片` : childCount ? folderContentsLabel(childCount, directAlbumCount) : `${photoCount.toLocaleString()} 张照片`}</span>
      <CardSharingStatus item={item || group} type={!entry || folder ? '文件夹' : '相册'} />
    </span>
  </span>;
});

export function CollectionCard({ group, groups = EMPTY, albums = EMPTY, sharedChildCount = 0, onSelect, onOpen, pinned, onPin, onAppearance, onMove, onManage, onShare, surfaceColor = DEFAULT_COLLECTION_COLOR, folderColors = {}, preview = false,
  getAlbumDragProps, getFolderDragProps, dropProps, sortDragProps, dropActive = false, isAlbumDragging = false, dropMessage,
  selecting = false, selected = false, onToggle, moveLabel = '移动文件夹', summary }) {
  const items = React.useMemo(() => groupAlbums(group, albums, groups), [group, albums, groups]);
  const localChildCount = childFolders(group.id, groups).length;
  const childCount = localChildCount + sharedChildCount;
  const previewItems = React.useMemo(() => summary ?
  summary.covers.map((image, id) => ({ kind: 'cover', item: { id, image } })) :
  folderPreviewItems(group, albums, groups), [group, albums, groups, summary]);
  const covers = React.useMemo(() => previewItems.slice(0, 9), [previewItems]);
  const directAlbumCount = previewItems.length - localChildCount;
  const photoCount = React.useMemo(() => summary?.photoCount ?? items.reduce((sum, album) => sum + album.count, 0), [items, summary?.photoCount]);
  const shareDescription = summary ? sharingStatusText(group.sharing) : undefined;
  const [menuOpen, setMenuOpen] = React.useState(false);
  const fan = useFolderCoverFan(covers.length, {
    blocked: selecting || isAlbumDragging || menuOpen,
    onOpen: index => {
      const entry = covers[index];
      if (entry.kind === 'folder') onSelect(entry.item.id);
      else onOpen(entry.item);
    },
    onDirectOpen: summary ? () => onSelect(group.id) : undefined,
  });
  const { expanded, activeIndex, folderTarget } = fan;
  const cardRef = fan.cardProps.ref;
  const { shouldLoad } = useAlbumThumbnailVisibility(cardRef);
  const active = covers[activeIndex];
  React.useEffect(() => { if (selecting || isAlbumDragging) setMenuOpen(false); }, [selecting, isAlbumDragging]);
  React.useLayoutEffect(() => {
    if (SUPPORTS_CONTAINER_UNITS) return undefined;
    const card = cardRef.current;
    // Older embedded WebViews need the same container size in pixels, including after resize.
    const updateWidth = (width) => card.style.setProperty('--acp-card-inline-size', `${width}px`);
    updateWidth(card.clientWidth);
    const observer = new ResizeObserver(([entry]) => updateWidth(entry.contentRect.width));
    observer.observe(card);
    return () => observer.disconnect();
  }, [cardRef]);
  return <article {...dropProps} {...fan.cardProps} className={`acp-collection${selecting ? ' is-selecting' : ''}${selected ? ' is-selected' : ''}${childCount ? ' acp-collection-folder' : ''}${expanded && active ? ' is-expanded' : ''}${folderTarget ? ' is-folder-target' : ''}${menuOpen ? ' is-menu-open' : ''}${dropActive ? ' is-drop-target' : ''}`} aria-label={group.name}
  onClickCapture={(event) => {
    if (!selecting || event.target.closest('.collection-album-check')) return;
    event.preventDefault();event.stopPropagation();onToggle?.(group.id);
  }}
  style={{ '--acp-accent': group.color, '--acp-tint': group.tint, '--acp-surface': surfaceColor }}>
    {childCount > 0 && <button className="acp-folder-tab" aria-label={`进入子目录 ${group.name}`} title={`进入 ${group.name}`} disabled={preview} tabIndex={selecting ? -1 : undefined} onClick={() => onSelect(group.id)}><GroupSymbol group={group} /><span>{childCount}</span></button>}
    <div className="acp-fan-viewport"><div className="acp-fan-stage" {...fan.stageProps}>
      {covers.map((entry, index) => {
          const { item, kind } = entry;
          const folder = kind === 'folder';
          const cover = fan.coverProps(index);
          return <button {...!preview && !summary && (folder ? getFolderDragProps?.(item) : getAlbumDragProps?.(item))} key={`${kind}:${item.id}`} {...cover}
          className={`acp-fan-cover${folder ? ' acp-fan-folder' : ''}${expanded && index === activeIndex ? ' is-active' : ''}`} disabled={preview} tabIndex={selecting || summary ? -1 : undefined}
          aria-label={summary ? `打开共享文件夹 ${group.name}` : `${folder ? '进入子文件夹' : '预览相册'} ${item.name}`} aria-pressed={summary ? undefined : cover['aria-pressed']}
          style={{ ...cover.style, '--child-folder-surface': folder ? folderColors[item.id] || DEFAULT_COLLECTION_COLOR : undefined,
            '--child-folder-accent': folder ? item.color : undefined,
          }}>{folder ? <>
            <span className="acp-fan-folder-shell" aria-hidden="true"><span className="acp-fan-folder-sheets" /><span className="acp-fan-folder-pocket" /></span>
            <span className="acp-fan-folder-copy"><span className="acp-fan-folder-topline"><GroupSymbol group={item} /><small>{entry.childCount + entry.albumCount} 项</small></span>
              <strong title={item.name}>{item.name}</strong><span className="acp-fan-folder-foot"><span>文件夹</span><IconChevronRight /></span></span>
          </> : <>
            <FolderCoverImage src={shouldLoad ? item.image : undefined} />
            {!summary && <span className="acp-fan-album-stamp" aria-hidden="true"><IconSimilarStack /><span>{item.count}</span></span>}</>}</button>;
        })}
      {!covers.length && <span className="acp-fan-empty"><GroupSymbol group={group} /></span>}
    </div></div>
    {dropActive && <span className="acp-collection-drop-label" role="status"><GroupSymbol group={group} />{dropMessage}</span>}
    {previewItems.length > 9 && <span className="acp-fan-overflow">+{previewItems.length - 9}</span>}
    <div className="acp-collection-glass">
      <div className="acp-collection-frost" aria-hidden="true">{covers.slice(0, 3).map(({ kind, item }) => kind === 'folder' ?
        <span key={`folder:${item.id}`} style={{ background: folderColors[item.id] || DEFAULT_COLLECTION_COLOR }} /> : <img src={shouldLoad ? item.image : undefined} alt="" key={`album:${item.id}`} loading="lazy" decoding="async" draggable={false} />)}</div>
      <button {...sortDragProps} {...fan.footerProps} className="acp-collection-label" disabled={preview}
      aria-label={`打开文件夹 ${group.name}`} aria-description={shareDescription || undefined} title={shareDescription || undefined}
      onClick={() => { fan.collapse(); onSelect(group.id); }}>
        <CollectionCaption group={group} albumCount={summary?.albumCount ?? items.length} photoCount={photoCount} childCount={childCount} directAlbumCount={directAlbumCount} visible={Boolean(summary) || !expanded || !active} />
        {!summary && covers.map((entry, index) => <CollectionCaption key={`${entry.kind}:${entry.item.id}`} group={group} entry={entry} index={index}
        coverCount={covers.length} visible={expanded && index === activeIndex} />)}
      </button>
    </div>
    {selecting && <Checkbox className="collection-album-check" ariaLabel={`选择文件夹 ${group.name}`} size="lg"
      shape="circle" color="#435162" checked={selected} onChange={() => onToggle?.(group.id)} />}
    <div className="acp-collection-tools" hidden={selecting}>
      <CardActionMenu name={group.name} subject="文件夹" triggerClass="acp-collection-glass-trigger" disabled={preview}
        open={menuOpen} setOpen={setMenuOpen} beforeOpen={fan.targetFolder}
        actions={[
          { Icon: IconGridView, label: '打开文件夹', ariaLabel: '进入文件夹 ' + group.name, select: () => onSelect(group.id) },
          onShare && { Icon: IconShare, label: '共享文件夹', select: () => onShare(group) },
          onPin && { Icon: IconStar, label: pinned ? '取消置顶' : '置顶文件夹', ariaLabel: (pinned ? '取消置顶 ' : '置顶 ') + group.name,
            checked: Boolean(pinned), select: () => onPin('group:' + group.id) },
          onAppearance && { Icon: IconSliders, label: '我的外观', ariaLabel: '调整外观 ' + group.name, select: () => onAppearance(group) },
          onMove && { Icon: IconListView, label: moveLabel, ariaLabel: moveLabel + ' ' + group.name, select: () => onMove(group) },
          onManage && { Icon: IconSliders, label: '编辑文件夹', select: () => onManage(group) },
        ]} />
    </div>
  </article>;
}

export function AlbumShortcut({ album, group, sharedChildCount = 0, groups = EMPTY, albums = EMPTY, summary, onOpen, onMove, onSelect, sortDragProps, sortDropProps, dropTargetId, selecting = false, selected = false, onToggle, onUnpin, onManagePins }) {
  const items = group ? directFolderAlbums(group, albums) : [];
  const childCount = group ? childFolders(group.id, groups).length + sharedChildCount : 0;
  const name = group?.name || album.name;
  const coverLimit = group?.layout === 'panorama' ? 1 : 2;
  const images = summary ? summary.covers.slice(0, coverLimit)
    : (group ? items.slice(0, coverLimit) : [album]).map(item => item.image).filter(Boolean);
  const mediaRef = React.useRef(null);
  const { shouldLoad } = useAlbumThumbnailVisibility(mediaRef);
  const description = summary ? `共享文件夹 · ${summary.albumCount} 册` : undefined;
  return <article {...sortDropProps} className={`acp-shortcut acp-shortcut-${group?.layout || 'album'}${selecting ? ' is-selecting' : ''}${group && dropTargetId === group.id ? ' is-drop-target' : ''}`} style={{ '--acp-accent': group?.color || '#515c67', '--acp-tint': group?.tint || '#e6e9ec' }}>
    <button type="button" className="acp-shortcut-open" {...sortDragProps} data-collection-id={group?.id} title={selecting ? name : `${name}${description ? `\n${description}` : ''}\n拖拽调整顺序`}
    tabIndex={selecting ? -1 : undefined} aria-pressed={selecting ? selected : undefined} aria-label={selecting ? `选择置顶 ${name}` : group ? `打开文件夹 ${name}` : `打开 ${name}`}
    onClick={() => selecting ? onToggle?.() : group ? onSelect(group.id) : onOpen(album)}>
      <span className="acp-shortcut-media" ref={mediaRef}>{childCount ? <GroupSymbol group={group} /> : <span className="acp-shortcut-thumbs">{images.map((src, index) => <img src={shouldLoad ? src : undefined} alt="" key={index} loading="lazy" decoding="async" draggable={false} />)}</span>}
        {group && <span className="acp-shortcut-symbol"><GroupSymbol group={group} /></span>}</span>
      <span className="acp-shortcut-copy"><strong>{name}</strong><span className="acp-shortcut-meta"><small>{description ?? (group ? childCount ? `${childCount} 个子文件夹 · ${items.length} 册` : `文件夹 · ${items.length} 册` : `相册 · ${album.count} 张`)}</small>
        <CardSharingStatus item={group || album} type={group ? '文件夹' : '相册'} /></span></span>
      {!onUnpin && !selecting && <IconChevronRight />}
    </button>
    {selecting && <Checkbox className="collection-album-check" ariaLabel={`选择置顶 ${name}`} size="lg"
      shape="circle" color="#435162" checked={selected} onChange={() => onToggle?.()} />}
    {!selecting && onUnpin && <CardActionMenu name={name} subject="置顶" triggerLabel={`更多置顶操作 ${name}`}
      triggerClass="acp-shortcut-menu-trigger" actions={[
        { label: '取消置顶', Icon: IconStar, select: onUnpin },
        onMove && { label: '移动到…', Icon: IconListView, select: onMove },
        onManagePins && { label: '管理置顶', Icon: IconSliders, select: onManagePins },
      ]} />}
  </article>;
}

function DirectoryLink({ icon, children, count, folder = false, className = '', ...props }) {
  return <button {...props} type="button" className={`acp-directory-link ${className}`}>
    <span className={`acp-directory-symbol${folder ? ' is-collection' : ''}`} aria-hidden="true">{icon}</span>
    <span className="acp-directory-label">{children}</span>
    {count != null && <small className="acp-directory-count">{count}</small>}
  </button>;
}

function DirectoryFolderTree({ groups, albums, selected, expandedFolders, onToggleFolder, onSelect,
  getGroupDropProps, getFolderDragProps, dropTargetId, canSelect, sharesByParent, onOpenSharedFolder }) {
  const treeId = React.useId();
  const selectedPath = folderPath(folderById(selected, groups), groups);
  const renderChildren = (parentId, level) => <>
    {childFolders(parentId, groups).map(child => renderFolder(child, level))}
    {sharesByParent?.get(parentId)?.map(folder =>
      <li key={folder.id} className="acp-folder-node">
        <div className="acp-folder-row" style={{ '--folder-level': level, '--acp-accent': '#447aaf' }}>
          <span className="acp-folder-toggle-space" />
          <DirectoryLink folder className="acp-folder-link" icon={<IconShare />} count={folder.albumCount}
            title={sharingStatusText(receivedFolderSharing(folder))} aria-label={'打开共享文件夹 ' + folder.albumName}
            onClick={() => onOpenSharedFolder(folder.id)}>{folder.albumName}</DirectoryLink>
        </div>
      </li>)}
  </>;
  const renderFolder = (group, level) => {
    const hasChildren = childFolders(group.id, groups).length > 0 || sharesByParent?.has(group.id);
    const expanded = expandedFolders.includes(group.id);
    const active = selected === group.id;
    const ancestor = !active && selectedPath.some((item) => item.id === group.id);
    return <li key={group.id} className="acp-folder-node">
      <div {...getGroupDropProps?.(group)} className={`acp-folder-row${active ? ' is-selected' : ''}${ancestor ? ' is-ancestor' : ''}${dropTargetId === group.id ? ' is-drop-target' : ''}`}
      style={{ '--folder-level': level, '--acp-accent': group.color }}>
        {hasChildren ? <button type="button" className="acp-directory-control acp-folder-toggle" aria-label={`${expanded ? '收起' : '展开'} ${group.name}`}
          aria-expanded={expanded} aria-controls={`${treeId}-${group.id}`} onClick={() => onToggleFolder(group.id)}><IconChevronRight /></button> : <span className="acp-folder-toggle-space" />}
        <DirectoryLink {...getFolderDragProps?.(group)} className="acp-folder-link" folder icon={<GroupSymbol group={group} />}
          count={folderAlbumCount(group, albums, groups)} disabled={canSelect ? !canSelect(group.id) : undefined}
          aria-pressed={canSelect ? active : undefined} aria-current={!canSelect && active ? 'page' : undefined}
          title={folderPath(group, groups).map((item) => item.name).join(' / ')} onClick={() => onSelect(group.id)}>{group.name}</DirectoryLink>
      </div>
      {hasChildren && <ul id={`${treeId}-${group.id}`} className="acp-folder-children" hidden={!expanded}>{expanded && renderChildren(group.id, level + 1)}</ul>}
    </li>;
  };
  return <ul className="acp-folder-tree" aria-label="多级文件夹">
    {renderChildren(null, 0)}
  </ul>;
}

export function MoveFolderDirectory({ groups, albums, originId, targetId, canSelect, onSelect }) {
  const [expandedFolders, setExpandedFolders] = React.useState(() =>
    folderPath(folderById(originId, groups), groups).map(group => group.id));
  const toggleFolder = id => setExpandedFolders(old => old.includes(id) ? old.filter(value => value !== id) : [...old, id]);
  return <nav className="acp-directory acp-move-directory" aria-label="选择移动位置">
    <div className={`acp-directory-desktop-row${targetId === null ? ' is-selected' : ''}`}>
      <DirectoryLink icon={<IconGroupRescue />} disabled={!canSelect(null)} aria-pressed={targetId === null}
        onClick={() => onSelect(null)}>小组空间（顶层）</DirectoryLink>
    </div>
    <div className="acp-directory-scroll">
      <DirectoryFolderTree groups={groups} albums={albums} selected={targetId} expandedFolders={expandedFolders}
        onToggleFolder={toggleFolder} onSelect={onSelect} canSelect={canSelect} />
    </div>
  </nav>;
}

export function AlbumDirectory({ groups, albums, showPins, selected, view, isDesktop, activeSection, onView, onJump, onSelect, onCreate, getGroupDropProps, getFolderDragProps, dropTargetId, expandedFolders, onToggleFolder, desktopExpanded, onToggleDesktop, workspaceName, organizationName, canOrganize, onOpenShares, sharesCount, sharesByParent, onOpenSharedFolder, scrollRef }) {
  const treeId = React.useId();
  const desktopCurrent = isDesktop && activeSection === 'desktop';
  return <nav className="acp-directory" aria-label="相册目录">
    <div className="acp-directory-brand">
      <span className="acp-directory-team" aria-hidden="true"><IconGroupRescue /></span>
      <div><strong title={workspaceName}>{workspaceName}</strong><small>{organizationName}</small></div>
    </div>
    <div {...getGroupDropProps(null)} className={`acp-directory-desktop-row${desktopCurrent ? ' is-selected' : ''}${dropTargetId === ROOT_DROP_ID ? ' is-drop-target' : ''}`}>
      <DirectoryLink icon={<IconGroupRescue />} aria-current={desktopCurrent ? 'page' : undefined}
        aria-controls="desktop" onClick={() => onJump('desktop')}>小组空间</DirectoryLink>
      {canOrganize && <button type="button" className="acp-directory-control acp-directory-create" title="新建文件夹" aria-label="新建目录文件夹" onClick={onCreate}><IconPlus /></button>}
      <button type="button" className="acp-directory-control acp-directory-desktop-toggle"
        aria-label={`${desktopExpanded ? '收起' : '展开'}小组空间`} title={`${desktopExpanded ? '收起' : '展开'}小组空间`}
        aria-expanded={desktopExpanded} aria-controls={`${treeId}-desktop-sections`} onClick={onToggleDesktop}><IconChevronRight /></button>
    </div>
    <div className="acp-directory-scroll" ref={scrollRef}>
      <div id={`${treeId}-desktop-sections`} className="acp-directory-sections" hidden={!desktopExpanded}>
        {showPins && <DirectoryLink icon={<IconStar />}
          aria-current={isDesktop && activeSection === 'pins' ? 'location' : undefined}
          aria-controls="desktop-pins" onClick={() => onJump('pins')}>我的置顶</DirectoryLink>}
        {desktopExpanded && <DirectoryFolderTree sharesByParent={sharesByParent} onOpenSharedFolder={onOpenSharedFolder} groups={groups} albums={albums} selected={selected}
          expandedFolders={expandedFolders} onToggleFolder={onToggleFolder} onSelect={onSelect}
          getGroupDropProps={getGroupDropProps} getFolderDragProps={getFolderDragProps} dropTargetId={dropTargetId} />}
      </div>
    </div>
    <div className="acp-directory-utility">
      {onOpenShares && <DirectoryLink icon={<IconShare />} count={sharesCount || undefined}
        aria-current={view === 'shared' ? 'page' : undefined} onClick={onOpenShares}>共享</DirectoryLink>}
      <DirectoryLink icon={<IconListView />} count={albums.filter((album) => !album.groups.length).length}
        aria-current={selected === 'all' && view === 'unfiled' ? 'page' : undefined} onClick={() => onView('unfiled')}>未归类</DirectoryLink>
    </div>
  </nav>;
}
