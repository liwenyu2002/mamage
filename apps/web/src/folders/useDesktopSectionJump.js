import { useEffect, useRef, useState } from 'react';

export default function useDesktopSectionJump(home) {
  const mainRef = useRef(null);
  const [request, setRequest] = useState(null);

  useEffect(() => {
    if (!request) return;
    if (!home) {
      setRequest(null);
      return;
    }
    const target = request.id === 'desktop' ? mainRef.current
      : mainRef.current?.querySelector(`[data-desktop-section="${request.id}"]`);
    const spotlight = target?.querySelector(':scope > .acp-section-spotlight');
    if (!spotlight) return;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let timer;
    let animation;
    const highlight = () => {
      window.removeEventListener('scroll', settled);
      if (reducedMotion) {
        spotlight.classList.add('is-located');
        timer = window.setTimeout(() => spotlight.classList.remove('is-located'), 1000);
      } else {
        animation = spotlight.animate([
          { opacity: 0 }, { opacity: 1, offset: .2 }, { opacity: .15, offset: .45 },
          { opacity: .85, offset: .65 }, { opacity: 0 },
        ], { duration: 1300, easing: 'ease-out' });
      }
    };
    const settled = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(highlight, 140);
    };
    const frame = window.requestAnimationFrame(() => {
      window.addEventListener('scroll', settled, { passive: true });
      target.scrollIntoView({ behavior: reducedMotion ? 'instant' : 'smooth', block: 'start' });
      settled();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('scroll', settled);
      window.clearTimeout(timer);
      animation?.cancel();
      spotlight.classList.remove('is-located');
    };
  }, [home, request]);

  return { mainRef, setJumpRequest: setRequest };
}
