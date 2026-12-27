// One workspace normally resumes its latest project across browser sessions.
// If another tab takes that slot, keep this tab's work separate until it is
// synced. Do not copy every timeline into two storage areas on every keystroke.
export function videoDraftSlot(key) {
  const tabKey = key + ':tab';
  let last = null, isolated = false, pinned = false;
  const storage = () => {
    if (!isolated && localStorage.getItem(key) !== last) isolated = true;
    return isolated ? sessionStorage : localStorage;
  };
  return {
    get isolated() { return isolated; },
    read() {
      try {
        let own;
        try { own = sessionStorage.getItem(tabKey); } catch { /* Optional tab cache. */ }
        isolated = own != null;
        if (isolated) {
          // A line typed before leaving does not require permanent isolation
          // when the user returns and nobody else took the workspace slot.
          try {
            if (own === (localStorage.getItem(key) ?? 'null')) {
              sessionStorage.removeItem(tabKey);
              isolated = false;
            }
          } catch { /* Continue from the session copy if shared storage is unavailable. */ }
        }
        pinned = false;
        last = isolated ? own : localStorage.getItem(key);
        return last && JSON.parse(last);
      } catch { return null; }
    },
    write(project) {
      const raw = JSON.stringify(project);
      const store = storage();
      store.setItem(isolated ? tabKey : key, raw);
      if (!isolated && pinned) sessionStorage.removeItem(tabKey);
      pinned = false;
      last = raw;
      return isolated;
    },
    // Typing the next subtitle does not change the timeline. Keep its original
    // project with the line if another tab switched the shared draft first.
    preserve() {
      try {
        if (!isolated && !pinned) {
          sessionStorage.setItem(tabKey, last ?? 'null');
          pinned = true;
        }
        return true;
      } catch { return false; }
    },
    clear() {
      const store = storage();
      // Remember an explicit new project across refresh even when the shared
      // slot now belongs to another tab.
      if (isolated) store.setItem(tabKey, 'null');
      else store.removeItem(key);
      if (!isolated && pinned) sessionStorage.removeItem(tabKey);
      pinned = false;
      last = null;
    },
  };
}
