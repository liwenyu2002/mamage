import FolderBreadcrumb from './FolderBreadcrumb';
import CardActionMenu from './CardActionMenu';
// Shared column navigation; all writes stay in the permission-aware workspace controller.
import React from 'react';
import useAlbumThumbnailVisibility from '../useAlbumThumbnailVisibility';
import { childFolders, directFolderAlbums } from './folderTree';
import CardSharingStatus from '../CardSharingStatus';
import { IconChevronLeft, IconChevronRight, IconPlus, IconStar,
  IconSimilarStack, IconListView, IconSliders, IconShare, IconTrash } from '../ui/icons';
import SharedAlbums from '../SharedAlbums';
import SharedFolders from './SharedFolders';
import { goBack } from '../utils/navigation';
import { receivedFolderSharing, sharingStatusText } from '../utils/sharingStatus';
import { useNavigationState } from '../useNavigation';
import './folderColumns.css';
import './folderViewport.css';

function FolderGlyph({ color }) {
  return <span className="acp-column-folder-glyph" style={color && color !== '#ffffff' ? { '--folder-row-color': color } : undefined} aria-hidden="true" />;
}

function AlbumColumnImage({ src, alt = '' }) {
  const image = React.useRef(null);
  const { shouldLoad } = useAlbumThumbnailVisibility(image);
  return <img ref={image} src={shouldLoad ? src : undefined} alt={alt} loading="lazy" decoding="async" draggable={false} />;
}

