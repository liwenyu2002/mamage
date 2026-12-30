import React from 'react';
import { GlassLayer } from '../components/liquid-glass/glass-layer';
import { DEFAULT_GLASS_BLUR, GLASS_APPEARANCE_EVENT, readGlassAppearance } from './glassAppearance';
import './overlayGlass.css';

const optics = {
  borderAlpha: 0.12,
  refraction: 0.25,
  cursorLight: false,
  dark: { tint: 0.92, borderAlpha: 0.16 },
};

function subscribeToAppearance(update) {
  window.addEventListener(GLASS_APPEARANCE_EVENT, update);
  return () => window.removeEventListener(GLASS_APPEARANCE_EVENT, update);
}

export default function OverlayGlass({ softwarePixelRatio }) {
  const blur = React.useSyncExternalStore(subscribeToAppearance, () => readGlassAppearance().blur, () => DEFAULT_GLASS_BLUR);
  if (typeof document === 'undefined' || document.documentElement.dataset.glassFallback === 'true') return null;
  return <GlassLayer material="clear" tint={0.9} blur={blur} optics={optics} swell={false} pull={false} softwarePixelRatio={softwarePixelRatio} />;
}
