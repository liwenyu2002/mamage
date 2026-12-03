import { useEffect, useState } from 'react';
import { pollWhileVisible } from './services/visiblePolling';
import { fetchProjectImportStatuses } from './services/projectService';

import { workspaceHeaders } from './utils/workspaceHeaders.mjs';

const empty = Object.freeze({});

export default function useProjectImportStatuses(albums, { userId, unitId, demo = false }) {
  const ids = [...new Set(albums.map(album => album.id))].join(',');
  const scope = JSON.stringify([userId, unitId, demo]);
  const [result, setResult] = useState(null);

  useEffect(() => {
    if (!ids) return;
    const projects = ids.split(',');
    return pollWhileVisible(async signal => {
      const statuses = {};
      for (let i = 0; i < projects.length && !signal.aborted; i += 50) {
        const batch = await fetchProjectImportStatuses(projects.slice(i, i + 50), { demo, signal, headers: demo ? undefined : workspaceHeaders(unitId) });
        Object.assign(statuses, batch.statuses);
      }
      if (!signal.aborted) setResult({ scope, statuses });
      return 15000;
    }, 15000);
  }, [ids, scope, demo, unitId]);

  return result?.scope === scope && ids ? result.statuses : empty;
}
