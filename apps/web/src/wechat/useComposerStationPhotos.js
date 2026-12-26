import React from 'react';
import { Toast } from '../ui';
import { subscribe } from '../services/transferStore';
import { getToken, tabWorkspaceHeaders } from '../services/sessionToken';
import { readableStationPhotos } from '../services/newsStationPhotos';
import { getMediaKind, getPhotoId } from '../utils/photoMedia';
import { pickerPhoto } from './pickerPhoto';

const stationRead = Symbol('stationRead');

async function readStationItems(photos, workspaceId, signal) {
  // The candidates supply IDs only. Never reuse their cached URLs or metadata.
  const candidates = photos.filter(photo => photo && !photo.uploadPlaceholder && getMediaKind(photo) === 'image')
    .map(getPhotoId).filter(Boolean).map(id => ({ id }));
  const items = await readableStationPhotos(candidates, { workspaceId, signal });
  return items.map(photo => pickerPhoto(photo)).filter(Boolean);
}

export default function useComposerStationPhotos({ open, enabled, userId, workspaceId }) {
  const token = getToken();
  const scope = React.useMemo(() => ({ enabled, userId, workspaceId, token }), [enabled, userId, workspaceId, token]);
  const [result, setResult] = React.useState(null);
  const current = React.useRef(null);
  const mountedScope = React.useRef(null);
  const picking = React.useRef(null);
  const cancelPick = React.useCallback(() => {
    picking.current?.controller.abort();
    picking.current = null;
  }, []);
  React.useLayoutEffect(() => {
    mountedScope.current = scope;
    return () => {
      mountedScope.current = null;
      cancelPick();
    };
  }, [scope, cancelPick]);

  React.useEffect(() => {
    if (!open || !scope.enabled || !scope.userId || scope.workspaceId === undefined || !scope.token) return undefined;
    const binding = tabWorkspaceHeaders(scope.token);
    const entry = {
      scope,
      isCurrent: () => current.current === entry && mountedScope.current === scope &&
        getToken() === scope.token && tabWorkspaceHeaders(scope.token) === binding,
    };
    current.current = entry;
    const unsubscribe = subscribe(photos => {
      if (entry.list && picking.current?.station === entry.list) cancelPick();
      entry.list?.abort();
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
      if (entry.list && picking.current?.station === entry.list) cancelPick();
      current.current = null;
      entry.list?.abort();
      unsubscribe();
    };
  }, [open, scope, cancelPick]);

  const confirmPhotos = React.useCallback(async (photos, accept, isTargetCurrent = () => true) => {
    if (mountedScope.current !== scope || !scope.enabled || !scope.userId || scope.workspaceId === undefined ||
      !scope.token || scope.token !== getToken() || !isTargetCurrent()) return false;
    const ids = photos.map(getPhotoId);
    if (!ids.length || ids.some(id => !id)) {
      Toast.warning('该照片缺少可核对的图库编号');
      return false;
    }
    const station = photos.find(item => item[stationRead])?.[stationRead];
    if (station && (current.current?.list !== station || !current.current?.isCurrent())) return false;

    cancelPick();
    const controller = new AbortController();
    const binding = tabWorkspaceHeaders(scope.token);
    const pending = { controller, station };
    picking.current = pending;
    const isCurrent = () => picking.current === pending && !controller.signal.aborted &&
      mountedScope.current === scope && getToken() === scope.token &&
      tabWorkspaceHeaders(scope.token) === binding && isTargetCurrent();
    try {
      const fresh = await readStationItems(photos, scope.workspaceId, controller.signal);
      if (!isCurrent()) return false;
      const byId = new Map(fresh.map(photo => [getPhotoId(photo), photo]));
      if (ids.every(id => byId.has(id))) return accept(ids.map(id => byId.get(id))) !== false;
      Toast.warning('所选照片已无法在当前小组使用，请重新选图');
    } catch (error) {
      if (isCurrent()) Toast.warning([401, 403, 404].includes(error?.status)
        ? '所选照片已无法在当前小组使用，请重新选图' : '暂时无法核对所选照片，请重试');
    } finally {
      if (picking.current === pending) picking.current = null;
    }
    return false;
  }, [scope, cancelPick]);

  const items = open && result?.entry.scope === scope && result.entry.isCurrent() ? result.items : [];
  return { items, confirmPhotos, cancelPick };
}
