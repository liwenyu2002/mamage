import { useEffect, useState } from 'react';

export default function useMaxWidth(pixels) {
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && window.innerWidth <= pixels);

  useEffect(() => {
    const query = window.matchMedia?.('(max-width: ' + pixels + 'px)');
    if (!query) {
      const update = () => setMatches(window.innerWidth <= pixels);
      update();
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const update = () => setMatches(query.matches);
    update();
    if (query.addEventListener) {
      query.addEventListener('change', update);
      return () => query.removeEventListener('change', update);
    }
    query.addListener(update);
    return () => query.removeListener(update);
  }, [pixels]);

  return matches;
}
