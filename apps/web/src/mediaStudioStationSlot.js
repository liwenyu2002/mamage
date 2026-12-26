import { useSyncExternalStore } from 'react';

let slot = null;
const listeners = new Set();
const subscribe = listener => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function setMediaStudioStationSlot(node) {
  if (node === slot) return;
  slot = node;
  listeners.forEach(listener => listener());
}

export function useMediaStudioStationSlot() {
  return useSyncExternalStore(subscribe, () => slot, () => null);
}