export default function FolderColumns({ groups, albums, sharedAlbums = [], sharedFolders = [], sharesByParent, onPlaceSharedFolder,
  onOpenSharedFolder, savedSharedIds, onAddSharedAlbum, path, onSelect, onOpen, onCreate,
  onShareAlbum, onShareFolder,
  onPin, pins, onAppearance, onMove, onMoveAlbum, canMoveAlbum = () => false, onOrder, colors, getFolderDragProps, getAlbumDragProps,
  getGroupDropProps, dropTargetId, maxDepth, query,
  searchAlbums, view, onView, onManagePins, workspaceName = '小组空间', canOrganize = false, onEditFolder, onCreateAlbum, onEditAlbum, footer,
  canEditFolder = () => false, canEditAlbum = () => false, canReorderFolders = false, canDeleteAlbum = () => false, onDeleteAlbum, searchResults,
  creationInDock = false, selecting = false, selectedAlbumIds = [], selectedFolderIds = [], selectableAlbumIds = [], selectableFolderIds = [], onToggleAlbum, onToggleFolder }) {
  const railRef = React.useRef(null);
  const railAligned = React.useRef(false);
  const panelRefs = React.useRef([]);
  const pendingFocus = React.useRef(null);
  const [albumChoice, setAlbumChoice] = useNavigationState('columnAlbum', null);
  const parent = path[path.length - 1] || null;
  const parentId = parent?.id || null;
  const virtualGroup = query ? { id: `search:${query}`, name: '搜索结果', virtual: true }
    : view === 'unfiled' ? { id: 'unfiled', name: '未归类', virtual: true } : null;
  const scope = virtualGroup?.id || parentId || 'root';
  const chosenAlbum = albumChoice?.scope === scope ? albums.find(album => album.id === albumChoice.id) : null;
  const columns = virtualGroup ? [null, virtualGroup] : [null, ...path];
  const pathKey = virtualGroup?.id || path.map(group => group.id).join('/');
  const directSharedAlbums = sharedAlbums.filter(album => !album.viaFolderOnly);
  const pinEntries = pins.map(key => {
    const [type, id] = key.split(':');
    const sharedAlbum = type === 'album' && directSharedAlbums.find(album => String(album.id) === id);
    const item = type === 'group' ? groups.find(group => group.id === id)
      : type === 'album' ? albums.find(album => String(album.id) === id)
        || (sharedAlbum && { ...sharedAlbum, groups: [], isShared: true }) : null;
    return item ? { kind: type === 'group' ? 'folder' : 'album', item } : null;
  }).filter(Boolean);
  const unfiledCount = albums.filter(album => !album.groups.length).length;
  const openFolder = id => { setAlbumChoice(null); onSelect(id || 'all'); };
  const openSharedFolder = id => { setAlbumChoice(null); onOpenSharedFolder?.(id); };
  const selectable = entry => (entry.kind === 'folder' ? selectableFolderIds : selectableAlbumIds).includes(entry.item.id);
  const checked = entry => (entry.kind === 'folder' ? selectedFolderIds : selectedAlbumIds).includes(entry.item.id);
  const toggle = entry => { if (selectable(entry)) (entry.kind === 'folder' ? onToggleFolder : onToggleAlbum)?.(entry.item.id); };
  React.useEffect(() => { if (selecting) { setAlbumChoice(null); } }, [selecting, setAlbumChoice]);
  const choose = (entry, columnIndex) => {
    if (selecting) { toggle(entry); return; }
    if (entry.kind === 'folder') openFolder(entry.item.id);
    else if (entry.kind === 'shared-folder') openSharedFolder(entry.item.id);
    else {
      const group = columns[columnIndex];
      if (!group?.virtual) onSelect(group?.id || 'all');
      setAlbumChoice({ id: entry.item.id, scope: group?.id || 'root' });
    }
  };
  const openPin = entry => {
    if (selecting) { toggle(entry); return; }
    if (entry.kind === 'folder') openFolder(entry.item.id);
    else {
      if (entry.item.isShared && !entry.item.groups.length) { onOpen(entry.item); return; }
      const groupId = entry.item.groups[0];
      if (groupId) onSelect(groupId); else onView('unfiled');
      setAlbumChoice({ id: entry.item.id, scope: groupId || 'unfiled' });
    }
  };
  const back = () => {
    if (chosenAlbum && !query) { setAlbumChoice(null); return; }
    const url = new URL(window.location.href);
    if (query) url.searchParams.delete('q');
    else {
      const parentId = virtualGroup ? null : path[path.length - 2]?.id;
      url.searchParams.delete('view');
      if (parentId) url.searchParams.set('folder', parentId); else url.searchParams.delete('folder');
    }
    goBack(url);
  };

  const showingResults = Boolean(searchResults);
  const lastColumn = columns.length - 1;
  const previewId = chosenAlbum?.id;
  React.useLayoutEffect(() => {
    const rail = railRef.current;
    if (showingResults || !rail) {
      railAligned.current = false;
      return;
    }
    const align = animate => {
      const last = panelRefs.current[previewId == null ? lastColumn : lastColumn + 1];
      if (!last) return;
      const smooth = animate && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const left = Math.max(0, last.offsetLeft + last.offsetWidth - rail.clientWidth);
      rail.scrollTo({ left, behavior: smooth ? 'smooth' : 'instant' });
      if (pendingFocus.current) {
        const { column, id } = pendingFocus.current;
        const target = panelRefs.current[column === 'last' ? lastColumn : column];
        const rows = [...(target?.querySelectorAll('.acp-column-row-main') || [])];
        (rows.find(row => row.dataset.entryId === id) || rows[0])?.focus({ preventScroll: true });
        pendingFocus.current = null;
      }
    };
    // A deep link must be in position before keyboard focus can open a menu.
    // Any remaining animated scroll would immediately dismiss it.
    align(railAligned.current);
    railAligned.current = true;
    let width = rail.clientWidth;
    const observer = new ResizeObserver(() => {
      const nextWidth = rail.clientWidth;
      if (nextWidth !== width) { width = nextWidth; align(false); }
    });
    observer.observe(rail);
    return () => observer.disconnect();
  }, [pathKey, lastColumn, previewId, showingResults]);

  const onRowKeyDown = (event, entry, columnIndex, rowIndex, entries) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const key = event.key;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowLeft', 'ArrowRight', 'Enter', ' '].includes(key)) return;
    event.preventDefault(); event.stopPropagation();
    if (selecting && !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) {
      if (key === 'Enter' || key === ' ') toggle(entry);
      return;
    }
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) {
      const index = key === 'Home' ? 0 : key === 'End' ? entries.length - 1 : Math.max(0, Math.min(entries.length - 1, rowIndex + (key === 'ArrowDown' ? 1 : -1)));
      panelRefs.current[columnIndex]?.querySelectorAll('.acp-column-row-main')[index]?.focus();
      if (!selecting && entries[index].kind !== 'shared-folder') choose(entries[index], columnIndex);
    } else if (key === 'ArrowLeft' && columnIndex > 0) {
      pendingFocus.current = { column: columnIndex - 1, id: columns[columnIndex]?.id };
      openFolder(columns[columnIndex - 1]?.id);
    } else if (key === 'ArrowRight' && entry.kind === 'folder') {
      const next = panelRefs.current[columnIndex + 1];
      if (path[columnIndex]?.id === entry.item.id && next) next.querySelector('.acp-column-row-main')?.focus({ preventScroll: true });
      else { pendingFocus.current = { column: 'last' }; choose(entry, columnIndex); }
    } else if (key === 'Enter' && entry.kind === 'album') onOpen(entry.item);
    else if (key !== 'ArrowLeft') choose(entry, columnIndex);
  };
  const rowMenu = (entry, button, pinnedRow = false, sourceId = null) => {
    if (selecting) return button;
    const { kind, item } = entry;
    const localFolder = kind === 'folder';
    const sharedFolder = kind === 'shared-folder';
    const folder = localFolder || sharedFolder;
    const pinKey = `${sharedFolder ? 'shared-folder' : localFolder ? 'group' : 'album'}:${item.id}`;
    const pinned = pins.includes(pinKey);
    return <CardActionMenu name={item.name} contextTrigger={button} triggerClass="acp-column-more"
      triggerLabel={`${pinnedRow ? '置顶操作' : '文件操作'} ${item.name}`} menuLabel={`${item.name}操作`}
      actions={[
        { label: folder ? '打开文件夹' : '打开相册', Icon: IconChevronRight,
          select: () => sharedFolder ? openSharedFolder(item.id) : localFolder ? openFolder(item.id) : onOpen(item) },
        !sharedFolder && (localFolder ? onShareFolder && item.kind !== 'smart' : onShareAlbum && !item.isShared) &&
          { label: folder ? '共享文件夹' : '共享相册', Icon: IconShare, select: () => localFolder ? onShareFolder(item) : onShareAlbum(item) },
        { label: pinned ? '取消置顶' : '加入我的置顶', Icon: IconStar, checked: pinned, select: () => onPin(pinKey) },
        sharedFolder && onPlaceSharedFolder && { label: '移动到…', Icon: IconListView, select: () => onPlaceSharedFolder(item) },
        localFolder && canOrganize && { label: '新建子文件夹', Icon: IconPlus, select: () => onCreate(item.id) },
        localFolder && canEditFolder(item) && { label: '移动到…', Icon: IconListView, select: () => onMove(item) },
        localFolder && canEditFolder(item) && { label: '编辑文件夹', Icon: IconSliders, select: () => onEditFolder(item) },
        localFolder && { label: '我的文件夹外观', Icon: IconSliders, select: () => onAppearance(item) },
        !folder && onMoveAlbum && albums.some(album => album.id === item.id) && canMoveAlbum(item, sourceId) &&
          { label: '移动到…', Icon: IconListView, select: () => onMoveAlbum(item, sourceId) },
        !folder && onEditAlbum && canEditAlbum(item) && { label: '编辑相册', Icon: IconSliders, select: () => onEditAlbum(item) },
        !folder && onDeleteAlbum && canDeleteAlbum(item) && { label: '删除相册', Icon: IconTrash, destructive: true, select: () => onDeleteAlbum(item) },
      ]} />;
  };

  return <section className="acp-column-browser" id="collections" data-desktop-section="collections" aria-label="文件夹分栏浏览">
    <span className="acp-section-spotlight" aria-hidden="true" />
    <div className="acp-column-toolbar">
      <button className="acp-icon" type="button" aria-label="返回上一页" title="返回上一页" disabled={!path.length && !chosenAlbum && !virtualGroup} onClick={back}><IconChevronLeft /></button>
      <div className="acp-column-title"><IconListView /><h1>小组空间</h1><span>{workspaceName}</span></div>
      {!parent && !virtualGroup && !selecting &&
        <button className="acp-shared-entry" type="button" onClick={() => onView('shared')}>查看共享</button>}
      {canReorderFolders && <button className="acp-icon" type="button" aria-label="调整本层文件夹顺序" title="调整本层文件夹顺序" onClick={onOrder} disabled={childFolders(parentId, groups).length < 2}><IconSliders /></button>}
      {!creationInDock && canOrganize && <button className="acp-icon" type="button" aria-label={`在${parent?.name || '小组空间'}新建文件夹`} title={path.length >= maxDepth ? `最多支持 ${maxDepth} 级文件夹` : '新建文件夹'} onClick={() => onCreate(parentId)}><IconPlus /></button>}
      {!creationInDock && onCreateAlbum && (!parent || parent.kind !== 'smart' && canEditFolder(parent)) && <button className="acp-icon" type="button" title="新建相册" aria-label="新建相册" onClick={() => onCreateAlbum(parent)}><IconSimilarStack /></button>}
    </div>
    <FolderBreadcrumb path={path} onSelect={openFolder} getDropProps={getGroupDropProps} className="acp-column-path"
      label="分栏当前位置" leaf={chosenAlbum ? '相册预览' : virtualGroup?.name} />
    {searchResults ? <div className="acp-column-search-results">{searchResults}</div> : <div className="acp-column-rail" ref={railRef}>
      {columns.map((group, columnIndex) => {
        const sourceId = group && !group.virtual && group.kind !== 'smart' ? group.id : null;
        const placedFolders = selecting || group?.virtual ? [] : sharesByParent?.get(group?.id ?? null) || [];
        const entries = group?.virtual ? searchAlbums.map(item => ({ kind: 'album', item })) : [
          ...childFolders(group?.id, groups).map(item => ({ kind: 'folder', item })),
          ...placedFolders.map(folder => ({ kind: 'shared-folder', item: { ...folder, name: folder.albumName, sharing: receivedFolderSharing(folder) } })),
          ...(group ? directFolderAlbums(group, albums).map(item => ({ kind: 'album', item })) : []),
        ];
        return <section key={group?.id || 'root'} className={`acp-folder-column${dropTargetId === (group?.id || 'folder-root') ? ' is-drop-target' : ''}`}
          ref={element => { panelRefs.current[columnIndex] = element; }} aria-label={`${group?.name || '小组空间'}内容`} {...(group?.virtual ? {} : getGroupDropProps(group))}>
          <header className="acp-column-heading"><span title={group?.name || '小组空间'}>{group?.name || '小组空间'}</span><small>{entries.length}</small></header>
          <div className="acp-column-list">
            {!group && <>
              {pinEntries.length > 0 && <div className="acp-column-pins" aria-label="我的置顶">
                <div className="acp-column-section-label"><span>我的置顶 <small>仅自己</small></span><button className="acp-icon" type="button" aria-label="管理我的置顶" title="管理我的置顶" onClick={onManagePins}><IconSliders /></button></div>
                {pinEntries.map(entry => <div className="acp-column-row" key={`pin:${entry.kind}:${entry.item.id}`}
                  {...(entry.kind === 'folder' ? getGroupDropProps(entry.item) : {})}>
                  {rowMenu(entry, <button type="button" className="acp-column-shortcut-main" aria-label={`${selecting ? '选择置顶' : '打开置顶'} ${entry.item.name}`} title={entry.item.name}
                    disabled={selecting && !selectable(entry)} aria-pressed={selecting ? checked(entry) : undefined}
                    {...(selecting ? {} : entry.kind === 'folder' ? getFolderDragProps(entry.item) : getAlbumDragProps(entry.item))} onClick={() => openPin(entry)}>
                    {entry.kind === 'folder' ? <FolderGlyph color={colors[entry.item.id]} /> : <span className="acp-column-album-thumb">{entry.item.image ? <AlbumColumnImage src={entry.item.image} /> : <IconSimilarStack />}</span>}
                    <span className="acp-column-row-copy"><span className="acp-column-row-name">{entry.item.name}</span><CardSharingStatus item={entry.item} type={entry.kind === 'folder' ? '文件夹' : '相册'} /></span><span className="acp-column-pin"><IconStar /></span>
                  </button>, true)}
                </div>)}
              </div>}
              <SharedAlbums albums={sharedAlbums} onOpen={onOpen} onAdd={onAddSharedAlbum} savedIds={savedSharedIds}
                onPin={selecting ? undefined : onPin} pins={pins} compact />
              {!selecting && <SharedFolders folders={sharedFolders.filter(folder => pins.includes(`shared-folder:${folder.id}`))}
                onOpen={onOpenSharedFolder} onPlace={onPlaceSharedFolder} onPin={onPin} pins={pins} title="置顶共享文件夹" compact />}
              <div className="acp-column-section-label"><span>小组文件夹</span></div>
            </>}
            {entries.map((entry, rowIndex) => {
              const { kind, item } = entry;
              const localFolder = kind === 'folder';
              const sharedFolder = kind === 'shared-folder';
              const folder = localFolder || sharedFolder;
              const selected = !sharedFolder && (selecting ? checked(entry) : localFolder ? path[columnIndex]?.id === item.id : chosenAlbum?.id === item.id && albumChoice?.scope === group?.id);
              const pinned = pins.includes(`${sharedFolder ? 'shared-folder' : localFolder ? 'group' : 'album'}:${item.id}`);
              const count = sharedFolder ? item.albumCount : localFolder ? childFolders(item.id, groups).length + (sharesByParent?.get(item.id)?.length || 0) + directFolderAlbums(item, albums).length : item.count;
              const shareDescription = sharedFolder ? sharingStatusText(item.sharing) : '';
              return <div key={`${kind}:${item.id}`} className={`acp-column-row${selected ? ' is-selected' : ''}${localFolder && (path[columnIndex + 1] || chosenAlbum) ? ' is-ancestor' : ''}${!sharedFolder && dropTargetId === item.id ? ' is-drop-target' : ''}`}
                {...(localFolder ? getGroupDropProps(item) : {})}>
                {rowMenu(entry, <button type="button" className="acp-column-row-main" data-entry-id={sharedFolder ? `shared-folder:${item.id}` : item.id}
                  {...(selecting || sharedFolder ? {} : localFolder ? getFolderDragProps(item) : getAlbumDragProps(item, sourceId))}
                  disabled={selecting && !selectable(entry)} aria-label={`${selecting ? folder ? '选择文件夹' : '选择相册' : folder ? '浏览文件夹' : '预览相册'} ${item.name}`} aria-pressed={selected}
                  aria-description={shareDescription || undefined}
                  title={`${item.name} · ${count} ${sharedFolder ? '个相册' : folder ? '项' : '张照片'}${shareDescription ? `\n${shareDescription}` : ''}`} onClick={() => choose(entry, columnIndex)}
                  onDoubleClick={() => { if (!selecting && !folder) onOpen(item); }} onKeyDown={event => onRowKeyDown(event, entry, columnIndex, rowIndex, entries)}>
                  {folder ? <FolderGlyph color={localFolder ? colors[item.id] : undefined} /> : <span className="acp-column-album-thumb">{item.image ? <AlbumColumnImage src={item.image} /> : <IconSimilarStack />}</span>}
                  <span className="acp-column-row-copy"><span className="acp-column-row-name">{item.name}</span><CardSharingStatus item={item} type={folder ? '文件夹' : '相册'} /></span>
                  {pinned && <span className="acp-column-pin" aria-label="已置顶"><IconStar /></span>}
                  {folder && <IconChevronRight className="acp-column-chevron" />}
                </button>, false, sourceId)}
              </div>;
            })}
            {!group && <div className="acp-column-utility"><button type="button" className={`acp-column-unfiled${view === 'unfiled' ? ' is-selected' : ''}`} onClick={() => { setAlbumChoice(null); onView('unfiled'); }}><IconSimilarStack /><span>未归类</span><small>{unfiledCount}</small><IconChevronRight /></button></div>}
            {!entries.length && <div className="acp-column-empty"><FolderGlyph /><span>{query ? '没有匹配的结果' : group?.virtual ? '没有未归类的相册' : '空文件夹'}</span>{!creationInDock && canOrganize && !group?.virtual && <button type="button" onClick={() => onCreate(group?.id || null)}><IconPlus />新建文件夹</button>}</div>}
          </div>
          <footer>{entries.filter(entry => entry.kind !== 'album').length} 个文件夹{group && ` · ${entries.filter(entry => entry.kind === 'album').length} 个相册`}</footer>
        </section>;
      })}
      {chosenAlbum ? <aside className="acp-column-inspector" ref={element => { panelRefs.current[columns.length] = element; }} aria-label="选中相册预览">
        <header className="acp-column-heading"><span>相册预览</span><IconSimilarStack /></header>
        <div className="acp-column-album-preview"><button className="acp-column-cover" type="button" onClick={() => onOpen(chosenAlbum)} aria-label={`打开相册 ${chosenAlbum.name}`}>{chosenAlbum.image ? <AlbumColumnImage src={chosenAlbum.image} alt={chosenAlbum.name} /> : <IconSimilarStack />}</button>
          <h3>{chosenAlbum.name}</h3><CardSharingStatus item={chosenAlbum} />
          <button className="acp-column-open" type="button" onClick={() => onOpen(chosenAlbum)}>打开相册<IconChevronRight /></button>
          <dl><div><dt>照片</dt><dd>{chosenAlbum.count} 张</dd></div><div><dt>更新时间</dt><dd>{chosenAlbum.time || (chosenAlbum.updatedAt ? new Date(chosenAlbum.updatedAt).toLocaleDateString() : '暂无')}</dd></div><div><dt>所在文件夹</dt><dd>{chosenAlbum.groups.map(id => groups.find(group => group.id === id)?.name).filter(Boolean).join('、') || '未归类'}</dd></div></dl>
        </div>
      </aside> : <aside className="acp-column-rest" aria-label="当前目录概览"><FolderGlyph color={colors[parentId]} /><strong>{virtualGroup?.name || parent?.name || '小组空间'}</strong><span>{query ? `“${query}”` : parent ? '文件夹' : workspaceName}</span></aside>}
    </div>}
    {footer}
  </section>;
}

