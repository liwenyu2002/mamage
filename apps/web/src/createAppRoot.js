import { createRoot } from 'react-dom/client';
import './liquidGlass.css';
import './ui/glass.css';
import { applyGlassCompatibility } from './ui/glassCompatibility';
import { applyGlassAppearance, readGlassAppearance } from './ui/glassAppearance';

export function createAppRoot() {
  applyGlassCompatibility(window);
  applyGlassAppearance(readGlassAppearance());
  return createRoot(document.getElementById('root'));
}
