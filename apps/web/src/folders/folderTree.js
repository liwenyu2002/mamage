export const MAX_FOLDER_DEPTH = 5;
export const FOLDER_DEPTH_LIMIT_MESSAGE = `最多支持 ${MAX_FOLDER_DEPTH} 级文件夹`;
export const ROOT_DROP_ID = 'folder-root';
// React replaces the folder and album arrays on edits. Index each immutable snapshot once.
const trees = new WeakMap();
const memberships = new WeakMap();
const directoryCounts = new WeakMap();
const empty = Object.freeze([]);

function append(map, key, item) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(item);
}

// Shares are entry points, never editable nodes in the local tree. Only a local copy
// uses a group ID. A missing/deleted placement falls back to the workspace root.
export function workspaceShares(folders, groups, locations) {
  const byParent = new Map(), placements = new Map(), copies = new Map();
  for (const folder of folders) {
    const copy = folder.mode === 'copy' && folder.copyFolderId && folderById(String(folder.copyFolderId), groups);
    if (copy) {
      copies.set(folder.id, copy);
      continue;
    }
    const target = locations[folder.id];
    if (target === null) continue;
    const group = folderById(target, groups);
    const parentId = group && group.kind !== 'smart' ? group.id : null;
    placements.set(folder.id, parentId);
    append(byParent, parentId, folder);
  }
  return { byParent, placements, copies };
}

function folderTree(groups) {
  if (trees.has(groups)) return trees.get(groups);
  const byId = new Map(), children = new Map(), descendants = new Map(), height = new Map();
  for (const group of groups) {
    byId.set(group.id, group);
    append(children, group.parentId || null, group);
  }
  for (const group of groups) {
    const seen = new Set();
    for (let parent = group; parent && !seen.has(parent.id); parent = byId.get(parent.parentId)) {
      seen.add(parent.id);
      if (!descendants.has(parent.id)) descendants.set(parent.id, new Set());
      descendants.get(parent.id).add(group.id);
      height.set(parent.id, Math.max(height.get(parent.id) || 0, seen.size));
    }
  }
  const tree = { byId, children, descendants, height };
  trees.set(groups, tree);
  return tree;
}

export function folderById(id, groups) {
  return id == null ? undefined : folderTree(groups).byId.get(id);
}

export function childFolders(parentId, groups) {
  return folderTree(groups).children.get(parentId || null) || empty;
}

export function folderPath(group, groups) {
  const path = [], seen = new Set();
  while (group && !seen.has(group.id)) {
    path.unshift(group); seen.add(group.id);
    group = folderTree(groups).byId.get(group.parentId);
  }
  return path;
}

export function sharedFolderPath(group, groups, rootId) {
  const path = folderPath(group, groups);
  const rootIndex = path.findIndex(item => item.id === rootId);
  return rootIndex >= 0 ? path.slice(rootIndex) : [];
}

export function folderBranchHeight(sourceId, groups) {
  return folderTree(groups).height.get(sourceId) || 1;
}

export function folderMoveIssue(sourceId, targetId, groups) {
  const { byId } = folderTree(groups);
  const source = byId.get(sourceId), target = byId.get(targetId);
  if (!source) return '文件夹已不存在';
  if (targetId && !target) return '目标文件夹已不存在';
  if (source.id === targetId) return '不能移入自身';
  const targetPath = folderPath(target, groups);
  if (targetPath.some(group => group.id === sourceId)) return '不能移入自己的子文件夹';
  if ((source.parentId || null) === (targetId || null)) return target ? '已经在这个文件夹中' : '已经在顶层';
  if (targetPath.length + folderBranchHeight(sourceId, groups) > MAX_FOLDER_DEPTH) return FOLDER_DEPTH_LIMIT_MESSAGE;
  return '';
}

function albumMembership(albums) {
  let index = memberships.get(albums);
  if (!index) {
    const positions = new Map();
    for (const [position, album] of albums.entries()) {
      for (const id of new Set(album.groups)) append(positions, id, position);
    }
    index = { positions, direct: new Map(), subtrees: new WeakMap(), dates: new WeakMap(), latest: new WeakMap() };
    memberships.set(albums, index);
  }
  return index;
}

