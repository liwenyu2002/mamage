import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export default function useViewerPhotoDetails({ visible, open, photoId, read, analysisStatus }) {
  const activation = useMemo(() => visible && photoId ? { photoId, read } : null, [visible, photoId, read]);
  const [result, setResult] = useState(null);
  const [denials, setDenials] = useState(null);
  const pending = useRef(null);
  const photo = result?.activation === activation ? result?.photo : null;
  const denied = denials?.read === read && denials.ids.has(photoId);

  useEffect(() => {
    if (!activation || !open) return undefined;
    const controller = new AbortController();
    const request = { activation, patch: null };
    pending.current = request;
    read(photoId, { signal: controller.signal, timeoutMs: 8000, cache: 'no-store' }).then(data => {
      if (controller.signal.aborted || String(data?.id) !== photoId) return;
      setResult({ activation, photo: request.patch ? { ...data, ...request.patch } : data });
      setDenials(previous => {
        if (previous?.read !== read || !previous.ids.has(photoId)) return previous;
        const ids = new Set(previous.ids);
        ids.delete(photoId);
        return { read, ids };
      });
    }).catch(error => {
      if (controller.signal.aborted || !([401, 403, 404].includes(error?.status) || error?.code === 'AUTH_SESSION_CHANGED')) return;
      setResult(null);
      setDenials(previous => ({ read, ids: new Set([...(previous?.read === read ? previous.ids : []), photoId]) }));
    }).finally(() => {
      if (pending.current === request) pending.current = null;
    });
    return () => controller.abort();
  }, [activation, open, photoId, read, analysisStatus]);

  const apply = useCallback((id, patch) => {
    if (String(id) !== activation?.photoId) return;
    const request = pending.current;
    if (request?.activation === activation) request.patch = { ...request.patch, ...patch };
    setResult(previous => previous?.activation === activation
      ? { activation, photo: { ...previous.photo, ...patch } } : previous);
  }, [activation]);
  return { photo, denied, apply };
}
