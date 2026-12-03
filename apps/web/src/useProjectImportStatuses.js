import { useEffect, useState } from 'react';
import { fetchProjectImportStatuses } from './services/projectService';

import { workspaceHeaders } from './utils/workspaceHeaders.mjs';

const empty = Object.freeze({});

export default function useProjectImportStatuses(albums, { userId, unitId, demo = false }) {
  const ids = [...new Set(albums.map(album => album.id))].join(',');
  const scope = JSON.stringify([userId, unitId, demo]);
  const [result, setResult] = useState(null);

  useEffect(() => {
    if (!ids) return;
    const controller = new AbortController();
    const projects = ids.split(',');
    let timer;
    let busy = false;

    async function refresh() {
      clearTimeout(timer);
      if (busy || document.hidden || controller.signal.aborted) return;
      busy = true;
      try {
        const statuses = {};
        for (let i = 0; i < projects.length && !controller.signal.aborted; i += 50) {
          const batch = await fetchProjectImportStatuses(projects.slice(i, i + 50), { demo, signal: controller.signal, headers: demo ? undefined : workspaceHeaders(unitId) });
          Object.assign(statuses, batch.statuses);
        }
        if (!controller.signal.aborted) setResult({ scope, statuses });
      } catch {
        // Album cards remain usable while their optional import status is unavailable.
      } finally {
        busy = false;
        if (!controller.signal.aborted && !document.hidden) timer = setTimeout(refresh, 15000);
      }
    }

    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [ids, scope, demo, unitId]);

  return result?.scope === scope && ids ? result.statuses : empty;
}
