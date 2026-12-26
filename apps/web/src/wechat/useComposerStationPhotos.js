import React from 'react';
import { Toast } from '../ui';
import { subscribe } from '../services/transferStore';
import { getToken, tabWorkspaceHeaders } from '../services/sessionToken';
import { readableStationPhotos } from '../services/newsStationPhotos';
import { pickerPhoto } from './pickerPhoto';

const stationRead = Symbol('stationRead');

async function readStationItems(photos, workspaceId, signal) {
  // Start with identifiers and candidate URLs only. Editor captions and other
  // metadata must come from the current workspace's response.
  const candidates = photos.map(photo => pickerPhoto(photo)).filter(Boolean).map(({ id, url }) => ({ id, url }));
  const items = await readableStationPhotos(candidates, { workspaceId, signal });
  return items.map(photo => pickerPhoto(photo)).filter(Boolean);
}

export default function useComposerStationPhotos(open, userId, workspaceId) {
  const token = getToken();
  const scope = React.useMemo(() => ({ open, userId, workspaceId, token }), [open, userId, workspaceId, token]);
  const [result, setResult] = React.useState(null);
  const current = React.useRef(null);
  const mountedScope = React.useRef(null);
  React.useLayoutEffect(() => {
    mountedScope.current = scope;
    return () => { mountedScope.current = null; };
  }, [scope]);

  React.useEffect(() => {
    if (!scope.open || !scope.userId || scope.workspaceId === undefined || !scope.token) return undefined;
    const binding = tabWorkspaceHeaders(scope.token);
    const entry = {
      scope,
      isCurrent: () => current.current === entry && mountedScope.current === scope &&
        getToken() === scope.token && tabWorkspaceHeaders(scope.token) === binding,
    };
    current.current = entry;
    const unsubscribe = subscribe(photos => {
      entry.list?.abort();
      entry.pick?.abort();
      const controller = new AbortController();
      entry.list = controller;
      setResult(null);
      readStationItems(photos, scope.workspaceId, controller.signal).then(items => {
        if (entry.isCurrent() && !controller.signal.aborted) {
          setResult({ entry, items: items.map(item => ({ ...item, [stationRead]: controller })) });
        }
      }).catch(() => {
        if (entry.isCurrent() && !controller.signal.aborted) Toast.warning('暂时无法核对中转站照片，请关闭选图后重试');
      });
    });
    return () => {
      current.current = null;
      entry.list?.abort();
      entry.pick?.abort();
      unsubscribe();
    };
  }, [scope]);

  const confirmPhoto = async (item, onPick) => {
    const entry = current.current;
    if (!item[stationRead]) {
      entry?.pick?.abort();
      onPick(item);
      return;
    }
    if (entry?.scope !== scope || entry.list !== item[stationRead] || !entry.isCurrent()) return;
    entry.pick?.abort();
    const controller = new AbortController();
    entry.pick = controller;
    try {
      const [photo] = await readStationItems([item], scope.workspaceId, controller.signal);
      if (!entry.isCurrent() || controller.signal.aborted) return;
      if (photo) onPick(photo);
      else Toast.warning('该照片已无法在当前小组使用');
    } catch {
      if (entry.isCurrent() && !controller.signal.aborted) Toast.warning('暂时无法核对该照片，请重试');
    }
  };

  const items = result?.entry.scope === scope && result.entry.isCurrent() ? result.items : [];
  return { items, confirmPhoto };
}
