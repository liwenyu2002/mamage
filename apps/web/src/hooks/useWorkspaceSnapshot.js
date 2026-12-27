import React from 'react';
import { fetchWorkspaces } from '../services/workspaceService';

// The session hint keeps album/search startup parallel on current servers.
// Once explicitly rejected it must not be reused, even if account lookup fails.
export default function useWorkspaceSnapshot(user, revision) {
  const [snapshot, setSnapshot] = React.useState(null);
  React.useEffect(() => {
    if (!user) {
      setSnapshot(null);
      return undefined;
    }
    const controller = new AbortController();
    const options = { signal: controller.signal, timeoutMs: 10000 };
    const save = next => {
      if (!controller.signal.aborted) setSnapshot({ userId: user.id, ...next });
    };
    const ready = data => save({ data, loaded: true });
    async function recover() {
      if (controller.signal.aborted) return;
      save({ denied: true });
      try {
        const current = await fetchWorkspaces({ ...options, accountWorkspace: true });
        if (typeof current?.enabled === 'boolean') return ready(current);
      } catch { /* Keep the rejected scope closed until a retry succeeds. */ }
      save({ denied: true, retry: recover });
    }
    fetchWorkspaces(options).then(ready, error => {
      if (error.status === 403 && user.permissions?.includes('photos.view')) return recover();
      if (controller.signal.aborted) return;
      // A refresh failure cannot reinstate the original, possibly revoked
      // /users/me hint. Keep the verified scope or offer an account retry.
      setSnapshot(last => {
        if (last?.userId === user.id) {
          if (last.denied) return { ...last, retry: recover };
          if (last.loaded) return last;
        }
        // Older installations may not expose /workspaces at all.
        return { userId: user.id, data: null, loaded: true };
      });
    });
    return () => controller.abort();
  }, [user, revision]);

  const current = user && snapshot?.userId === user.id ? snapshot : null;
  const data = current?.data;
  const info = data?.enabled ? data : null;
  const unitId = current?.denied ? undefined : data ? info?.activeUnitId ?? null
    : current?.loaded ? user?.activeUnitId ?? null : user?.activeUnitId;
  return { data, info, unitId, loaded: !!current?.loaded, denied: !!current?.denied, retry: current?.retry };
}