export function directFolderAlbums(group, albums) {
  if (group.kind === 'smart') {
    const { year, group: requiredGroup, text } = group.rule || {};
    return albums.filter(album => (!album.isShared || album.groups.length > 0)
      && (!year || album.year === year) && (!requiredGroup || album.groups.includes(requiredGroup))
      && (!text || album.name.includes(text)));
  }
  const { positions, direct } = albumMembership(albums);
  const entries = positions.get(group.id);
  if (!entries) return empty;
  if (!direct.has(group.id)) direct.set(group.id, entries.map(position => albums[position]));
  return direct.get(group.id);
}

export function groupsWithAlbumIds(groups, albums) {
  return groups.map(group => ({ ...group,
    projectIds: group.kind === 'smart' ? [] : directFolderAlbums(group, albums).map(album => album.id),
  }));
}

export function groupAlbums(group, albums, groups = empty) {
  if (group.kind === 'smart') return directFolderAlbums(group, albums);
  const ids = folderTree(groups).descendants.get(group.id);
  if (!ids) return empty;
  if (ids.size === 1) return directFolderAlbums(group, albums);
  const { positions, subtrees } = albumMembership(albums);
  let snapshot = subtrees.get(groups);
  if (!snapshot) {
    snapshot = new Map();
    subtrees.set(groups, snapshot);
  }
  if (!snapshot.has(group.id)) {
    // Merge by source position: placements can overlap without collapsing
    // distinct rows or changing the order of a sorted or filtered catalog.
    const found = new Set();
    for (const id of ids) {
      for (const position of positions.get(id) || empty) found.add(position);
    }
    snapshot.set(group.id, [...found].sort((a, b) => a - b).map(position => albums[position]));
  }
  return snapshot.get(group.id);
}

// A folder sorts by its newest valid activity date, even in ascending mode.
// Reuse the same album membership and date values across both sort directions.
export function folderLatestEventTime(group, albums, groups = empty) {
  const { dates, latest } = albumMembership(albums);
  const smart = group.kind === 'smart';
  const key = smart ? group : groupAlbums(group, albums, groups);
  if (!latest.has(key)) {
    const members = smart ? directFolderAlbums(group, albums) : key;
    let newest = null;
    for (const album of members) {
      if (!dates.has(album)) {
        const date = album.eventDate;
        const time = date ? Date.parse(date) : NaN;
        dates.set(album, Number.isFinite(time) ? time : null);
      }
      const time = dates.get(album);
      if (time !== null && (newest === null || time > newest)) newest = time;
    }
    latest.set(key, newest);
  }
  return latest.get(key);
}

export function folderAlbumCount(group, albums, groups) {
  let byAlbums = directoryCounts.get(groups);
  if (!byAlbums) {
    byAlbums = new WeakMap();
    directoryCounts.set(groups, byAlbums);
  }
  let counts = byAlbums.get(albums);
  if (!counts) {
    counts = { manual: new Map(), smart: new WeakMap() };
    const { byId } = folderTree(groups);
    const paths = new Map();
    for (const album of albums) {
      const folders = new Set();
      for (const id of album.groups) {
        if (!paths.has(id)) paths.set(id, folderPath(byId.get(id), groups).map(folder => folder.id));
        for (const ancestor of paths.get(id)) folders.add(ancestor);
      }
      // An album placed under two descendants still counts once at their parent.
      for (const id of folders) counts.manual.set(id, (counts.manual.get(id) || 0) + 1);
    }
    byAlbums.set(albums, counts);
  }
  if (group.kind === 'smart') {
    const smartCounts = counts.smart;
    if (!smartCounts.has(group)) smartCounts.set(group, directFolderAlbums(group, albums).length);
    return smartCounts.get(group);
  }
  return counts.manual.get(group.id) || 0;
}

export function folderPreviewItems(group, albums, groups) {
  return [
    ...childFolders(group.id, groups).map(item => ({
      kind: 'folder', item, childCount: childFolders(item.id, groups).length,
      albumCount: directFolderAlbums(item, albums).length,
    })),
    ...directFolderAlbums(group, albums).map(item => ({ kind: 'album', item })),
  ];
}
