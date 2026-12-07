// Keep the existing preference key so previously chosen appearances migrate.
export const GLASS_APPEARANCE_KEY = 'mamage-viewer-appearance';
export const GLASS_APPEARANCE_EVENT = 'mamage-appearance-change';
export const GLASS_BLUR_LEVELS = [
  { value: 9, label: '低' },
  { value: 20, label: '中' },
  { value: 28, label: '高' },
];
const [lowBlur, mediumBlur, highBlur] = GLASS_BLUR_LEVELS.map(level => level.value);
export const DEFAULT_GLASS_BLUR = mediumBlur;
const appliedAppearances = new WeakMap();

export function normalizeGlassAppearance(value) {
  const previousBlur = Number.isFinite(value?.blur) ? value.blur : DEFAULT_GLASS_BLUR;
  const blur = previousBlur < (lowBlur + mediumBlur) / 2 ? lowBlur
    : previousBlur > (mediumBlur + highBlur) / 2 ? highBlur : mediumBlur;
  return { dark: value?.dark === true, blur };
}

export function readGlassAppearance(target = window) {
  try { return normalizeGlassAppearance(JSON.parse(target.localStorage.getItem(GLASS_APPEARANCE_KEY))); }
  catch { return normalizeGlassAppearance(appliedAppearances.get(target)); }
}

export function applyGlassAppearance(appearance, target = window) {
  const next = normalizeGlassAppearance(appearance);
  const theme = next.dark ? 'dark' : 'light';
  target.document.documentElement.dataset.glassTheme = theme;
  target.document.documentElement.dataset.theme = theme;
  target.document.documentElement.style.setProperty('--glass-blur', `${next.blur}px`);
  appliedAppearances.set(target, next);
  return next;
}

export function saveGlassAppearance(appearance, target = window) {
  const next = applyGlassAppearance(appearance, target);
  try { target.localStorage.setItem(GLASS_APPEARANCE_KEY, JSON.stringify(next)); }
  catch { /* In-memory events still synchronize all surfaces when storage is blocked. */ }
  target.dispatchEvent(new CustomEvent(GLASS_APPEARANCE_EVENT, { detail: next }));
  return next;
}
