import { workspaceHeaders } from '../utils/workspaceHeaders.mjs';
import { parseRecordId } from '../utils/recordId';
import { request } from './request';

const desktopPreferences = ({ pins, recentItems, colors, sharedFolderLocations = {}, sharedRootAlbums = [], sharedRootFolders = [] } = {}) => ({
  pins, recentItems, colors, sharedFolderLocations, sharedRootAlbums, sharedRootFolders,
});

export const loadAlbumDesktop = async (scope, signal) => {
  const data = await request('/api/album-desktop', {
    timeoutMs: 20000, signal, headers: scope ? workspaceHeaders(scope.unitId) : undefined,
  });
  const groups = data.groups.map(group => ({ ...group,
    projectIds: [...new Set((Array.isArray(group.projectIds) ? group.projectIds : []).map(parseRecordId).filter(Boolean))],
  }));
  return { ...data, groups, preferences: desktopPreferences(data.preferences) };
};
export const saveAlbumDesktop = (data, scope) => request('/api/album-desktop/state', { method: 'PUT', data: { ...data,
  ...(data.preferences ? { preferences: desktopPreferences(data.preferences) } : {}), scope, sharedReferencesVersion: 1 },
  headers: scope ? workspaceHeaders(scope.unitId) : undefined, timeoutMs: 20000 });

// Coalesce fast interactions, serialize writes, and never overwrite another tab's revision.
export function createDesktopSaver(initial, onError, onStatus, getRevokedAlbumIds) {
  let revision = { workspaceRevision: initial.workspaceRevision, userRevision: initial.userRevision };
  const groupKey = value => JSON.stringify(value.map(group => ({ ...group, projectIds: [...(group.projectIds || [])].sort((a,b)=>a-b) })));
  let groups = initial.groups;
  const preferenceKey = value => JSON.stringify(desktopPreferences(value));
  let preferences = preferenceKey(initial.preferences);
  let pending;
  let running;
  let blocked;
  const isTransient = error => !error.status || error.status === 408 || error.status === 429 || error.status >= 500;
  async function persist(data) {
    for (let attempt = 0; ; attempt += 1) {
      try { return await saveAlbumDesktop(data, initial.scope); }
      catch (error) {
        if (!isTransient(error) || attempt >= 2) throw error;
        await new Promise(resolve => setTimeout(resolve, 300 * (2 ** attempt)));
      }
    }
  }
  async function drain() {
    onStatus?.('saving');
    try {
      while (pending) {
        const next = pending;
        pending = null;
        // Compare both snapshots using current grants so a revocation is never a folder edit.
        const revoked = getRevokedAlbumIds?.();
        const visibleGroups = value => revoked?.size ? value.map(group => ({ ...group,
          projectIds: (group.projectIds || []).filter(id => !revoked.has(Number(id))),
        })) : value;
        const nextGroups = visibleGroups(next.groups);
        const groupsChanged = groupKey(nextGroups) !== groupKey(visibleGroups(groups));
        const preferenceJson = preferenceKey(next.preferences);
        if (!groupsChanged && preferenceJson === preferences) continue;
        const result = await persist({ ...revision,
          ...(groupsChanged ? { groups: nextGroups } : {}),
          ...(preferenceJson !== preferences ? { preferences: next.preferences } : {}) });
        revision = {
          workspaceRevision: groupsChanged ? result.workspaceRevision : revision.workspaceRevision,
          userRevision: preferenceJson !== preferences ? result.userRevision : revision.userRevision,
        };
        if (groupsChanged) groups = next.groups;
        preferences = preferenceJson;
      }
      onStatus?.('saved');
      return true;
    } catch (error) {
      blocked = !isTransient(error);
      onStatus?.('error'); onError(error);
      return false;
    } finally { running = null; }
  }
  return {
    canRetry() { return !blocked; },
    save(next) {
      if (blocked) return Promise.resolve(false);
      pending = next;
      if (!running) running = Promise.resolve().then(drain);
      return running;
    },
  };
}
