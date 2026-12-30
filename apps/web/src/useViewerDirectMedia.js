import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { getDirectMediaLease, isDirectMediaDenied, peekViewerDirectMediaLease } from './services/directStorage';
import { getToken, subscribeSessionChange } from './services/sessionToken';
import { isImageUrl } from './utils/photoMedia';

export default function useViewerDirectMedia({ enabled, photoId, variant, proxySrc, scope, isGalleryDenied, videoRef }) {
  const token = useSyncExternalStore(subscribeSessionChange, getToken, () => null);
  const albumToken = useRef(token);
  const sessionChanged = token !== albumToken.current;
  const activation = useMemo(() => enabled && token && !sessionChanged && photoId && proxySrc
    ? { photoId, variant, scope } : null,
  [enabled, token, sessionChanged, photoId, variant, scope, proxySrc]);
  const [result, setResult] = useState(null);
  const [renewal, renew] = useState(0);
  const resume = useRef(null);
  const active = result?.activation === activation ? result : null;
  const candidate = active ? (active.lease?.isCurrent() ? active.lease : null)
    : activation && peekViewerDirectMediaLease(photoId, variant, scope);
  const lease = videoRef ? (isImageUrl(candidate?.url) ? null : candidate)
    : candidate?.expiresAt > Date.now() ? candidate : null;
  const denied = enabled && (sessionChanged || active?.denied);

  useEffect(() => {
    if (!activation) return undefined;
    let active = true;
    const isCurrent = () => active && !isGalleryDenied();
    getDirectMediaLease(activation.photoId, activation.variant, {
      scope: activation.scope, isCurrent,
    }).then(lease => {
      if (!isCurrent() || !lease?.isCurrent() || lease.expiresAt <= Date.now()) return;
      // The authorized proxy may already be playing while the signing request runs.
      const video = videoRef?.current;
      if (videoRef && isImageUrl(lease.url)) {
        lease.invalidate();
        return;
      }
      if (video && video.getAttribute('src') !== lease.url && (!video.paused || video.currentTime > 0)) return;
      setResult({ activation, lease });
    }).catch(error => {
      if (isCurrent() && isDirectMediaDenied(error)) {
        setResult({ activation, denied: true });
      }
    });
    return () => { active = false; };
  }, [activation, isGalleryDenied, videoRef, renewal]);

  useEffect(() => {
    if (!activation || !candidate || videoRef) return undefined;
    let timer;
    function refreshExpiredImage() {
      clearTimeout(timer);
      const remaining = candidate.expiresAt - Date.now();
      if (remaining > 0) {
        timer = setTimeout(refreshExpiredImage, remaining);
      } else if (!document.hidden && candidate.isCurrent()) {
        candidate.invalidate();
        setResult({ activation });
        renew(value => value + 1);
      }
    }
    refreshExpiredImage();
    document.addEventListener('visibilitychange', refreshExpiredImage);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', refreshExpiredImage);
    };
  }, [activation, candidate, videoRef]);

  function onError(event) {
    const media = event.currentTarget;
    if (!lease || media.getAttribute('src') !== lease.url) return;
    lease.invalidate();
    if (videoRef?.current === media) {
      resume.current = { activation, time: media.currentTime, play: !media.paused };
    }
    // Keep this activation on the proxy. Revisiting the slide can sign again.
    setResult({ activation });
  }

  function resumeVideo(video) {
    const previous = resume.current;
    resume.current = null;
    if (previous?.activation !== activation) return;
    if (previous.time > 0 && Number.isFinite(video.duration)) video.currentTime = Math.min(previous.time, video.duration);
    if (previous.play) video.play()?.catch(() => {});
  }

  return { src: denied ? '' : lease?.url || proxySrc, denied, onError, resumeVideo };
}
