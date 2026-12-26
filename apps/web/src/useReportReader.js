import React from 'react';
import { useNavigationLayer } from './useNavigation';

// Only identifiers and position survive a visit to writing or the photo viewer.
// Always resolve the article and album against the current authorized results.
export default function useReportReader(name, scope, results) {
  const [visit, open, close] = useNavigationLayer(name, scope);
  const reading = visit && results?.find(({ article, albums }) =>
    article.eventId === visit.eventId && article.id === visit.assetId &&
    albums.some(album => album.projectId === visit.projectId));
  const prefix = React.useId();
  const controlId = React.useCallback((article, album) =>
    `${prefix}-read-${article.eventId}-${article.id}-${album}`, [prefix]);
  const last = React.useRef(null);
  React.useLayoutEffect(() => {
    if (visit && results && !reading) close();
    if (!visit && last.current) document.getElementById(last.current)?.focus();
    last.current = reading ? controlId(reading.article, visit.fromAlbum) : null;
  }, [visit, reading, results, close, controlId]);
  const read = (article, projectId) =>
    open({ eventId: article.eventId, assetId: article.id, projectId, fromAlbum: projectId, position: 0 });
  return { read, controlId, reader: reading && { ...reading, visit, projectId: visit.projectId, onClose: close } };
}
